import { isReleaseMode, type ChatAction } from "./api";
import { canClose, isPastFailure, type Item, type ItemState } from "./items";

/** A job's failures waiting on the owner, from this many, show as one group instead of a card each. */
export const GROUP_MIN = 3;

/** Owner decisions first, then held items. Failed releases lead within each group. */
const ORDER: ItemState[] = ["failed", "approval", "decision", "review"];
const rank = (item: Item) => (item.state === "failed" && isReleaseMode(item.latestWork.mode) ? -1 : ORDER.indexOf(item.state));

export function sortWaiting(items: Item[]): Item[] {
  return [...items].sort((a, b) => Number(withPi(a)) - Number(withPi(b)) || rank(a) - rank(b) || a.latest.id - b.latest.id);
}

/** Several items of one job shown as one entry. */
export interface ItemGroup {
  kind: "failing" | "past";
  jobId: number;
  items: Item[];
}

export interface TriageGroup {
  kind: "triage";
  sessionId: string;
  items: HandedOffItem[];
}

export const isGroup = <T extends ItemGroup | TriageGroup>(entry: Item | T): entry is T => "kind" in entry;

type HandedOffItem = Item & { latestHandoff: NonNullable<Item["latestHandoff"]> };

export function withPi<T extends Pick<Item, "latestHandoff">>(item: T): item is T & { latestHandoff: NonNullable<Item["latestHandoff"]> } {
  return Boolean(item.latestHandoff && !item.latestHandoff.returnedAt);
}

/** `items` in order, with each job's matching items folded into one group where the first of them stood, when there are `min` or more. */
function fold(items: Item[], kind: ItemGroup["kind"], matches: (item: Item) => boolean, min: number): (Item | ItemGroup)[] {
  const byJob = new Map<number, Item[]>();
  for (const item of items) if (matches(item)) byJob.set(item.root.jobId, [...(byJob.get(item.root.jobId) ?? []), item]);
  const entries: (Item | ItemGroup)[] = [];
  const placed = new Set<number>();
  for (const item of items) {
    const members = matches(item) ? byJob.get(item.root.jobId)! : [];
    if (members.length < min) entries.push(item);
    else if (!placed.has(item.root.jobId)) {
      placed.add(item.root.jobId);
      entries.push({ kind, jobId: item.root.jobId, items: members });
    }
  }
  return entries;
}

/** Keep handoffs out of failure groups so even the last member can be returned individually.
 * A tmux window may close or be reused; only the launch's session ID identifies its items. */
export function groupWaiting(waiting: Item[]): (Item | ItemGroup | TriageGroup)[] {
  const entries = fold(waiting, "failing", (item) =>
    !withPi(item) && item.state === "failed" && !isReleaseMode(item.latestWork.mode), GROUP_MIN);
  const sessions = new Map<string, TriageGroup>();
  const result: (Item | ItemGroup | TriageGroup)[] = [];
  for (const entry of entries) {
    if (isGroup(entry) || !withPi(entry) || !entry.latestHandoff.sessionId) {
      result.push(entry);
      continue;
    }
    const { sessionId } = entry.latestHandoff;
    const group = sessions.get(sessionId);
    if (group) group.items.push(entry);
    else {
      const first: TriageGroup = { kind: "triage", sessionId, items: [entry] };
      sessions.set(sessionId, first);
      result.push(first);
    }
  }
  return result.map((entry) => isGroup(entry) && entry.kind === "triage" && entry.items.length === 1 ? entry.items[0]! : entry);
}

/** Recent items (newest first) with each job's past failures (closed, or superseded by a later success) folded into one entry: history, not work. */
export function foldPastFailures(recent: Item[]): (Item | ItemGroup)[] {
  return fold(recent, "past", isPastFailure, 2);
}

/** What went wrong for an item that failed, as its card says it. */
export const failureText = (item: Item): string | null =>
  item.latestWork.failureSummary ?? item.latestWork.error ?? (item.latestWork.status === "timed_out" ? "Timed out" : item.latest.summaryHeadline ?? null);

/** What most of a group's failures say went wrong, and how many say it; null when they say nothing. */
export function commonFailure(items: Item[]): { text: string; count: number } | null {
  const counts = new Map<string, number>();
  for (const item of items) {
    const text = failureText(item);
    if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1])[0];
  return top ? { text: top[0], count: top[1] } : null;
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Questions worth asking about what is waiting, most useful first; none when nothing waits. */
export function suggestedQuestions(waiting: Item[]): string[] {
  if (waiting.length === 0) return [];
  const of = (state: ItemState) => waiting.filter((item) => item.state === state).length;
  const [failed, decisions, reviews, approvals] = [of("failed"), of("decision"), of("review"), of("approval")];
  const questions = [waiting.length === 1 ? "What does this item need from me?" : `What needs me first among these ${waiting.length} items?`];
  if (waiting.filter(canClose).length > GROUP_MIN) questions.push("Clean up the inbox: which items can I close, and why?");
  if (failed >= 2) questions.push(`Group the ${failed} failures by cause. Which are still a problem?`);
  if (decisions >= 1) questions.push(`Summarise the ${count(decisions, "proposal")} waiting for my decision, with your recommendation for each`);
  if (reviews >= 1) questions.push(`Summarise the ${count(reviews, "change")} ready for review. Which look safe to release?`);
  if (approvals >= 2) questions.push(`Which of the ${approvals} runs waiting for approval should start?`);
  return questions.slice(0, 4);
}

/** The runs a proposed action names, so the Inbox can point at their items. */
export function actionRunIds(action: ChatAction): number[] {
  const { runId, runIds } = action.args;
  return [runId, ...(Array.isArray(runIds) ? runIds : [])].filter((id): id is number => typeof id === "number");
}

/** The ids of the items that have any of these runs. */
export function itemsOfRuns(items: Item[], runIds: number[]): Set<number> {
  const wanted = new Set(runIds);
  return new Set(items.filter((item) => item.runs.some((run) => wanted.has(run.id))).map((item) => item.id));
}
