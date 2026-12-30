import type { DatabaseSync } from "node:sqlite";
import { parseVerdict } from "./report.ts";
import type { Run } from "./store.ts";

export function needsDecision(run: Run) {
  return (run.structuredResult?.verdict ?? parseVerdict(run.summary)) === "needs_decision";
}

export function materialUpdate(run: Run) {
  if (run.closedAt || run.mode === "ask" || run.mode === "propose" || run.mode === "command") return false;
  if (run.status === "succeeded") {
    return !!(run.commits || run.stillToShip || run.autoReleaseNote || needsDecision(run));
  }
  return ["awaiting_approval", "failed", "timed_out"].includes(run.status);
}

/** A durable outbox of references, never copies of payloads, private reports or mail.
 * TEMP triggers belong to the writing Store, so an older binary can still open this database.
 * In particular, a watch rollback cannot leave behind a message about work that never existed. */
export function initAgentEvents(db: DatabaseSync): void {
  db.function("agent_needs_decision", { deterministic: true }, (summary) =>
    Number(typeof summary === "string" && parseVerdict(summary) === "needs_decision"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile TEXT NOT NULL,
      kind TEXT NOT NULL,
      subject INTEGER NOT NULL,
      source INTEGER NOT NULL,
      UNIQUE(kind, subject)
    );
    CREATE INDEX IF NOT EXISTS agent_events_by_profile ON agent_events(profile, id);
    -- An explicit assignment always wins. For unassigned agent jobs only, a registered
    -- repo agent may receive status alerts; this never edits the job or its grants.
    CREATE TEMP VIEW wake_jobs AS
      WITH team AS (SELECT config FROM team_revisions ORDER BY version DESC LIMIT 1),
      assignments AS (SELECT j.value ->> 'jobId' AS job, j.value ->> 'profile' AS profile
        FROM team, json_each(team.config, '$.jobs') AS j),
      listeners AS (SELECT p.value ->> 'key' AS profile, p.value ->> 'repoPath' AS repo
        FROM team, json_each(team.config, '$.profiles') AS p WHERE p.value ->> 'wakeOnEvents' = 1)
      SELECT job, profile FROM assignments JOIN listeners USING (profile)
      UNION ALL
      SELECT jobs.id, listeners.profile FROM jobs JOIN listeners ON listeners.repo=jobs.repo_path
        WHERE jobs.kind='agent' AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.job=jobs.id);

    -- For runnable jobs the worker itself receives the request. Never launch a second worker.
    CREATE TEMP TRIGGER wake_pending AFTER INSERT ON runs WHEN NEW.status = 'awaiting_approval' BEGIN
      INSERT OR REPLACE INTO agent_events(profile, kind, subject, source)
        SELECT profile, 'run', NEW.id, NEW.id FROM wake_jobs WHERE job = NEW.job_id;
    END;
    -- Coalesce attempts and releases by item. A successful, routine check doesn't need another Pi turn.
    CREATE TEMP TRIGGER wake_result AFTER UPDATE OF status, auto_release_note ON runs
      WHEN NEW.mode IN ('change','release') AND (
        NEW.status IN ('failed','timed_out') OR
        (NEW.status='succeeded' AND (NEW.commits > 0 OR NEW.still_to_ship IS NOT NULL OR
          NEW.auto_release_note IS NOT NULL OR
          coalesce(CASE WHEN json_valid(NEW.result_json) THEN (NEW.result_json ->> 'verdict')='needs_decision' END,
            agent_needs_decision(NEW.summary))))
      ) BEGIN
      INSERT OR REPLACE INTO agent_events(profile, kind, subject, source)
        SELECT profile, 'run', coalesce(NEW.item_id, NEW.id), NEW.id FROM wake_jobs WHERE job = NEW.job_id;
    END;
    CREATE TEMP TRIGGER wake_watch AFTER UPDATE OF watch_error ON jobs
      WHEN OLD.watch_error IS NULL AND NEW.watch_error IS NOT NULL AND NEW.enabled = 1 BEGIN
      INSERT OR REPLACE INTO agent_events(profile, kind, subject, source)
        SELECT profile, 'watch', NEW.id, NEW.id FROM wake_jobs WHERE job = NEW.id;
    END;
  `);
}
