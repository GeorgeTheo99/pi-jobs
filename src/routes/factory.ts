import type { DatabaseSync } from "node:sqlite";
import type { FactoryMap, FactoryPlan } from "../../shared/factory.ts";
import { HttpError, readJson } from "../http.ts";
import type { Store } from "../store.ts";
import type { AppContext, Route } from "./context.ts";

// Independent windows: a busy watch can't crowd out the much rarer finding links.
const LIMIT = 500;
const WATCH_BYTES = 8 * 1024 * 1024;

function isId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

function planLabel(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80 || !value.isWellFormed() ||
      /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)) {
    throw new HttpError(400, "Give the connection a single-line label of 1–80 characters.");
  }
  return value.trim();
}

function savePlan(store: Store, body: Record<string, unknown>) {
  const { from, to, expectedLabel } = body;
  if (!isId(from) || !isId(to) || from === to) throw new HttpError(400, "Choose two different jobs.");
  const label = planLabel(body.label);
  if (planLabel(expectedLabel) !== expectedLabel || (label === null && expectedLabel === null)) {
    throw new HttpError(400, "Specify the current label when editing or removing a connection.");
  }
  const { db } = store;
  return store.transaction(() => {
    const current = db.prepare("SELECT label FROM factory_plans WHERE from_job=? AND to_job=?").get(from, to);
    if ((current?.label ?? null) !== expectedLabel) throw new HttpError(409, "This connection changed. Refresh the map and try again.");
    if (label === null) {
      db.prepare("DELETE FROM factory_plans WHERE from_job=? AND to_job=?").run(from, to);
    } else {
      const jobs = db.prepare(`SELECT w.archived FROM jobs j LEFT JOIN workspaces w ON w.job_id=j.id WHERE j.id IN (?,?)`).all(from, to);
      if (jobs.length !== 2) throw new HttpError(404, "Job not found");
      if (jobs.some(j => j.archived)) throw new HttpError(409, "Archived jobs are read-only.");
      if (!current && Number(db.prepare("SELECT count(*) AS n FROM factory_plans").get()!.n) >= LIMIT) {
        throw new HttpError(409, `The map has ${LIMIT} plans. Remove a plan before adding another.`);
      }
      db.prepare(`INSERT INTO factory_plans(from_job,to_job,label) VALUES (?,?,?)
        ON CONFLICT(from_job,to_job) DO UPDATE SET label=excluded.label`).run(from, to, label);
    }
    return { ok: true };
  });
}

function references(db: DatabaseSync, map: FactoryMap) {
  // Retries and proposals copy the trigger and payload; only the original watch item counts.
  const roots = db.prepare(`SELECT id, job_id, created_at, octet_length(payload) AS bytes FROM runs
    WHERE trigger='watch' AND id=item_id ORDER BY id DESC LIMIT ?`).all(LIMIT + 1);
  const payload = db.prepare("SELECT payload FROM runs WHERE id=?");
  const failed = db.prepare(`SELECT 1 FROM runs WHERE id=? AND job_id=? AND item_id=?
    AND status IN ('failed','timed_out') AND julianday(finished_at) <= julianday(?)`);
  if (roots.length > LIMIT) map.truncated = true;
  let remaining = WATCH_BYTES;
  for (const row of roots.slice(0, LIMIT)) {
    if (Number(row.bytes) > remaining) { map.truncated = true; continue; }
    remaining -= Number(row.bytes);
    const targetRunId = Number(row.id), to = Number(row.job_id);
    let data: unknown;
    try { data = JSON.parse(String(payload.get(targetRunId)!.payload)); } catch { continue; }
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    const { job, item, run } = data as Record<string, unknown>;
    if (!isId(job) || !isId(item) || !isId(run) || job === to || run >= targetRunId) continue;
    if (failed.get(run, job, item, row.created_at!)) {
      map.evidence.push({ from: job, to, kind: "reference", sourceRunId: run, targetRunId });
    }
  }
}

function findings(db: DatabaseSync, map: FactoryMap) {
  // For 'prepare', through_run_id is the actual occurrence. For 'link' it is a
  // high-water mark, possibly an unrelated run or one still in flight at link time.
  const links = db.prepare(`WITH recent AS (
      SELECT id, finding_id, action, target_id, through_run_id, created_at FROM workspace_finding_actions
      WHERE action IN ('prepare','link') ORDER BY id DESC LIMIT ?
    ) SELECT a.*, f.job_id, f.key, f.item_id, t.job_id AS target_job,
      (SELECT h.run_id FROM workspace_finding_history h
        JOIN workspace_reports p ON p.run_id=h.run_id AND p.job_id=h.job_id
        WHERE h.job_id=f.job_id AND h.key=f.key AND h.event='found' AND h.run_id<=a.through_run_id
          AND julianday(p.created_at)<=julianday(a.created_at)
        ORDER BY h.run_id DESC LIMIT 1) AS anchor
    FROM recent a JOIN workspace_findings f ON f.id=a.finding_id
    LEFT JOIN runs t ON t.id=a.target_id AND t.item_id=t.id ORDER BY a.id DESC`).all(LIMIT + 1);
  if (links.length > LIMIT) map.truncated = true;
  const otherTarget = db.prepare(`SELECT 1 FROM workspace_finding_actions
    WHERE finding_id=? AND action IN ('prepare','link') AND target_id<>? LIMIT 1`);
  // A progress note plus a manual close isn't a Pi resolution. resolveHandoff
  // writes the final report and stamps the work and the handoff with the same time.
  const completion = db.prepare(`SELECT r.id,
      CASE WHEN r.mode!='release' THEN r.closed_at
           WHEN r.still_to_ship IS NULL THEN coalesce(r.verified_at,r.finished_at) END AS done
    FROM runs r WHERE r.item_id=? AND r.job_id=? AND (
      (r.mode='release' AND r.status='succeeded') OR
      (r.mode IN ('change','command') AND r.closed_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM handoffs o INDEXED BY handoffs_by_item
        JOIN handoff_reports h ON h.id=(SELECT max(id) FROM handoff_reports WHERE handoff_id=o.id)
        WHERE o.item_id=r.item_id AND o.job_id=r.job_id AND o.returned_at=r.closed_at
          AND h.message GLOB 'Closed by Pi: *' AND julianday(h.created_at)<=julianday(r.closed_at)
      ))) ORDER BY r.id DESC LIMIT 1`);
  const later = db.prepare(`SELECT h.run_id, h.event, julianday(r.created_at)>julianday(?) AND
      julianday(p.created_at)>=julianday(r.created_at) AS subsequent
    FROM workspace_finding_history h JOIN workspace_reports p ON p.run_id=h.run_id AND p.job_id=h.job_id
    JOIN runs r ON r.id=h.run_id AND r.job_id=h.job_id
    WHERE h.job_id=? AND h.key=? AND h.run_id>? ORDER BY h.run_id DESC LIMIT ?`);
  const sent = new Set<string>(), followed = new Set<number>();
  let remaining = LIMIT;
  for (const row of links.slice(0, LIMIT)) {
    const { job_id: from, target_job: to, anchor: sourceRunId, target_id: targetRunId, finding_id: findingId } = row;
    if (!isId(from) || !isId(to) || from === to || !isId(sourceRunId) || !isId(targetRunId) || !isId(findingId)) continue;
    if (row.action === "prepare" && row.through_run_id !== sourceRunId) continue;
    const key = `${findingId}:${sourceRunId}:${targetRunId}`;
    if (!sent.has(key)) {
      sent.add(key);
      map.evidence.push({ from, to, kind: "finding", sourceRunId, targetRunId, findingId });
    }

    // Once re-linked to different work, a later observation doesn't say which item it checked.
    if (followed.has(findingId) || row.item_id !== targetRunId || otherTarget.get(findingId, targetRunId)) continue;
    const done = completion.get(targetRunId, to);
    if (!done || !isId(done.id) || !(Date.parse(String(done.done)) >= Date.parse(String(row.created_at)))) continue;
    followed.add(findingId);
    for (const event of later.iterate(done.done!, from, row.key!, Math.max(done.id, sourceRunId), remaining + 1)) {
      if (!remaining) { map.truncated = true; break; }
      remaining--;
      if (!event.subsequent || (event.event !== "found" && event.event !== "verified")) continue;
      map.evidence.push({ from: to, to: from, kind: event.event === "found" ? "reported" : "verified",
        sourceRunId: done.id, targetRunId: Number(event.run_id), findingId });
    }
  }
}

function factoryMap(db: DatabaseSync): FactoryMap {
  const plans = db.prepare(`SELECT from_job AS "from", to_job AS "to", label FROM factory_plans
    ORDER BY rowid DESC`).all() as unknown as FactoryPlan[];
  const map: FactoryMap = { plans, evidence: [], truncated: false };
  references(db, map);
  findings(db, map);
  return map;
}

export function factoryRoutes({ store, sessions }: AppContext): Route[] {
  return [
    ["GET", /^\/api\/factory$/, async () => store.transaction(() => factoryMap(store.db))],
    ["POST", /^\/api\/factory\/plan$/, async req => {
      if ((sessions.get(req)?.id ?? 0) <= 0) throw new HttpError(403, "This operation requires a personal API token.");
      return savePlan(store, await readJson(req));
    }],
  ];
}
