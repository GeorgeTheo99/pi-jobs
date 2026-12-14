import type { ChatAction, ItemState, Run } from "./api";
import { actionRunIds, commonFailure, foldPastFailures, groupWaiting, isGroup, itemsOfRuns, sortWaiting, suggestedQuestions } from "./inbox";
import { canClose, toItem, type Item } from "./items";

const run = (overrides: Partial<Run>): Run => ({
  id: 1,
  jobId: 1,
  trigger: "schedule",
  status: "succeeded",
  agent: "pi",
  payload: null,
  attempt: 1,
  retryOf: null,
  notBefore: null,
  followUpOf: null,
  instructions: null,
  mode: "command",
  itemId: 1,
  sessionId: null,
  repliedAt: null,
  closedAt: null,
  branch: null,
  worktree: null,
  baseCommit: null,
  headCommit: null,
  commits: 0,
  exitCode: 0,
  checkStatus: null,
  pushedTo: null,
  stillToShip: null,
  error: null,
  createdAt: "2026-11-22T00:00:00Z",
  startedAt: null,
  finishedAt: null,
  ...overrides,
});

const item = (id: number, state: ItemState, overrides: Partial<Run> = {}): Item =>
  toItem({
    id,
    jobId: overrides.jobId ?? 1,
    state,
    verdict: "unknown",
    runs: [run({ id, itemId: id, ...overrides })],
    latestWorkId: id,
    withChangesId: null,
    replied: false,
    canRelease: false,
  });

const failed = (id: number, overrides: Partial<Run> = {}) => item(id, "failed", { status: "failed", error: "The command exited with code 1", ...overrides });

test("a job that keeps failing waits as one group; other waiting items stay their own", () => {
  const waiting = sortWaiting([
    item(9, "decision", { jobId: 3, mode: "change" }),
    failed(4),
    failed(2),
    failed(7, { jobId: 2 }),
    failed(6, { error: "It timed out" }),
    failed(8, { jobId: 2, mode: "release" }),
    item(10, "decision", { jobId: 3, mode: "change" }),
    item(11, "decision", { jobId: 3, mode: "change" }),
  ]);
  const entries = groupWaiting(waiting);
  expect(entries).toMatchObject([
    { state: "failed", id: 8 },
    { kind: "failing", jobId: 1, items: [{ id: 2 }, { id: 4 }, { id: 6 }] },
    { state: "failed", id: 7 },
    { state: "decision", id: 9 },
    { state: "decision", id: 10 },
    { state: "decision", id: 11 },
  ]);
  const group = entries.find(isGroup)!;
  expect(commonFailure(group.items)).toEqual({ text: "The command exited with code 1", count: 2 });
  expect(groupWaiting(waiting.filter((i) => i.id !== 6)).some(isGroup)).toEqual(false);
});

test("triage takes precedence over failure groups, using the latest unreturned session, not the tmux target", () => {
  const held = (i: Item, sessionId: string | null, returnedAt: string | null = null) => ({
    ...i, latestHandoff: { id: i.id + 10, sessionId, returnedAt, alive: false, tmuxTarget: "0:3" } as NonNullable<Item["latestHandoff"]>,
  });
  const a = held(failed(1, { mode: "release" }), "a");
  const b = held(failed(2), "b");
  const other = held(failed(3), null);
  const returned = held(failed(4), "a", "2026-12-01T00:00:00Z");
  const last = held(item(8, "review", { jobId: 2 }), "a");
  expect(groupWaiting([a, b, other, returned, failed(5), failed(6), last])).toEqual([
    { kind: "triage", sessionId: "a", items: [a, last] },
    b, other,
    { kind: "failing", jobId: 1, items: [returned, failed(5), failed(6)] },
  ]);
});

test("past failures fold into one row per job, where the newest stood", () => {
  const past = (id: number, overrides: Partial<Run> = {}) => item(id, "closed", { status: "failed", ...overrides });
  const recent = [item(9, "closed"), past(8), past(7, { jobId: 2 }), past(6, { status: "timed_out", closedAt: "2026-11-23T00:00:00Z" }), item(5, "merged")];
  expect(foldPastFailures(recent).map((entry) => (isGroup(entry) ? `${entry.kind} job ${entry.jobId}: ${entry.items.map((i) => i.id).join(",")}` : entry.id))).toEqual([9, "past job 1: 8,6", 7, 5]);
});

test("suggested questions follow what is waiting", () => {
  expect(suggestedQuestions([])).toEqual([]);
  expect(suggestedQuestions([item(1, "review", { mode: "change" })])).toEqual([
    "What does this item need from me?",
    "Summarise the 1 change ready for review. Which look safe to release?",
  ]);
  const many = [failed(1), failed(2), failed(3), item(4, "decision", { mode: "change" }), item(5, "approval", { status: "awaiting_approval" })];
  expect(suggestedQuestions(many)).toEqual([
    "What needs me first among these 5 items?",
    "Clean up the inbox: which items can I close, and why?",
    "Group the 3 failures by cause. Which are still a problem?",
    "Summarise the 1 proposal waiting for my decision, with your recommendation for each",
  ]);
});

test("only finished items that didn't end with a release can be closed from the list", () => {
  expect(canClose(failed(1))).toEqual(true);
  expect(canClose(item(2, "decision", { mode: "change" }))).toEqual(true);
  expect(canClose(item(3, "approval", { status: "awaiting_approval" }))).toEqual(false);
  expect(canClose(failed(4, { mode: "release" }))).toEqual(false);
  expect(canClose(item(5, "partial", { mode: "release", stillToShip: "Mac DMG" }))).toEqual(false);
});

test("a chat card points at the items of the runs it names", () => {
  const action = (args: Record<string, unknown>) => ({ args }) as ChatAction;
  expect(actionRunIds(action({ runIds: [4, 2, "x"], closed: true }))).toEqual([4, 2]);
  expect(actionRunIds(action({ runId: 7 }))).toEqual([7]);
  expect(actionRunIds(action({ jobId: 3 }))).toEqual([]);
  expect([...itemsOfRuns([failed(2), failed(4), failed(6)], [4, 6, 99])]).toEqual([4, 6]);
});
