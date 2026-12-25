import { rmdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { HttpError } from "./http.ts";
import type { Run, Store } from "./store.ts";
import { type Coverage, type Manifest, readPublished, reportDirectory, snapshot } from "./workspace-report-files.ts";

export type { Coverage };

export interface ReportSummary {
  runId: number;
  jobId: number;
  title: string;
  outcome: string;
  createdAt: string;
  artifactCount: number;
  coverageCount: number;
}

export interface ReportDetail extends ReportSummary {
  markdown: string;
  artifacts: string[];
  coverage: Coverage[];
}

export interface Finding {
  id: number;
  jobId: number;
  key: string;
  title: string;
  detail: string;
  status: string;
  firstRunId: number;
  lastRunId: number;
  count: number;
  itemId: number | null;
  reason: string;
  evidence: string[];
}

export function initReports(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_reports (
      run_id INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      title TEXT NOT NULL, outcome TEXT NOT NULL, created_at TEXT NOT NULL,
      folder TEXT NOT NULL, artifact_count INTEGER NOT NULL,
      coverage TEXT NOT NULL, coverage_count INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS workspace_reports_job ON workspace_reports(job_id, run_id);
    CREATE TABLE IF NOT EXISTS workspace_report_files (
      run_id INTEGER NOT NULL REFERENCES workspace_reports(run_id) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, bytes INTEGER NOT NULL,
      digest TEXT NOT NULL, evidence_for TEXT NOT NULL,
      PRIMARY KEY (run_id, ordinal), UNIQUE(run_id, name)
    );
    CREATE TABLE IF NOT EXISTS workspace_findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      key TEXT NOT NULL, first_run_id INTEGER NOT NULL, last_run_id INTEGER NOT NULL, count INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', reason TEXT NOT NULL DEFAULT '',
      item_id INTEGER REFERENCES runs(id) ON DELETE SET NULL, merged_into INTEGER REFERENCES workspace_findings(id),
      decision_run_id INTEGER NOT NULL DEFAULT 0, resolved_at TEXT, UNIQUE(job_id, key)
    );
    CREATE TABLE IF NOT EXISTS workspace_finding_history (
      run_id INTEGER NOT NULL REFERENCES workspace_reports(run_id) ON DELETE CASCADE,
      job_id INTEGER NOT NULL, key TEXT NOT NULL, event TEXT NOT NULL,
      title TEXT, detail TEXT, evidence TEXT, PRIMARY KEY (job_id, key, run_id)
    );
    CREATE INDEX IF NOT EXISTS workspace_history_run ON workspace_finding_history(run_id);
    CREATE INDEX IF NOT EXISTS workspace_history_pass ON workspace_finding_history(job_id, key, run_id) WHERE event='verified';
    CREATE TABLE IF NOT EXISTS workspace_finding_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, finding_id INTEGER NOT NULL REFERENCES workspace_findings(id) ON DELETE CASCADE,
      action TEXT NOT NULL, reason TEXT NOT NULL, target_id INTEGER, through_run_id INTEGER NOT NULL, created_at TEXT NOT NULL
    );
  `);
}

/** Observations are ordered by run id, not arrival time. A pass may arrive even before the
 * first sighting. Keep those assertions too, without creating phantom inbox entries. */
function recordObservations(db: DatabaseSync, jobId: number, runId: number, now: string, canVerify: boolean,
  manifest: Manifest): Map<string, number[]> {
  const history = db.prepare(`INSERT INTO workspace_finding_history(run_id, job_id, key, event, title, detail, evidence)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const found = db.prepare(`INSERT INTO workspace_findings(job_id, key, first_run_id, last_run_id, count)
    VALUES (?, ?, ?, ?, 1) ON CONFLICT(job_id, key) DO UPDATE SET
      first_run_id=min(first_run_id, excluded.first_run_id), last_run_id=max(last_run_id, excluded.last_run_id), count=count+1
    RETURNING id`);
  const reopen = db.prepare(`UPDATE workspace_findings SET status='open', reason='', resolved_at=NULL, decision_run_id=?
    WHERE job_id=? AND key=? AND status='verified' AND decision_run_id < ?`);
  const pass = db.prepare(`SELECT max(run_id) AS latest FROM workspace_finding_history
    WHERE job_id=? AND key=? AND event='verified'`);
  const resolve = db.prepare(`UPDATE workspace_findings SET status='verified', reason=?, resolved_at=coalesce(resolved_at, ?), decision_run_id=?
    WHERE job_id=? AND key=? AND status IN ('open','deferred','verified') AND last_run_id < ? AND decision_run_id < ?`);
  const verify = (key: string, id: number) => {
    resolve.run(`Verified by run #${id}`, now, id, jobId, key, id, id);
  };
  // Index all sightings (not just the latest) so retention can protect exactly the cited files.
  const refs = new Map([manifest.report, ...manifest.artifacts].map((name) => [name, [] as number[]]));
  for (const f of manifest.findings) {
    history.run(runId, jobId, f.key, "found", f.title, f.detail, JSON.stringify(f.evidence));
    const id = Number(found.get(jobId, f.key, runId, runId)!.id);
    for (const name of [manifest.report, ...f.evidence]) refs.get(name)!.push(id);
    reopen.run(runId, jobId, f.key, runId);
    const latest = pass.get(jobId, f.key)!.latest;
    if (typeof latest === "number" && latest > runId) verify(f.key, latest);
  }
  for (const key of manifest.verified) {
    history.run(runId, jobId, key, canVerify ? "verified" : "unqualified", null, null, null);
    if (canVerify) verify(key, runId);
  }
  return refs;
}

export function publishReport(store: Store, stateDir: string, run: Run, outputDir: string, canVerify: boolean): void {
  const { id, jobId } = run;
  const actual = store.getRun(id);
  if (!actual || actual.jobId !== jobId) throw new HttpError(404, "Run not found");
  const db = store.db;
  if (db.prepare("SELECT 1 FROM workspace_reports WHERE run_id=?").get(id)) return;
  snapshot(stateDir, jobId, id, outputDir, (manifest, folder, files) => store.transaction(() => {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO workspace_reports(run_id, job_id, title, outcome, created_at, folder, artifact_count, coverage, coverage_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, jobId, manifest.title, manifest.outcome, now, folder, manifest.artifacts.length,
        JSON.stringify(manifest.coverage), manifest.coverage.length);
    const qualified = canVerify === true && actual.mode === "command" && manifest.outcome !== "incomplete" &&
      !["failed", "canceled", "timed_out"].includes(actual.status) && store.getJob(jobId)?.kind === "command";
    const refs = recordObservations(db, jobId, id, now, qualified, manifest);
    const insert = db.prepare(`INSERT INTO workspace_report_files(run_id, ordinal, name, type, bytes, digest, evidence_for)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    for (const f of files) insert.run(id, f.ordinal, f.name, f.type, f.bytes, f.digest, JSON.stringify(refs.get(f.name)));
  }));
}

const SUMMARY = `run_id AS runId, job_id AS jobId, title, outcome, created_at AS createdAt,
  artifact_count AS artifactCount, coverage_count AS coverageCount`;

export function listReports(store: Store, jobId: number): ReportSummary[] {
  const rows = store.db.prepare(`SELECT ${SUMMARY} FROM workspace_reports WHERE job_id=? ORDER BY run_id DESC`)
    .all(jobId) as unknown as ReportSummary[];
  return rows.map((row) => ({ ...row }));
}

interface FileRow { folder: string; ordinal: number; name: string; type: string; bytes: number; digest: string }

export function getReport(store: Store, stateDir: string, jobId: number, runId: number): ReportDetail {
  const row = store.db.prepare(`SELECT ${SUMMARY}, coverage FROM workspace_reports WHERE job_id=? AND run_id=?`)
    .get(jobId, runId) as unknown as ReportSummary & { coverage: string } | undefined;
  if (!row) throw new HttpError(404, "Report not found");
  const { coverage, ...summary } = row;
  const files = store.db.prepare(`SELECT folder, ordinal, name, type, bytes, digest FROM workspace_report_files
    JOIN workspace_reports USING(run_id) WHERE job_id=? AND run_id=? ORDER BY ordinal`).all(jobId, runId) as unknown as FileRow[];
  const report = files.find((f) => f.ordinal === 0);
  const markdown = report ? readPublished(stateDir, jobId, report).toString("utf8") : "";
  const artifacts = files.filter((f) => f.ordinal !== 0).map((f) => f.name);
  const available = new Set(artifacts);
  const rows: Coverage[] = JSON.parse(coverage);
  for (const r of rows) r.evidence = r.evidence.filter((name) => available.has(name));
  return { ...summary, markdown, artifacts, coverage: rows };
}

export function readArtifact(store: Store, stateDir: string, jobId: number, runId: number, name: string): { data: Buffer; type: string } {
  const file = store.db.prepare(`SELECT folder, ordinal, name, type, bytes, digest FROM workspace_report_files
    JOIN workspace_reports USING(run_id) WHERE job_id=? AND run_id=? AND name=? AND ordinal>0`)
    .get(jobId, runId, name) as unknown as FileRow | undefined;
  if (!file || file.name !== name) throw new HttpError(404, "Artifact not found");
  return { data: readPublished(stateDir, jobId, file), type: file.type };
}

/** A job's findings, or for the Inbox every open one that needs a decision: once a work item takes a finding on, it is back only when a later run reports it again. */
export function listFindings(store: Store, jobId?: number): Finding[] {
  const rows = store.db.prepare(`SELECT f.id, f.job_id AS jobId, f.key, h.title, h.detail, f.status,
    f.first_run_id AS firstRunId, f.last_run_id AS lastRunId, f.count, f.item_id AS itemId, f.reason,
    (SELECT json_group_array(e.value) FROM json_each(h.evidence) e
      WHERE EXISTS (SELECT 1 FROM workspace_report_files a WHERE a.run_id=h.run_id AND a.name=e.value)) AS evidence
    FROM workspace_findings f JOIN workspace_finding_history h ON h.job_id=f.job_id AND h.key=f.key AND h.run_id=f.last_run_id
    WHERE ${jobId === undefined ? "f.status='open' AND (f.item_id IS NULL OR f.last_run_id > f.item_id) AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.job_id=f.job_id AND w.archived)" : "f.job_id=?"}
    ORDER BY f.status='open' DESC, f.last_run_id DESC, f.id`)
    .all(...(jobId === undefined ? [] : [jobId])) as unknown as (Omit<Finding, "evidence"> & { evidence: string })[];
  return rows.map((row) => ({ ...row, evidence: JSON.parse(row.evidence) }));
}

const dispositions = new Map([
  ["defer", "deferred"], ["expected", "expected"], ["physical", "physical"], ["dismiss", "dismissed"],
  ["reopen", "open"], ["merge", "merged"], ["link", "linked"],
]);

export function setDisposition(store: Store, jobId: number, id: number, action: string, reason: string, targetId?: number): void {
  const status = dispositions.get(action);
  if (!status) throw new HttpError(400, "Unknown finding action");
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000 || reason.includes("\0")) {
    throw new HttpError(400, "Give a reason of at most 2000 characters");
  }
  if (action === "link" || action === "merge") {
    if (!Number.isSafeInteger(targetId) || !targetId || targetId < 1) throw new HttpError(400, "Expected a positive target id");
  } else if (targetId !== undefined) throw new HttpError(400, "Unexpected target id");
  const db = store.db;
  store.transaction(() => {
    if (!db.prepare("SELECT 1 FROM workspace_findings WHERE job_id=? AND id=?").get(jobId, id)) {
      throw new HttpError(404, "Finding not found");
    }
    const now = new Date().toISOString();
    // Owner decisions supersede reports still in flight at the time of the decision.
    const through = db.prepare("SELECT max(id) AS id FROM runs WHERE job_id=?").get(jobId)!.id!;
    if (action === "link") {
      const item = store.getRun(targetId!);
      if (!item || item.id !== item.itemId) throw new HttpError(400, "Choose an existing item id");
      if (store.getJob(item.jobId)?.autoRelease !== false || store.itemRuns(item.id).some(
        r => r.mode === "release" && r.requestedBy === "autoRelease" && (r.status === "queued" || r.status === "running")
      )) throw new HttpError(400, "Cannot link an auto-release item");
      db.prepare("UPDATE workspace_findings SET item_id=? WHERE job_id=? AND id=?").run(item.id, jobId, id);
    } else {
      if (action === "merge") {
        const target = db.prepare("SELECT 1 FROM workspace_findings WHERE job_id=? AND id=? AND status='open'").get(jobId, targetId!);
        if (id === targetId || !target || db.prepare("SELECT 1 FROM workspace_findings WHERE merged_into=?").get(id)) {
          throw new HttpError(400, "Merge into another open finding on this job; nested merges are not allowed");
        }
      }
      const resolved = ["open", "deferred", "physical"].includes(status) ? null : now;
      db.prepare(`UPDATE workspace_findings SET status=?, reason=?, merged_into=?, decision_run_id=?, resolved_at=?
        WHERE job_id=? AND id=?`).run(status, reason.trim(), targetId ?? null, through, resolved, jobId, id);
    }
    db.prepare(`INSERT INTO workspace_finding_actions(finding_id, action, reason, target_id, through_run_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, action, reason.trim(), targetId ?? null, through, now);
  });
}

export function pruneReports(store: Pick<Store, "db" | "transaction">, stateDir: string, now: Date, dryRun: boolean): { files: number; bytes: number } {
  const before = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const db = store.db;
  const page = db.prepare(`SELECT r.job_id, r.folder, r.run_id, f.ordinal, f.bytes FROM workspace_reports r
    JOIN workspace_report_files f USING(run_id)
    WHERE (f.run_id, f.ordinal) > (?, ?) AND NOT r.pinned AND r.created_at <= ?
    AND (f.type!='application/json' OR r.created_at <= ?)
    AND NOT EXISTS (
      SELECT 1 FROM json_each(f.evidence_for) e
      JOIN workspace_findings s ON s.job_id=r.job_id AND s.id=e.value
      LEFT JOIN workspace_findings parent ON parent.id=s.merged_into
      WHERE s.resolved_at IS NULL OR s.resolved_at > ? OR
        (s.merged_into IS NOT NULL AND (parent.resolved_at IS NULL OR parent.resolved_at > ?))
    ) ORDER BY f.run_id, f.ordinal LIMIT 500`);
  const remove = db.prepare("DELETE FROM workspace_report_files WHERE run_id=? AND ordinal=?");
  const remaining = db.prepare("SELECT 1 FROM workspace_report_files WHERE run_id=? LIMIT 1");
  let run = 0, ordinal = 0, files = 0, bytes = 0;
  // Lock the SQLite snapshot before unlinking: a concurrent reopen or pin must not race
  // a separate maintenance process. Bound both memory and writer time to one page.
  const prunePage = () => {
    const candidates = page.all(run, ordinal, before(30), before(365), before(90), before(90)) as {
      job_id: number; folder: string; run_id: number; ordinal: number; bytes: number;
    }[];
    for (const f of candidates) {
      run = f.run_id;
      ordinal = f.ordinal;
      bytes += f.bytes;
      files++;
      if (dryRun) continue;
      remove.run(run, ordinal);
      try {
        const dir = reportDirectory(stateDir, f.job_id, f.folder);
        unlinkSync(path.join(dir, String(ordinal)));
        if (!remaining.get(run)) rmdirSync(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return candidates.length;
  };
  while (store.transaction(prunePage) === 500) { /* resume after this page */ }
  return { files, bytes };
}
