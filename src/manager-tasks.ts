import { createHash } from "node:crypto";
import { sanitizeText } from "./manager-inbox.ts";
import type { BackgroundTask, ReplyNeeded } from "./manager-types.ts";
import { summaryHeadline } from "./report.ts";
import type { Store } from "./store.ts";

export type TaskSource = Omit<BackgroundTask, "nextAt" | "attempts" | "blocked">;
export interface SavedTask extends BackgroundTask { revision: string }
interface Result { key: string; id: number; detail: string }

const MINUTE = 60_000;
const BACKOFF = [15, 60, 240, 720];
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex");

/** The queue is a projection of real open work, not a list the model can add to or
 * check off. Re-read receipts on every pass, including the first after a restart. */
export function reconcileTasks(store: Store, previous: SavedTask[], inbox: {
  targets: TaskSource[]; snapshot: Record<string, string>;
}, questions: ReplyNeeded[], receipts: number[], now: number) {
  const prior = new Map(previous.map(t => [t.key, t]));
  const targets = new Map(inbox.targets.map(t => [t.key, t]));
  const tasks: SavedTask[] = [];
  const results: Result[] = [];
  const watched: number[] = [];
  const add = (source: TaskSource, signature: string, nextAt: number | null = now) => {
    const revision = fingerprint(signature);
    const task = prior.get(source.key);
    tasks.push(task?.revision === revision ? task : { ...source, revision, attempts: 0, nextAt });
  };
  for (const id of receipts) {
    const first = store.getRun(id);
    if (!first || store.itemHeldByPi(first.itemId) || store.managerHold(first.itemId)) continue;
    const runs = store.itemRuns(first.itemId);
    let run = first;
    for (const r of runs) if (r.retryOf === run.id) run = r;
    // Cancellation and explicit closure are not failed attempts to recover.
    if (runs.some(r => r.closedAt || (r.id >= run.id && r.status === "canceled"))) continue;
    const title = sanitizeText(store.getJob(run.jobId)?.name, 90) || "Main Chat task";
    const item = `item:${run.itemId}`;
    const key = `result:${id}`;
    watched.push(id);
    if (runs.some(r => r.status === "running" || r.status === "queued")) {
      targets.delete(item);
      add({ key, title, runId: run.id, next: "Check the result when work finishes" }, `active:${run.id}`, null);
      continue;
    }
    // An unresolved result stays on the queue as its Inbox item. Other completions
    // still get a verification pass even when the Inbox is now empty.
    // An assigned agent's report may belong to a private mailbox. Let the
    // existing follow-up grants supply excerpts, never forward raw transcripts.
    const detail = run.profileSnapshot ? "" : sanitizeText(run.structuredResult?.headline ?? run.error ?? summaryHeadline(run.summary), 240);
    results.push({ id, key: targets.has(item) ? item : key, detail:
      `Run #${run.id} (${title}, item #${run.itemId}): ${run.mode} ${run.status}, checks ${run.checkStatus ?? "not recorded"}${run.stillToShip ? ", partial delivery" : ""}. ${detail}` });
    if (!targets.has(item)) {
      add({ key, title, runId: run.id, next: "Verify the result" }, `finished:${run.id}:${run.status}`);
    }
  }
  for (const target of targets.values()) add(target, inbox.snapshot[target.key]!);
  for (const q of questions) {
    const key = `question:${q.messageId}`;
    // A linked result can answer a question long before its next reminder.
    const links = q.runIds?.slice(0, 12).map(id => {
      const run = store.getRun(id);
      return run && [id, run.status, inbox.snapshot[`item:${run.itemId}`] ?? null];
    });
    add({ key, messageId: q.messageId, title: q.title, next: "Check whether your input is still needed" },
      JSON.stringify([q.messageId, links]), prior.has(key) ? now : q.at + 720 * MINUTE);
  }
  tasks.sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
  // Bound each turn, not the backlog. Unrelated changes must not reset a task's
  // backoff. The next pass resumes with the oldest unprocessed result.
  const focus = tasks.filter(t => t.nextAt !== null && t.nextAt <= now).slice(0, 12);
  const focused = new Set(focus.map(t => t.key));
  return { tasks, watched, focus, results: results.filter(r => focused.has(r.key)).slice(0, 24) };
}

/** Only accept advisory notes on work presented this turn. No commands, model-
 * specified times, task creation, dismissals or approvals. Bad/missing notes
 * (including NO_UPDATE) never retire unresolved Inbox work. */
export function finishTasks(batch: ReturnType<typeof reconcileTasks>, reply: string, now: number) {
  const [text, block] = reply.split(/```pi-jobs-next\s*/i, 2);
  const notes = new Map<string, { next: string; blocked: boolean }>();
  if (block && block.length <= 6000 && block.trimEnd().endsWith("```")) {
    try {
      const updates: unknown = JSON.parse(block.trimEnd().slice(0, -3));
      if (Array.isArray(updates)) for (const row of updates.slice(0, batch.focus.length)) {
        if (typeof row?.key !== "string" || typeof row.next !== "string" || !["check", "decision"].includes(row.kind)) continue;
        const next = sanitizeText(row.next, 160);
        if (next) notes.set(row.key, { next, blocked: row.kind === "decision" });
      }
    } catch { /* The live queue remains authoritative. */ }
  }
  for (const task of batch.focus) {
    const note = notes.get(task.key);
    if (note) task.next = note.next;
    task.blocked = note?.blocked ?? task.blocked ?? !!task.messageId;
    const delay = task.blocked ? 720 : BACKOFF[Math.min(task.attempts, BACKOFF.length - 1)]!;
    task.nextAt = now + delay * MINUTE;
    task.attempts++;
  }
  // A result without a corresponding Inbox item may still need a follow-up.
  // Never consume an unseen receipt or one dispatched in the middle of this turn.
  const consumed = new Set(batch.results.filter(r => !r.key.startsWith("result:") || !notes.has(r.key)).map(r => r.id));
  return { update: text!.trim(), consumed };
}
