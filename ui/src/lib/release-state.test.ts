import type { ItemState, Run, RunPhase } from "./api";
import { WAITING_STATES, canClose, isPendingRelease, isWaitingState, toItem, type Item } from "./items";

const run = (overrides: Partial<Run> = {}): Run => ({
  id: 1,
  jobId: 1,
  trigger: "manual",
  status: "succeeded",
  agent: "pi",
  payload: null,
  attempt: 1,
  retryOf: null,
  notBefore: null,
  followUpOf: null,
  instructions: null,
  mode: "change",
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
  createdAt: "2026-12-27T00:00:00Z",
  startedAt: null,
  finishedAt: null,
  ...overrides,
});

const phase = (name: RunPhase["name"], status: RunPhase["status"]): RunPhase => ({
  name,
  status,
  startedAt: "2026-12-27T00:00:00Z",
  finishedAt: "2026-12-27T00:00:05Z",
  exitCode: status === "succeeded" ? 0 : 1,
  logStart: 0,
  logEnd: 42,
  error: status === "failed" ? `${name} failed` : null,
});

const makeItem = (state: ItemState, runs: Run[], latestWorkId = runs.at(-1)!.id, extras: Partial<Parameters<typeof toItem>[0]> = {}): Item =>
  toItem({
    id: runs[0]!.itemId,
    jobId: runs[0]!.jobId,
    state,
    verdict: "implemented",
    runs,
    latestWorkId,
    withChangesId: runs.find((r) => (r.commits ?? 0) > 0)?.id ?? null,
    replied: false,
    canRelease: false,
    ...extras,
  });

test("WAITING_STATES and isWaitingState classify owner-waiting states identically", () => {
  const states: ItemState[] = ["approval", "running", "decision", "review", "failed", "released", "partial", "merged", "closed"];
  expect(WAITING_STATES).toEqual(["approval", "decision", "review", "failed"]);
  expect(states.filter(isWaitingState)).toEqual(["approval", "decision", "review", "failed"]);
});

test("isPendingRelease matches partial releases and unclosed verify-failed releases, including as an array filter predicate", () => {
  const partial = makeItem("partial", [
    run({ id: 1, commits: 1 }),
    run({ id: 2, mode: "release", status: "succeeded", stillToShip: "Mac DMG" }),
  ], 2);

  const partialWithAsk = makeItem("partial", [
    run({ id: 3, itemId: 3, commits: 1 }),
    run({ id: 4, itemId: 3, mode: "release", status: "succeeded", stillToShip: "Homebrew" }),
    run({ id: 5, itemId: 3, mode: "ask", status: "succeeded" }),
  ], 4);

  const verifyFailed = makeItem("failed", [
    run({ id: 6, itemId: 6, commits: 1 }),
    run({
      id: 7,
      itemId: 6,
      mode: "release",
      status: "failed",
      phases: [phase("agent", "succeeded"), phase("verify", "failed")],
    }),
  ], 7);

  const agentFailedRelease = makeItem("failed", [
    run({ id: 8, itemId: 8, commits: 1 }),
    run({
      id: 9,
      itemId: 8,
      mode: "release",
      status: "failed",
      phases: [phase("agent", "failed"), phase("verify", "skipped")],
    }),
  ], 9);

  const timedOutVerifyRelease = makeItem("failed", [
    run({ id: 10, itemId: 10, commits: 1 }),
    run({
      id: 11,
      itemId: 10,
      mode: "release",
      status: "timed_out",
      phases: [phase("agent", "succeeded"), phase("verify", "timed_out")],
    }),
  ], 11);

  const closedVerifyFailed = makeItem("failed", [
    run({ id: 12, itemId: 12, commits: 1 }),
    run({
      id: 13,
      itemId: 12,
      mode: "release",
      status: "failed",
      closedAt: "2026-12-27T01:00:00Z",
      phases: [phase("agent", "succeeded"), phase("verify", "failed")],
    }),
  ], 13);

  const runningDuringAsk = makeItem("running", [
    run({ id: 14, itemId: 14, commits: 1 }),
    run({ id: 15, itemId: 14, mode: "release", status: "succeeded", stillToShip: "iOS" }),
    run({ id: 16, itemId: 14, mode: "ask", status: "running" }),
  ], 15);

  const released = makeItem("released", [
    run({ id: 17, itemId: 17, commits: 1 }),
    run({ id: 18, itemId: 17, mode: "release", status: "succeeded", stillToShip: null }),
  ], 18);

  const all = [
    partial,
    partialWithAsk,
    verifyFailed,
    agentFailedRelease,
    timedOutVerifyRelease,
    closedVerifyFailed,
    runningDuringAsk,
    released,
  ];

  expect(all.filter(isPendingRelease).map((item) => item.id)).toEqual([
    partial.id,
    partialWithAsk.id,
    verifyFailed.id,
  ]);
  expect(canClose(partial)).toBe(false);
  expect(canClose(verifyFailed)).toBe(false);

  const heldReview = makeItem("review", [run({ id: 19, itemId: 19, commits: 1 })], 19, {
    latestHandoff: {
      id: 1,
      runId: 19,
      agent: "pi",
      cwd: "/tmp/repo",
      branch: "pi-jobs/1/run-19",
      tmuxSession: "0",
      tmuxWindowId: "@1",
      tmuxTarget: "0:1",
      tmuxWindowName: "pj-19",
      handoffFile: "/tmp/h.md",
      createdAt: "2026-12-27T00:00:00Z",
      returnedAt: null,
      sessionId: "11111111-2222-4333-8444-555555555555",
      exitCode: null,
      alive: false,
      terminalUrl: null,
      attachCommand: "tmux attach",
    },
  });
  expect(canClose(heldReview)).toBe(false);
  expect(canClose({ ...heldReview, latestHandoff: { ...heldReview.latestHandoff!, returnedAt: "2026-12-27T01:00:00Z" } })).toBe(true);
});
