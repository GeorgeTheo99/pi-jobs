import type { Store } from "./store.ts";

const QUIET = 30 * 60_000;

/** Missing progress is evidence of silence, never authority to restart a worker.
 * Keep only current incidents. A new progress event rearms the warning. */
export function monitorWork(store: Store, now: number, lastProgress: (kind: "assignment" | "run", id: number) => number | undefined) {
  return store.transaction(() => {
    const db = store.db;
    const saved = db.prepare("SELECT value FROM settings WHERE key='quietWork'").get()?.value;
    const prior = new Set<string>(saved ? JSON.parse(String(saved)) : []);
    const current: string[] = [];
    let posted = 0;
    const insert = db.prepare("INSERT INTO manager_messages(assignment_id,role,text,at) VALUES(?,'review',?,?)");
    function warn(kind: "assignment" | "run", id: number, since: number) {
      if (!Number.isFinite(since) || now - since < QUIET) return;
      const key = `${kind}:${id}`;
      current.push(key);
      if (prior.has(key)) return;
      const title = kind === "run" ? `[Run #${id}](/runs/${id})` : `Assignment #${id}`;
      insert.run(kind === "assignment" ? id : null,
        `${title} is still running, but there's been no visible progress for ${Math.floor((now - since) / 60_000)} minutes. Check its activity before restarting anything.`, now);
      posted++;
    }
    for (const row of db.prepare("SELECT id, updated_at FROM manager_assignments WHERE status='running' ORDER BY id").all()) {
      const id = Number(row.id);
      warn("assignment", id, lastProgress("assignment", id) ?? Number(row.updated_at));
    }
    // Quiet command output is normal. Only observe agent runs, not queued backoffs.
    for (const row of db.prepare("SELECT id,started_at FROM runs WHERE status='running' AND mode<>'command' ORDER BY id").all()) {
      const id = Number(row.id);
      warn("run", id, lastProgress("run", id) ?? Date.parse(String(row.started_at)));
    }
    const value = JSON.stringify(current);
    if (value !== saved) db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('quietWork',?)").run(value);
    return posted;
  });
}
