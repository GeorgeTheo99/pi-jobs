import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  WAITING_STATES,
  isPendingRelease,
  isWaitingState,
  type ItemState,
} from "../shared/release-state.ts";
import { HandoffService, type TmuxExecutor, type TmuxWindow } from "../src/handoff.ts";
import {
  WAITING_STATES as ITEMS_WAITING_STATES,
  isPendingRelease as itemsIsPendingRelease,
  isWaitingState as itemsIsWaitingState,
  itemView,
  listItems,
  listRunView,
} from "../src/items.ts";
import { managerInbox } from "../src/manager-inbox.ts";
import type { RunPhase } from "../src/result.ts";
import { Runner } from "../src/runner.ts";
import { INTERRUPTED, ItemHandedOffError, Store, type JobInput } from "../src/store.ts";
import { FAKE_AGENT, makeRepo, waitForFinish } from "./helpers.ts";

const noMerged = { mergedRuns: async () => new Set<number>() };

function phase(name: RunPhase["name"], status: RunPhase["status"]): RunPhase {
  return {
    name,
    status,
    startedAt: "2026-12-27T01:00:00.000Z",
    finishedAt: status === "running" ? null : "2026-12-27T01:00:05.000Z",
    exitCode: status === "succeeded" ? 0 : status === "failed" ? 1 : null,
    logStart: 0,
    logEnd: status === "running" ? null : 64,
    error: status === "failed" ? `${name} failed` : null,
  };
}

function makeFixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-release-state-"));
  const stateDir = path.join(root, "state");
  const dbPath = path.join(stateDir, "pi-jobs.db");
  const repo = makeRepo(root);
  const cmdDir = path.join(root, "cmd-dir");
  mkdirSync(cmdDir, { recursive: true });
  let store = new Store(dbPath);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const jobInput = (overrides: Partial<JobInput> = {}): JobInput => ({
    name: "Release job",
    kind: "agent",
    command: null,
    repoPath: repo,
    baseRef: "main",
    prompt: "Fix incoming issue",
    agent: null,
    schedule: null,
    timeoutMinutes: 5,
    checkCommand: "true",
    pushBranch: false,
    catchUp: true,
    retries: 1,
    watchCommand: null,
    approveRuns: false,
    proposeBeforeApproval: false,
    releaseInstructions: "Merge and deploy",
    verifyCommand: "true",
    autoRelease: false,
    autoReverify: false,
    enabled: true,
    ...overrides,
  });

  const reopenStore = () => {
    store.close();
    store = new Store(dbPath);
    return store;
  };

  return { root, stateDir, dbPath, repo, cmdDir, get store() { return store; }, reopenStore, jobInput };
}

class MemoryTmux implements TmuxExecutor {
  windows: TmuxWindow[] = [];
  private seq = 1;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async listWindows(): Promise<TmuxWindow[]> {
    return [...this.windows];
  }

  async openWindow(opts: { sessionId: string; session: string; name: string; cwd: string; argv: string[] }): Promise<TmuxWindow> {
    const index = this.seq++;
    const win: TmuxWindow = {
      session: opts.session,
      index,
      id: `@${index}`,
      name: opts.name,
      sessionId: opts.sessionId,
      exitCode: null,
    };
    this.windows.push(win);
    return win;
  }

  async selectWindow(windowId: string): Promise<boolean> {
    return this.windows.some((w) => w.id === windowId);
  }
}

test("shared waiting and pending-release predicates re-export identically and agree across Store, Inbox items, and Manager", async (t) => {
  assert.equal(ITEMS_WAITING_STATES, WAITING_STATES);
  assert.equal(itemsIsWaitingState, isWaitingState);
  assert.equal(itemsIsPendingRelease, isPendingRelease);

  const allStates: ItemState[] = ["approval", "running", "decision", "review", "failed", "released", "partial", "merged", "closed"];
  assert.deepEqual(
    allStates.filter(isWaitingState),
    ["approval", "decision", "review", "failed"],
  );

  const fx = makeFixture(t);
  const job = fx.store.createJob(fx.jobInput({ approveRuns: true }), null);

  const seedWork = (label: string) => {
    const r = fx.store.createRun(job.id, "manual", "pi", JSON.stringify({ title: label }), "queued", "change");
    return fx.store.updateRun(r.id, {
      status: "succeeded",
      commits: 1,
      headCommit: "1111111222222233333334444444555555566666",
      checkStatus: "passed",
      summary: `${label}\nVerdict: implemented`,
    });
  };

  // 1. Succeeded partial release -> pending release, not waiting on owner.
  const partialWork = seedWork("Partial release");
  const partialRel = fx.store.createRelease(partialWork, "pi", "Ship");
  fx.store.updateRun(partialRel.id, { status: "succeeded", stillToShip: "Homebrew bottle" });

  // 2. Partial release followed by finished ask run -> still pending release, not waiting.
  const partialAskedWork = seedWork("Partial with ask");
  const partialAskedRel = fx.store.createRelease(partialAskedWork, "pi", "Ship");
  fx.store.updateRun(partialAskedRel.id, { status: "succeeded", stillToShip: "iOS TestFlight" });
  const askOnPartial = fx.store.createFollowUp(fx.store.getRun(partialAskedRel.id)!, "pi", "Why is iOS still pending?", "ask");
  fx.store.updateRun(askOnPartial.id, { status: "succeeded", summary: "App Store Connect processing." });

  // 3. Failed release where verify phase failed -> pending release AND waiting on owner ("failed").
  const verifyFailWork = seedWork("Verify failed release");
  const verifyFailRel = fx.store.createRelease(verifyFailWork, "pi", "Ship");
  fx.store.updateRun(verifyFailRel.id, {
    status: "failed",
    error: "The verify command failed: CDN stale",
    phases: [phase("agent", "succeeded"), phase("verify", "failed")],
  });

  // 4. Verify-failed release followed by failed ask run -> still pending release AND waiting ("failed").
  const verifyFailAskedWork = seedWork("Verify failed with failed ask");
  const verifyFailAskedRel = fx.store.createRelease(verifyFailAskedWork, "pi", "Ship");
  fx.store.updateRun(verifyFailAskedRel.id, {
    status: "failed",
    error: "The verify command failed: edge node lagging",
    phases: [phase("agent", "succeeded"), phase("verify", "failed")],
  });
  const failedAsk = fx.store.createFollowUp(fx.store.getRun(verifyFailAskedRel.id)!, "pi", "Check CDN headers", "ask");
  fx.store.updateRun(failedAsk.id, { status: "failed", error: "transient error" });

  // 5. Full release -> neither pending nor waiting.
  const fullWork = seedWork("Full release");
  const fullRel = fx.store.createRelease(fullWork, "pi", "Ship");
  fx.store.updateRun(fullRel.id, { status: "succeeded", stillToShip: null });

  // 6. Release failed before verify (agent phase failed, no failed verify phase) -> waiting ("failed"), NOT pending release.
  const preVerifyWork = seedWork("Agent failed release");
  const preVerifyRel = fx.store.createRelease(preVerifyWork, "pi", "Ship");
  fx.store.updateRun(preVerifyRel.id, {
    status: "failed",
    error: "The agent reported that it did not release",
    phases: [phase("agent", "failed"), phase("verify", "skipped")],
  });

  // 7. Timed-out release (even in verify phase) -> waiting ("failed"), NOT pending release.
  const timedOutWork = seedWork("Timed out release");
  const timedOutRel = fx.store.createRelease(timedOutWork, "pi", "Ship");
  fx.store.updateRun(timedOutRel.id, {
    status: "timed_out",
    error: "Timed out after 5m",
    phases: [phase("agent", "succeeded"), phase("verify", "timed_out")],
  });

  // 8. Canceled release -> closed, neither waiting nor pending.
  const canceledWork = seedWork("Canceled release");
  const canceledRel = fx.store.createRelease(canceledWork, "pi", "Ship");
  fx.store.updateRun(canceledRel.id, { status: "canceled" });

  // 9. Closed verify-failed release -> excluded from pending releases in Store, Inbox, and Manager; still state="failed" because closing doesn't settle a failed release.
  const closedVerifyFailWork = seedWork("Closed verify-failed release");
  const closedVerifyFailRel = fx.store.createRelease(closedVerifyFailWork, "pi", "Ship");
  fx.store.updateRun(closedVerifyFailRel.id, {
    status: "failed",
    closedAt: "2026-12-27T02:00:00.000Z",
    error: "The verify command failed",
    phases: [phase("agent", "succeeded"), phase("verify", "failed")],
  });

  // 10. Partial release superseded by newer change follow-up -> older release no longer pending; item is now in review.
  const supersededWork = seedWork("Superseded partial release");
  const supersededRel = fx.store.createRelease(supersededWork, "pi", "Ship");
  fx.store.updateRun(supersededRel.id, { status: "succeeded", stillToShip: "Desktop DMG" });
  const newerChange = fx.store.createFollowUp(fx.store.getRun(supersededRel.id)!, "pi", "Fix DMG signing", "change");
  fx.store.updateRun(newerChange.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "2222222333333344444445555555666667777777",
    checkStatus: "passed",
    summary: "Signed DMG\nVerdict: fixed",
  });

  // 11. Non-release failed change run (even with a phase entry) -> waiting ("failed"), NOT pending release.
  const failedChange = fx.store.createRun(job.id, "webhook", "pi", '{"title":"Failed change"}', "queued", "change");
  fx.store.updateRun(failedChange.id, {
    status: "failed",
    error: "Check failed",
    phases: [phase("agent", "succeeded"), phase("check", "failed")],
  });

  // 12. Approval and decision waiting items -> waiting, NOT pending release.
  const approvalRun = fx.store.createRun(job.id, "webhook", "pi", '{"title":"Needs approval"}', "awaiting_approval", "change");
  const decisionRun = fx.store.createRun(job.id, "webhook", "pi", '{"title":"Needs decision"}', "queued", "change");
  fx.store.updateRun(decisionRun.id, { status: "succeeded", commits: 0, summary: "Choose migration path\nVerdict: needs your decision" });

  const expectedPendingItemIds = new Set([
    partialWork.itemId,
    partialAskedWork.itemId,
    verifyFailWork.itemId,
    verifyFailAskedWork.itemId,
  ]);
  const expectedWaitingItemIds = new Set([
    verifyFailWork.itemId,
    verifyFailAskedWork.itemId,
    preVerifyRel.itemId,
    timedOutRel.itemId,
    closedVerifyFailRel.itemId,
    supersededWork.itemId,
    failedChange.itemId,
    approvalRun.itemId,
    decisionRun.itemId,
  ]);

  // 1) SQL selector store.pendingReleases()
  const sqlPendingItems = new Set(fx.store.pendingReleases().map((r) => r.itemId));
  assert.deepEqual(sqlPendingItems, expectedPendingItemIds);

  // 2) Server listItems() + shared predicates (both ItemView directly and hydrated latestWork form)
  const items = await listItems(fx.store, noMerged);
  const viewPendingItems = new Set(items.filter(isPendingRelease).map((i) => i.id));
  const hydratedPendingItems = new Set(
    items
      .filter((i) => isPendingRelease({ state: i.state, latestWork: i.runs.find((r) => r.id === i.latestWorkId)! }))
      .map((i) => i.id),
  );
  const viewWaitingItems = new Set(items.filter((i) => isWaitingState(i.state)).map((i) => i.id));
  assert.deepEqual(viewPendingItems, expectedPendingItemIds);
  assert.deepEqual(hydratedPendingItems, expectedPendingItemIds);
  assert.deepEqual(viewWaitingItems, expectedWaitingItemIds);

  // 3) Manager inbox snapshot & counts
  const mgr = managerInbox(fx.store, null);
  const mgrMarks = new Map(
    Object.entries(mgr.snapshot)
      .filter(([key]) => key.startsWith("item:"))
      .map(([key, raw]) => [Number(key.slice("item:".length)), JSON.parse(raw) as { state: ItemState; outstanding: boolean }]),
  );
  const mgrPendingItems = new Set([...mgrMarks.entries()].filter(([, m]) => m.outstanding).map(([id]) => id));
  const mgrWaitingItems = new Set([...mgrMarks.entries()].filter(([, m]) => isWaitingState(m.state)).map(([id]) => id));
  assert.deepEqual(mgrPendingItems, expectedPendingItemIds);
  assert.deepEqual(mgrWaitingItems, expectedWaitingItemIds);
  assert.match(mgr.brief, new RegExp(`${expectedWaitingItemIds.size} waiting .*, ${expectedPendingItemIds.size} pending releases`));
});

test("characterizes intentional differences between SQL store.pendingReleases and item/Manager views", async (t) => {
  const fx = makeFixture(t);
  const pausedJob = fx.store.createJob(
    fx.jobInput({ name: "Paused manual-verify job", enabled: false, autoReverify: false, verifyCommand: null }),
    null,
  );
  const activeJob = fx.store.createJob(fx.jobInput({ name: "Active job" }), null);

  const makePartialItem = (jobId: number, label: string) => {
    const work = fx.store.createRun(jobId, "manual", "pi", JSON.stringify({ title: label }), "queued", "change");
    fx.store.updateRun(work.id, {
      status: "succeeded",
      commits: 1,
      headCommit: "abcdef0123456789abcdef0123456789abcdef01",
      summary: `${label}\nVerdict: fixed`,
    });
    const rel = fx.store.createRelease(fx.store.getRun(work.id)!, "pi", "Ship");
    return fx.store.updateRun(rel.id, { status: "succeeded", stillToShip: `${label} package` });
  };

  // Difference 1: Active (`running`/`queued`) auxiliary `ask` turn on a pending-release item.
  // - SQL `store.pendingReleases()` still includes the release run (so >500-item-old pending releases remain in `listItems` while a question runs; `Runner.reverifyDue` defers at sweep time).
  // - `itemView` sets `state: "running"` so `isPendingRelease(view)` is false (shown under In progress, not Pending releases).
  // - `managerInbox` omits active items completely so transient turn ticks don't wake the model.
  const activeAskRel = makePartialItem(activeJob.id, "Active ask on partial");
  const askTurn = fx.store.createFollowUp(activeAskRel, "pi", "Is the package building?", "ask");
  fx.store.updateRun(askTurn.id, { status: "running", startedAt: "2026-12-27T03:00:00.000Z" });

  assert.equal(fx.store.pendingReleases().some((r) => r.id === activeAskRel.id), true);
  const activeAskView = itemView(fx.store.itemRuns(activeAskRel.itemId).map((r) => listRunView(r, false)), activeJob);
  assert.equal(activeAskView.state, "running");
  assert.equal(isPendingRelease(activeAskView), false);
  assert.equal(Object.hasOwn(managerInbox(fx.store, null).snapshot, `item:${activeAskRel.itemId}`), false);

  // Difference 2: Active batch membership (`batch_members`).
  // - SQL `store.pendingReleases()` is a pure run-level query and still returns an unclosed release run on a member item.
  // - `listItems` and `managerInbox` hide active non-batch members, and `itemView(..., batch)` overrides member state to `"decision"` (`isPendingRelease === false`).
  const batchMemberRel = makePartialItem(activeJob.id, "Batched member");
  const sibling = fx.store.createRun(activeJob.id, "webhook", "pi", '{"title":"Sibling"}', "queued", "change");
  fx.store.updateRun(sibling.id, { status: "failed", error: "boom" });
  const batchRoot = fx.store.createRun(activeJob.id, "manual", "pi", "Combined", "queued", "change");
  fx.store.linkBatch(batchRoot.itemId, [batchMemberRel, fx.store.getRun(sibling.id)!]);
  fx.store.updateRun(batchRoot.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "9999999000000011111112222222333333344444",
    summary: "Combined fix\nVerdict: fixed",
  });

  assert.equal(fx.store.pendingReleases().some((r) => r.id === batchMemberRel.id), true);
  const memberBatch = fx.store.batchFor(batchMemberRel.itemId);
  const memberView = itemView(fx.store.itemRuns(batchMemberRel.itemId).map((r) => listRunView(r, false)), activeJob, null, memberBatch);
  assert.equal(memberView.state, "decision");
  assert.equal(isPendingRelease(memberView), false);
  assert.equal((await listItems(fx.store, noMerged)).some((i) => i.id === batchMemberRel.itemId), false);
  assert.equal(Object.hasOwn(managerInbox(fx.store, null).snapshot, `item:${batchMemberRel.itemId}`), false);

  // Difference 3: Closed partial release (`status = 'succeeded'`, `stillToShip != null`, `closedAt != null`).
  // - SQL `store.pendingReleases()` excludes `closed_at IS NOT NULL` so closed runs are never background-reverified.
  // - `itemView` prioritizes `stillToShip` (`state === "partial"`) over `closedAt` because closing cannot settle a release, so `isPendingRelease(view)` stays true.
  const closedPartialRel = makePartialItem(activeJob.id, "Closed partial");
  fx.store.updateRun(closedPartialRel.id, { closedAt: "2026-12-27T03:30:00.000Z" });

  assert.equal(fx.store.pendingReleases().some((r) => r.id === closedPartialRel.id), false);
  const closedPartialView = itemView(fx.store.itemRuns(closedPartialRel.itemId).map((r) => listRunView(r, false)), activeJob);
  assert.equal(closedPartialView.state, "partial");
  assert.equal(isPendingRelease(closedPartialView), true);

  // Difference 4: Job flags (`enabled: false`, `autoReverify: false`, `verifyCommand: null`, optional `jobId`) and >500-item window.
  // - `store.pendingReleases(jobId)` ignores job pause/reverify flags so `listItems` keeps old (>500) pending releases visible.
  // - A failure before verification isn't eligible for background rechecks. Both owner queues
  //   must retain it beyond the recent-history cap until the owner resolves it.
  const ancientPausedPartial = makePartialItem(pausedJob.id, "Ancient paused partial");
  const ancientPreVerifyWork = fx.store.createRun(pausedJob.id, "manual", "pi", '{"title":"Ancient failed deploy"}', "queued", "change");
  fx.store.updateRun(ancientPreVerifyWork.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "7777777888888899999990000000111111122222",
    summary: "Change\nVerdict: fixed",
  });
  const ancientPreVerifyRel = fx.store.createRelease(fx.store.getRun(ancientPreVerifyWork.id)!, "pi", "Ship");
  fx.store.updateRun(ancientPreVerifyRel.id, {
    status: "failed",
    error: "Push rejected before verify",
    phases: [phase("agent", "failed")],
  });

  fx.store.transaction(() => {
    for (let i = 0; i < 505; i++) {
      const filler = fx.store.createRun(activeJob.id, "schedule", "pi", null, "queued", "change");
      fx.store.updateRun(filler.id, { status: "succeeded", commits: 0, summary: "No-op\nVerdict: not actionable" });
    }
  });

  assert.deepEqual(fx.store.pendingReleases(pausedJob.id).map((r) => r.id), [ancientPausedPartial.id]);
  const listed = new Map((await listItems(fx.store, noMerged)).map(i => [i.id, i]));
  assert.equal(listed.get(ancientPausedPartial.itemId)?.state, "partial", "retain old pending release even on paused job");
  const ancient = listed.get(ancientPreVerifyRel.itemId);
  assert.equal(ancient?.state, "failed", "do not hide an old failed release from the owner's Inbox");
  assert.equal(isPendingRelease(ancient!), false, "retaining the decision does not make it a recheck candidate");
  assert.equal([...listed.values()].filter(i => i.state === "closed").length, 500, "finished history stays bounded");
  const mgrAfter505 = managerInbox(fx.store, null);
  assert.equal(Object.hasOwn(mgrAfter505.snapshot, `item:${ancientPausedPartial.itemId}`), true);
  assert.equal(Object.hasOwn(mgrAfter505.snapshot, `item:${ancientPreVerifyRel.itemId}`), true, "Manager tracks waiting items beyond 500");
});

test("restart preserves waiting approvals, interrupted proposals/releases, pending-release cooldowns, Pi handoffs, and scheduled commands", async (t) => {
  const fx = makeFixture(t);

  // Install an isolated fake `pi` executable so HandoffService validates without host dependencies.
  const binDir = path.join(fx.root, "bin");
  mkdirSync(binDir, { recursive: true });
  const fakePi = path.join(binDir, "pi");
  writeFileSync(fakePi, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_AGENT}' edit "$@"\n`);
  chmodSync(fakePi, 0o755);

  const configureFakeAgents = (store: Store) => {
    const settings = store.getSettings();
    settings.agents.pi = { command: `${process.execPath} ${FAKE_AGENT} noop {prompt}` };
    settings.notifyCommand = null;
    store.saveSettings(settings);
  };
  configureFakeAgents(fx.store);

  const approvalJob = fx.store.createJob(
    fx.jobInput({ name: "Gated worker", approveRuns: true, schedule: "0 6 * * *" }),
    null,
  );
  const releaseJob = fx.store.createJob(
    fx.jobInput({ name: "Shipper", autoReverify: true, verifyCommand: "exit 1" }),
    null,
  );
  const commandOut = path.join(fx.cmdDir, "ran.txt");
  const commandJob = fx.store.createJob(
    fx.jobInput({
      name: "Scheduled shell check",
      kind: "command",
      repoPath: fx.cmdDir,
      baseRef: "",
      prompt: "",
      command: `printf 'ok:%s' "$PI_JOBS_TRIGGER" > "${commandOut}"`,
      schedule: "0 * * * *",
      releaseInstructions: null,
      verifyCommand: null,
    }),
    null,
  );

  // 1. Plain `awaiting_approval` run.
  const waitingApproval = fx.store.createRun(approvalJob.id, "webhook", "pi", '{"title":"Plain approval"}', "awaiting_approval");

  // 2. `awaiting_approval` item with an in-flight `propose` run when the server stops.
  const proposingApproval = fx.store.createRun(approvalJob.id, "watch", "pi", '{"id":"w1","title":"Triage in flight"}', "awaiting_approval");
  const runningProposal = fx.store.createProposal(proposingApproval, "pi");
  fx.store.updateRun(runningProposal.id, { status: "running", startedAt: "2026-12-27T04:00:00.000Z" });

  // 3. `awaiting_approval` item handed off to an interactive Pi session (using isolated fakePi launcher).
  const handedOffApproval = fx.store.createRun(approvalJob.id, "webhook", "pi", '{"title":"Held by Pi"}', "awaiting_approval");
  const tmux = new MemoryTmux();
  const makeHandoffs = (store: Store, runner: Runner) =>
    new HandoffService({
      store,
      stateDir: fx.stateDir,
      worktreeDir: runner.worktreeDir,
      logPath: (runId) => runner.logPath(runId),
      piModels: runner.piModels,
      handoffDir: path.join(fx.root, "handoffs"),
      tmux,
    });
  let runner = new Runner({ store: fx.store, stateDir: fx.stateDir, killGraceMs: 200, retryDelayMs: 50 });
  const settingsWithFakePi = fx.store.getSettings();
  settingsWithFakePi.agents.pi = { command: `${fakePi} -p {prompt}` };
  fx.store.saveSettings(settingsWithFakePi);
  let handoffs = makeHandoffs(fx.store, runner);
  const launchedHandoff = await handoffs.handoffItem(handedOffApproval, approvalJob, {
    note: "Inspect before approving",
    requestedBy: "owner",
  });
  assert.equal(launchedHandoff.alive, true);
  assert.equal(fx.store.itemHeldByPi(handedOffApproval.itemId), true);
  configureFakeAgents(fx.store);

  // 4. Mid-flight `release` run vs an existing partial release with a recent `recheckedAt` timestamp.
  const midReleaseWork = fx.store.createRun(releaseJob.id, "manual", "pi", '{"title":"Interrupted release"}', "queued", "change");
  fx.store.updateRun(midReleaseWork.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "3333333444444455555556666666777777788888",
    summary: "Ready\nVerdict: implemented",
  });
  const interruptedRel = fx.store.createRelease(fx.store.getRun(midReleaseWork.id)!, "pi", "Ship");
  fx.store.updateRun(interruptedRel.id, { status: "running", startedAt: "2026-12-27T04:01:00.000Z" });

  const recentRecheckAt = "2026-12-27T04:02:00.000Z";
  const survivingPartialWork = fx.store.createRun(releaseJob.id, "manual", "pi", '{"title":"Surviving partial"}', "queued", "change");
  fx.store.updateRun(survivingPartialWork.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "4444444555555566666667777777888888899999",
    summary: "Shipped web\nVerdict: implemented",
  });
  const survivingPartialRel = fx.store.createRelease(fx.store.getRun(survivingPartialWork.id)!, "pi", "Ship");
  fx.store.updateRun(survivingPartialRel.id, {
    status: "succeeded",
    stillToShip: "CLI binary",
    recheckedAt: recentRecheckAt,
  });

  // 5. Running chat turn vs finished chat turn at shutdown.
  const chat = fx.store.createChat({ title: "Ops", jobId: null, runId: null, agent: "pi", sessionId: null });
  const finishedTurn = fx.store.createTurn(chat.id, "Status?");
  fx.store.updateTurn(finishedTurn.id, { status: "succeeded", reply: "All good", finishedAt: "2026-12-27T03:59:00.000Z" });
  const runningTurn = fx.store.createTurn(chat.id, "Mid-stream reply");
  fx.store.updateTurn(runningTurn.id, { status: "running", startedAt: "2026-12-27T04:02:30.000Z" });

  // Simulate terminal window closing AND full server stop + restart on the same SQLite database.
  tmux.windows = [];
  await runner.shutdown();
  const reopened = fx.reopenStore();
  const interruptedRuns = reopened.failInterruptedRuns();
  const interruptedTurns = reopened.failInterruptedTurns();
  runner = new Runner({ store: reopened, stateDir: fx.stateDir, killGraceMs: 200, retryDelayMs: 50 });
  handoffs = makeHandoffs(reopened, runner);
  t.after(() => runner.shutdown());

  // Only `running` runs/turns were marked failed; `awaiting_approval` runs were never touched or started.
  assert.deepEqual(interruptedRuns.map((r) => r.id).sort((a, b) => a - b), [runningProposal.id, interruptedRel.id]);
  assert.deepEqual(interruptedTurns.map((turn) => turn.id), [runningTurn.id]);
  assert.equal(reopened.chatTurns(chat.id).find((turn) => turn.id === finishedTurn.id)?.status, "succeeded");
  assert.equal(reopened.getRun(waitingApproval.id)?.status, "awaiting_approval");
  assert.equal(reopened.getRun(proposingApproval.id)?.status, "awaiting_approval");
  assert.equal(reopened.getRun(handedOffApproval.id)?.status, "awaiting_approval");

  // Interrupted release is NEVER auto-retried, waits as `failed`, and is NOT a pending release.
  assert.equal(runner.retry(reopened.getRun(interruptedRel.id)!), null);
  assert.equal(reopened.getRun(interruptedRel.id)?.error, INTERRUPTED);
  assert.deepEqual(reopened.pendingReleases().map((r) => r.id), [survivingPartialRel.id]);

  // `reverifyDue` respects the persisted `recheckedAt` cooldown across restart (5 minutes < 15 minutes).
  await runner.reverifyDue(Date.parse(recentRecheckAt) + 5 * 60_000);
  assert.equal(reopened.getRun(survivingPartialRel.id)?.recheckedAt, recentRecheckAt);

  // `runner.pump()` leaves approvals waiting, and waiting approvals still hold back the job's schedule.
  runner.pump();
  assert.equal(reopened.getRun(waitingApproval.id)?.status, "awaiting_approval");
  const heldSchedule = runner.fireSchedule(reopened.getJob(approvalJob.id)!, false);
  assert.ok("skipped" in heldSchedule);

  // Both Inbox (`listItems`) and Manager (`managerInbox`) agree on post-restart item states and Pi hold.
  const postRestartItems = await listItems(reopened, noMerged, undefined, undefined, undefined, (ids) => handoffs.summarizeByItem(ids));
  const byItem = new Map(postRestartItems.map((item) => [item.id, item]));
  assert.equal(byItem.get(waitingApproval.itemId)?.state, "approval");
  assert.equal(byItem.get(proposingApproval.itemId)?.state, "approval", "failed proposal returns item from running to approval");
  assert.equal(byItem.get(handedOffApproval.itemId)?.state, "approval");
  assert.equal(byItem.get(handedOffApproval.itemId)?.latestHandoff?.alive, false, "closed tmux window reports alive=false");
  assert.equal(byItem.get(handedOffApproval.itemId)?.latestHandoff?.returnedAt, null, "closing window or restarting never returns ownership");
  assert.equal(byItem.get(midReleaseWork.itemId)?.state, "failed");
  assert.equal(isPendingRelease(byItem.get(midReleaseWork.itemId)!), false);
  assert.equal(byItem.get(survivingPartialWork.itemId)?.state, "partial");
  assert.equal(isPendingRelease(byItem.get(survivingPartialWork.itemId)!), true);

  const postRestartMgr = managerInbox(reopened, null);
  assert.match(postRestartMgr.brief, /4 waiting \(1 failed, 3 approval; 1 with Pi\), 1 pending release\b/);

  // Existing scheduled command jobs still run unchanged without waking Manager.
  const firedCmd = runner.fireSchedule(reopened.getJob(commandJob.id)!, false);
  assert.ok("run" in firedCmd);
  const doneCmd = await waitForFinish(runner, firedCmd.run.id);
  assert.equal(doneCmd.status, "succeeded");
  assert.equal(doneCmd.branch, null);
  assert.equal(doneCmd.worktree, null);
  assert.equal(readFileSync(commandOut, "utf8"), "ok:schedule");
  const cmdView = itemView(reopened.itemRuns(doneCmd.itemId).map((r) => listRunView(r, false)), reopened.getJob(commandJob.id));
  assert.equal(cmdView.state, "closed");
  assert.equal(isWaitingState(cmdView.state), false);
  assert.equal(isPendingRelease(cmdView), false);
  assert.equal(managerInbox(reopened, postRestartMgr.snapshot).changed, false);

  // While handed off to Pi across restart, competing managed mutations are still refused.
  assert.throws(() => runner.approve(handedOffApproval.id, "owner"), ItemHandedOffError);
  assert.throws(() => runner.propose(handedOffApproval.id), ItemHandedOffError);
  assert.throws(() => runner.cancel(handedOffApproval.id), ItemHandedOffError);
  assert.throws(() => reopened.createFollowUp(handedOffApproval, "pi", "do it"), ItemHandedOffError);

  // Explicit return releases the hold without approving or starting the run; explicit approval then runs it.
  reopened.returnHandoffs([launchedHandoff.id]);
  assert.equal(reopened.itemHeldByPi(handedOffApproval.itemId), false);
  assert.equal(reopened.getRun(handedOffApproval.id)?.status, "awaiting_approval");

  const approved = runner.approve(handedOffApproval.id, "owner");
  assert.ok(approved);
  const finishedApproved = await waitForFinish(runner, approved.id);
  assert.equal(finishedApproved.status, "succeeded");
});
