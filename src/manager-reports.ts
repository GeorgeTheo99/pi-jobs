import { createHash } from "node:crypto";
import { MANAGER } from "./agent-access.ts";
import { failureCause } from "./items.ts";
import { contacts, currentGrant, type FollowGrant } from "./manager-follow-up.ts";
import { sanitizeText } from "./manager-inbox.ts";
import { finishedNotification } from "./notify.ts";
import { summaryHeadline } from "./report.ts";
import { ACTIVE_STATUSES, NON_WORK_MODES, type Run, type RunStatus, type Store } from "./store.ts";

interface Cursor {
  run: number;
  // Only unfinished runs and releases that can still change in place need revisiting.
  pending: Record<number, string>;
  mail: Record<string, number>;
}

export interface ReportEntry {
  text: string;
  runId?: number;
  agent?: { key: string; id: number };
}

// The browser's Markdown subset doesn't interpret backslash escapes. Remove link
// targets and neutralize delimiters rather than escaping attacker-supplied markup.
function plain(value: string | null | undefined, limit = 220) {
  return sanitizeText(value, limit)
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\b(?:https?|file):\/\/\S+/gi, "")
    .replace(/[\[\]]/g, c => c === "[" ? "(" : ")").replaceAll("(redacted)", "[redacted]")
    .replace(/[\\*]/g, "").replaceAll("__", "").replaceAll("](", "] (").trim();
}

/** Unwrap internal pipeline job prefixes ("Support triage (Ktima)" -> "Ktima") for Main Chat prose. */
export function humanJobSubject(raw: string | null | undefined): string {
  const cleaned = sanitizeText(raw, 80);
  const scoped = /^(?:Support(?:\s+triage)?|Triage|Coder|Improvements?|Bug\s+triage)\s*\(([^()]+)\)$/i.exec(cleaned);
  if (scoped?.[1]?.trim()) return scoped[1].trim();
  const trailingSlug = /^(.+\S)\s+\([a-z0-9]+[-_.][a-z0-9._-]+\)$/.exec(cleaned);
  if (trailingSlug?.[1]?.trim()) return trailingSlug[1].trim();
  return cleaned;
}

/** Strip raw commit SHAs and runner-hook parentheticals from one-line Main Chat status summaries. */
export function cleanReportDetail(value: string | null | undefined, limit = 220): string {
  const cleaned = plain(value, limit + 80)
    .replace(/\(\s*pending runner [^)]*\)/gi, "")
    .replace(/\b(candidate|commit|revision|head|sha)\s+[0-9a-f]{7,40}\b/gi, "$1")
    .replace(/\b(?:to|at|from)\s+[0-9a-f]{7,40}\b/gi, "")
    .replace(/\b[0-9a-f]{12,40}\b/gi, "")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1).trimEnd()}…` : cleaned;
}

function runReport(store: Store, run: Run, rechecked: boolean, grant?: FollowGrant, excerpt?: string) {
  // #followThrough owns the manager's decisions (including retries and fix deployments).
  if (run.decision?.profile === MANAGER || NON_WORK_MODES.includes(run.mode) || ACTIVE_STATUSES.includes(run.status)) return;
  if (store.db.prepare("SELECT 1 FROM runs WHERE item_id=? AND retry_of=?").get(run.itemId, run.id)) return;
  const job = store.getJob(run.jobId);
  if (!job) return;
  const ref = run.profileSnapshot;
  if (ref && (!grant || ref.profile !== grant.key || ref.version < grant.agentEpoch ||
      job.profile?.profile !== grant.key || job.profile.scope !== ref.scope)) return;

  // Match the existing first failure / daily reminder / recovery policy. A
  // requested command re-run retains its original trigger and item ID.
  const manual = run.trigger === "manual" || (run.retryOf !== null && !!run.requestedBy);
  const notice = finishedNotification(run, job, false, store.scheduleStreak(run));
  if (!manual && !notice) return;
  const title = plain(humanJobSubject(job.name), 80).replace(/[\[\]]/g, "") || `Run #${run.id}`;
  const link = `[${title}](/runs/${run.id})`;
  const release = run.mode === "release";
  const lead = release ? `The release of ${link}` : link;
  if (run.status === "canceled") return `${lead} was canceled.`;
  if (run.status !== "succeeded") {
    const why = cleanReportDetail(grant ? excerpt : failureCause(run) || run.structuredResult?.reason || run.structuredResult?.headline);
    return `${lead} ${run.status === "timed_out" ? "timed out" : "failed"}.${why ? ` ${why}` : ""}`;
  }
  if (run.stillToShip) return `${link} was partly released. Still to ship: ${cleanReportDetail(run.stillToShip)}`;
  if (rechecked) return `${link} is now marked fully released.`;
  if (notice?.event === "recovered") return `${link} recovered. The scheduled check passed again.`;
  const headline = run.mode === "command" ? "" : cleanReportDetail(grant ? excerpt : run.structuredResult?.headline ?? summaryHeadline(run.summary));
  const result = release ? "was released" : notice?.event === "decision" ? "needs your decision"
    : notice?.event === "review" ? "is ready for review" : run.retryOf ? "succeeded on retry" : "succeeded";
  return `${link} ${result}.${headline ? ` ${headline}` : ""}`;
}

/** One atomic delivery, even across a restart. Call before the heartbeat advances
 * its own grant.mail. An optional synchronous sink can persist source metadata
 * alongside each review in this transaction. Returns the number of new reviews. */
export function syncReports(store: Store, now: number, grants: FollowGrant[], append?: (entry: ReportEntry) => void): number {
  return store.transaction(() => {
    const db = store.db;
    const saved = db.prepare("SELECT value FROM settings WHERE key='managerReports:v1'").get();
    const last: Cursor | undefined = saved && JSON.parse(String(saved.value));
    const run = Math.max(last?.run ?? 0, Number(db.prepare("SELECT max(id) AS id FROM runs").get()!.id));
    const next: Cursor = { run, pending: {}, mail: { ...last?.mail } };
    const allowed = new Map(grants.filter(g => currentGrant(store, g)).map(g => [g.key, g]));
    const names = new Map(allowed.size ? contacts(store).map(p => [p.key, plain(p.name, 60)]) : []);
    const insert = db.prepare("INSERT INTO manager_messages(role,text,at) VALUES ('review',?,?)");
    let count = 0;
    const posted = new Set<number>();
    function post(entry: ReportEntry) {
      // A delayed channel report may arrive in the same tick as a re-verification.
      if (entry.runId && posted.has(entry.runId)) return;
      if (entry.runId) posted.add(entry.runId);
      if (append) append(entry);
      else insert.run(entry.text, now);
      count++;
    }

    // Baseline completed history without loading payloads. IDs order creation,
    // not completion: keep holes even across long approval waits and restarts.
    const rows = last ? db.prepare(`SELECT id,status,mode,still_to_ship,closed_at FROM runs
      WHERE id IN (SELECT id FROM runs WHERE id>? UNION ALL SELECT key FROM json_each(?)) ORDER BY id`)
      .all(last.run, JSON.stringify(last.pending))
      : db.prepare(`SELECT id,status,mode,still_to_ship,closed_at FROM runs WHERE status IN ('queued','running','awaiting_approval')
          OR (mode='release' AND closed_at IS NULL AND (status='failed' OR still_to_ship IS NOT NULL)) ORDER BY id`).all();
    for (const row of rows) {
      const id = Number(row.id);
      if (ACTIVE_STATUSES.includes(row.status as RunStatus)) {
        next.pending[id] = "";
        continue;
      }
      if (row.mode === "release" && !row.closed_at && (row.status === "failed" || row.still_to_ship)) {
        next.pending[id] = createHash("sha256").update(JSON.stringify([row.status, row.still_to_ship])).digest("hex");
      }
      const previous = last?.pending[id];
      if (!last || (previous && (row.closed_at || previous === next.pending[id]))) continue;
      const result = store.getRun(id)!;
      // An assigned agent's initial result belongs to its granted report below,
      // never mine its run summary as a way around mailbox permissions.
      if (result.profileSnapshot && !previous) continue;
      const grant = result.profileSnapshot && allowed.get(result.profileSnapshot.profile);
      const text = runReport(store, result, !!previous, grant);
      if (text) post({ runId: id, text });
    }

    // A newly enabled grant starts at its own edge. On first install, baseline
    // already granted channels too, not the heartbeat's potentially old backlog.
    for (const [key, grant] of allowed) {
      const floor = Math.max(grant.mail, Object.hasOwn(next.mail, key) ? next.mail[key]! : 0);
      const latest = db.prepare("SELECT max(id) AS id FROM agent_messages WHERE profile=?").get(key)!;
      next.mail[key] = Math.max(floor, Number(latest.id));
      if (!last || floor === next.mail[key]) continue;
      const notes = db.prepare(`SELECT id,role,text FROM agent_messages WHERE profile=? AND id>?
        AND role IN ('report','notification') AND (scope=? OR (role='report' AND scope IS NULL)) ORDER BY id`)
        .all(key, floor, grant.scope);
      for (const note of notes) {
        const agent = { key, id: Number(note.id) };
        const raw = String(note.text);
        const name = names.get(key) || key;
        // Only AgentChannels.report writes this header. Never turn IDs in
        // arbitrary notifications, pasted Markdown or other profiles into links.
        const match = note.role === "report" && /^Run #(\d+) · /.exec(raw);
        if (match) {
          const runId = Number(match[1]);
          const result = Number.isSafeInteger(runId) && runId > 0 && store.getRun(runId);
          if (!result || result.profileSnapshot?.profile !== key) continue;
          const text = runReport(store, result, false, grant, raw.split("\n").slice(1).join(" "));
          if (text) post({ agent, runId, text: `${name}: ${text}` });
        } else {
          const detail = plain(raw, 320);
          if (detail) post({ agent, text: `${name}: ${detail}` });
        }
      }
    }
    const value = JSON.stringify(next);
    if (value !== saved?.value) db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('managerReports:v1',?)").run(value);
    return count;
  });
}
