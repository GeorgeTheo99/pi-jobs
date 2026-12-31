import { agentLabel, type ItemData, type Job, type Run } from "./api";
import { activeRun, ITEM_STATE_LABELS, toItem, type Item } from "./items";
import { withPi } from "./inbox";

export function workingOn(run: Run) {
  if (run.status === "queued") return run.mode === "release" ? "Release queued" : "Queued";
  if (run.live?.phase === "check") return "Running checks";
  if (run.mode === "release") return "Releasing";
  if (run.mode === "propose") return "Preparing proposal";
  if (run.mode === "ask") return "Investigating";
  return "Running";
}

export function workerName(run: Run) {
  return run.mode === "command" ? "Command" : run.profileSnapshot?.profileName || (run.agent ? agentLabel(run.agent) : "Agent");
}

/** A passing branch check, a manual mark and an actual release verification are different evidence. */
export function evidence(item: Item) {
  const run = item.latestWork;
  if (item.state === "released") {
    if (run.releaseEvidence === "verified") return run.verifiedByRunId ? `Verified after run #${run.verifiedByRunId}` : "Release verified";
    if (run.releaseEvidence === "manual") return "Marked released by owner";
    if (run.releaseEvidence === "base") return "On the base branch. No verification command.";
    return "Verification not recorded";
  }
  if (item.state === "closed" && run.closedAt && item.withChanges && !item.withChanges.merged) return "Closed without merging";
  if (item.withChanges?.checkStatus === "passed") return "Branch checks passed";
  return null;
}

/** A mention is a reason to compare work, not evidence that a fix shipped, or
 * permission to hide an item. Do not reproduce agent instructions in the UI. */
export function parallelWork(item: Item, rows: ItemData[], jobs?: Map<number, Job>) {
  const repo = jobs?.get(item.root.jobId)?.repoPath?.replace(/\/+$/, "");
  const head = item.withChanges?.headCommit;
  const mention = new RegExp(`\\bitem\\s*#?${item.id}\\b`, "i");
  return rows.flatMap(other => {
    if (other.id === item.id || other.state !== "running") return [];
    if (other.jobId !== item.root.jobId && (!repo || jobs?.get(other.jobId)?.repoPath?.replace(/\/+$/, "") !== repo)) return [];
    const run = activeRun(other);
    if (!run) return [];
    const note = run.instructions ?? "";
    const references = mention.test(note) || !!(head && head.length >= 7 && note.match(/\b[0-9a-f]{7,64}\b/gi)?.some(sha => head.startsWith(sha.toLowerCase())));
    return [{ run, references }];
  }).sort((a, b) => Number(b.references) - Number(a.references));
}

/** Fresh, owner-visible status beside an old message, never an input to an action.
 * Legacy check-ins didn't record their source. Only link a unique matching run/item pair. */
export function currentStatus(message: { relatedRun?: number; text: string; role: string }, rows: ItemData[]) {
  if (message.role !== "notification" && message.role !== "report") return null;
  let id = message.relatedRun;
  let itemId: number | undefined;
  if (!id) {
    const runs = new Set([...message.text.matchAll(/\brun\s*#?(\d+)\b/gi)].map(m => Number(m[1])));
    const items = new Set([...message.text.matchAll(/\bitem\s*#?(\d+)\b/gi)].map(m => Number(m[1])));
    if (runs.size !== 1 || items.size !== 1) return null;
    [id] = runs;
    [itemId] = items;
  }
  const row = rows.find(row => (!itemId || row.id === itemId) && row.runs.some(run => run.id === id));
  if (!row) return null;
  const item = toItem(row);
  const active = activeRun(item);
  const target = active ?? item.latestWork;
  const held = withPi(item);
  if (target.id === id && !active && !held && !["closed", "merged", "released"].includes(item.state)) return null;
  if (!active && !held && id && target.id < id && item.state !== "closed" && item.state !== "merged") return null;
  return { to: `/runs/${target.id}`, label: held ? "With Pi" : active ? workingOn(active) : ITEM_STATE_LABELS[item.state] };
}
