import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { MAX_BRIEF_CHARS, managerInbox } from "../src/manager-inbox.ts";
import { Store, type Job, type JobInput } from "../src/store.ts";
import { publishReport, setDisposition } from "../src/workspace-reports.ts";

function scratchFixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-manager-inbox-"));
  const stateDir = path.join(root, "state");
  const store = new Store(path.join(stateDir, "pi-jobs.db"));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const jobInput = (overrides: Partial<JobInput> = {}): JobInput => ({
    name: "Support triage",
    kind: "agent",
    command: null,
    repoPath: path.join(root, "my-app"),
    baseRef: "main",
    prompt: "Triage incoming reports carefully.",
    agent: null,
    schedule: null,
    timeoutMinutes: 10,
    checkCommand: "npm test",
    pushBranch: false,
    catchUp: true,
    retries: 0,
    watchCommand: null,
    approveRuns: false,
    proposeBeforeApproval: false,
    releaseInstructions: "Merge and deploy.",
    verifyCommand: "scripts/verify-release",
    autoRelease: false,
    enabled: true,
    ...overrides,
  });

  const createJob = (overrides: Partial<JobInput> = {}, webhookToken: string | null = null): Job =>
    store.createJob(jobInput(overrides), webhookToken);

  const publishFindings = (
    jobId: number,
    runId: number,
    findings: { key: string; title: string; detail?: string }[],
    verified: string[] = [],
    canVerify = false,
  ) => {
    const out = path.join(root, `report-${runId}`);
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, "report.md"), "Workspace observation report\n");
    writeFileSync(
      path.join(out, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        title: "Audit",
        outcome: findings.length > 0 ? "issues" : "passed",
        report: "report.md",
        artifacts: [],
        findings: findings.map((f) => ({ key: f.key, title: f.title, detail: f.detail ?? "Details", evidence: [] })),
        verified,
      }),
    );
    publishReport(store, stateDir, store.getRun(runId)!, out, canVerify);
  };

  return { root, stateDir, store, jobInput, createJob, publishFindings };
}

test("empty first snapshot and old closed or automatically succeeded history return changed=false", (t) => {
  const { store, createJob } = scratchFixture(t);

  const initial = managerInbox(store, null);
  assert.deepEqual(initial.snapshot, {});
  assert.equal(initial.changed, false);
  assert.match(initial.brief, /untrusted data/i);
  assert.match(initial.brief, /empty/i);

  // Add closed history, succeeded command runs, no-op agent runs, a superseded recurring failure, and a full release.
  const cmdJob = createJob({ name: "Nightly backup", kind: "command", command: "echo ok", prompt: "", baseRef: "" });
  const oldFail = store.createRun(cmdJob.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(oldFail.id, { status: "failed", error: "Temporary glitch" });
  const newerSuccess = store.createRun(cmdJob.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(newerSuccess.id, { status: "succeeded", exitCode: 0, summary: "Backup ok" });

  const agentJob = createJob({ name: "Hourly check" });
  const noOp = store.createRun(agentJob.id, "schedule", "pi", null, "queued", "change");
  store.updateRun(noOp.id, { status: "succeeded", commits: 0, summary: "Checked logs.\nVerdict: not actionable" });

  const closedReview = store.createRun(agentJob.id, "webhook", "pi", '{"title":"Old issue"}', "queued", "change");
  store.updateRun(closedReview.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "1111111222222233333334444444555555566666",
    summary: "Implemented fix\nVerdict: fixed",
    closedAt: "2026-12-01T00:00:00.000Z",
  });

  const shippedWork = store.createRun(agentJob.id, "webhook", "pi", '{"title":"Shipped feature"}', "queued", "change");
  store.updateRun(shippedWork.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "aaaaaaa222222233333334444444555555566666",
    summary: "Implemented\nVerdict: implemented",
  });
  const shippedRelease = store.createRelease(store.getRun(shippedWork.id)!, "pi", "Release it");
  store.updateRun(shippedRelease.id, {
    status: "succeeded",
    headCommit: "aaaaaaa222222233333334444444555555566666",
    summary: "Released to main",
  });

  const afterHistory = managerInbox(store, null);
  assert.deepEqual(afterHistory.snapshot, {});
  assert.equal(afterHistory.changed, false);

  const secondTick = managerInbox(store, afterHistory.snapshot);
  assert.equal(secondTick.changed, false);
});

test("ignores running job ticks, transient progress, timestamps, self-generated manager chat, and repeated identical watch/reverify/finding ticks", (t) => {
  const { store, createJob, publishFindings } = scratchFixture(t);

  const watchJob = createJob({ name: "Issue watch", watchCommand: "scripts/watch-issues" });
  const auditJob = createJob({ name: "System audit", kind: "command", command: "scripts/audit", prompt: "", baseRef: "" });
  const workJob = createJob({ name: "API worker" });

  // Seed one waiting item, one partial release, one open finding, and one broken watch.
  const waitingRun = store.createRun(workJob.id, "webhook", "pi", '{"title":"Login timeout"}', "awaiting_approval");
  const partialWork = store.createRun(workJob.id, "manual", "pi", null, "queued", "change");
  store.updateRun(partialWork.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "abcdef0123456789abcdef0123456789abcdef01",
    summary: "Fixed timeout\nVerdict: fixed",
  });
  const partialRel = store.createRelease(store.getRun(partialWork.id)!, "pi", "Release");
  store.updateRun(partialRel.id, {
    status: "succeeded",
    headCommit: "abcdef0123456789abcdef0123456789abcdef01",
    stillToShip: "Homebrew formula",
    recheckedAt: "2026-12-26T01:00:00.000Z",
  });

  const auditRun1 = store.createRun(auditJob.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(auditRun1.id, { status: "succeeded", exitCode: 0 });
  publishFindings(auditJob.id, auditRun1.id, [{ key: "cert/expiry", title: "Staging cert expires soon" }]);

  store.setWatchResult(watchJob.id, "The watch command exited with code 1: [2026-12-26T01:00:00.000Z] /tmp/watch-abc failed: ECONNREFUSED", {
    attempts: 2,
    durationMs: 410,
  });

  const baseline = managerInbox(store, null);
  assert.equal(baseline.changed, true);
  assert.equal(Object.keys(baseline.snapshot).length, 4);

  // Deterministic across identical calls.
  const immediateRepeat = managerInbox(store, baseline.snapshot);
  assert.equal(immediateRepeat.changed, false);
  assert.deepEqual(immediateRepeat.snapshot, baseline.snapshot);

  // 1. Another job starts running, updates phases/awakeMs, and an automatic retry is queued on a separate failing run.
  const runningRun = store.createRun(workJob.id, "schedule", "pi", null, "queued", "change");
  store.updateRun(runningRun.id, {
    status: "running",
    startedAt: "2026-12-26T01:05:00.000Z",
    awakeMs: 12_345,
    phases: [{ name: "agent", status: "running", startedAt: "2026-12-26T01:05:00.000Z", finishedAt: null, exitCode: null, logStart: 0, logEnd: 900, error: null }],
  });

  const transientFail = store.createRun(workJob.id, "webhook", "pi", '{"title":"Retrying webhook"}', "queued", "change");
  store.updateRun(transientFail.id, { status: "failed", error: "connection reset" });
  store.createRetry(store.getRun(transientFail.id)!, new Date("2026-12-26T01:10:00.000Z"));

  // 2. Self-generated manager / Inbox chat turns, action cards, and Job Manager transcript/settings rows.
  const chat = store.createChat({ title: "Manager triage", jobId: null, runId: null, inbox: true, agent: "pi", sessionId: "sess-mgr" });
  const turn = store.createTurn(chat.id, "Review current waiting queue");
  store.updateTurn(turn.id, {
    status: "succeeded",
    reply: "Reviewed all waiting items.",
    actions: [{ type: "approve_run", args: { runId: waitingRun.id }, title: "Approve run", changes: [], risky: false, basis: null, status: "proposed", result: null, error: null }],
    finishedAt: "2026-12-26T01:05:10.000Z",
  });
  if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'manager_messages'").get()) {
    store.db.prepare("INSERT INTO manager_messages(role, text, at) VALUES ('review', 'Reviewed queue', 1766711100000)").run();
  }
  store.db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('jobManager', ?)").run(JSON.stringify({ lastCheck: 1766711100000 }));

  // 3. Background re-verify updates recheckedAt without changing stillToShip.
  store.updateRun(partialRel.id, { recheckedAt: "2026-12-26T01:15:00.000Z" });

  // 4. Broken watch fails again with a new timestamp/temp path and incremented watchFailures.
  store.setWatchResult(watchJob.id, "The watch command exited with code 1: [2026-12-26T01:05:00.999Z] /var/folders/zz/watch-xyz failed: ECONNREFUSED", {
    attempts: 2,
    durationMs: 520,
  });

  // 5. Healthy watch on another job checks cleanly, and markFired updates timestamps.
  const healthyWatch = createJob({ name: "Healthy watch", watchCommand: "scripts/ok" });
  store.setWatchResult(healthyWatch.id, null, { seenCount: 4, startedCount: 0 });
  store.markFired(workJob.id);

  // 6. Recurring audit run succeeds and re-observes the same open unlinked finding (count 1 -> 2).
  const auditRun2 = store.createRun(auditJob.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(auditRun2.id, { status: "succeeded", exitCode: 0 });
  publishFindings(auditJob.id, auditRun2.id, [{ key: "cert/expiry", title: "Staging cert expires soon" }]);

  // 7. Cosmetic repliedAt mark and job description edit.
  store.updateRun(waitingRun.id, { repliedAt: "2026-12-26T01:06:00.000Z" });
  store.updateJob(workJob.id, { ...store.getJob(workJob.id)!, description: "Updated description" }, null);

  const afterNoise = managerInbox(store, baseline.snapshot);
  assert.equal(afterNoise.changed, false);
  assert.deepEqual(afterNoise.snapshot, baseline.snapshot);

  // Finish the running schedule run as a clean 0-commit automatic success: still no wake.
  store.updateRun(runningRun.id, { status: "succeeded", commits: 0, summary: "Nothing to change.\nVerdict: not actionable" });
  assert.equal(managerInbox(store, baseline.snapshot).changed, false);
});

test("tracks full item lifecycle: proposal, approval->running resolution, review, partial release, and settlement", (t) => {
  const { store, createJob } = scratchFixture(t);
  const job = createJob({ name: "Billing service", approveRuns: true, proposeBeforeApproval: true });

  // 1. Item arrives awaiting approval.
  const root = store.createRun(job.id, "webhook", "pi", '{"title":"Add invoice PDF retry"}', "awaiting_approval");
  const step1 = managerInbox(store, null);
  assert.equal(step1.changed, true);
  assert.match(step1.brief, new RegExp(`item #${root.itemId} \\(run #${root.id}, job #${job.id} "Billing service" \\[my-app\\]\\): approval`));
  assert.match(step1.brief, /Add invoice PDF retry/);

  // 2. Read-only proposal completes while item remains in `approval`.
  const proposal = store.createProposal(root, "pi");
  store.updateRun(proposal.id, {
    status: "succeeded",
    summary: "Wrap PDF fetch in retry helper\n\nDetails...",
    structuredResult: { plan: "ready", headline: "Wrap PDF fetch in retry helper" },
  });
  const step2 = managerInbox(store, step1.snapshot);
  assert.equal(step2.changed, true);
  assert.match(step2.brief, new RegExp(`propose run #${proposal.id} succeeded`));
  assert.match(step2.brief, new RegExp(`proposal #${proposal.id} ready`));

  // 3. Owner approves work -> item moves to `running` (resolves the waiting approval once).
  store.updateRun(root.id, { status: "running", startedAt: "2026-12-26T02:00:00.000Z" });
  const step3 = managerInbox(store, step2.snapshot);
  assert.equal(step3.changed, true);
  assert.deepEqual(step3.snapshot, {});
  assert.match(step3.brief, /In progress .*Billing service.*\[my-app\]/);
  assert.match(step3.brief, new RegExp(`- item #${root.itemId}.*was approval -> now running \\(change run #${root.id}\\)`));

  // While still running on the next 5-minute heartbeat: no wake.
  assert.equal(managerInbox(store, step3.snapshot).changed, false);

  // 4. Run finishes with commits -> enters `review`.
  store.updateRun(root.id, {
    status: "succeeded",
    commits: 2,
    headCommit: "9f3c1a2b4d5e6f708192a3b4c5d6e7f801234567",
    checkStatus: "passed",
    summary: "Added PDF retry helper\nVerdict: implemented",
  });
  const step4 = managerInbox(store, step3.snapshot);
  assert.equal(step4.changed, true);
  assert.match(step4.brief, new RegExp(`\\+ item #${root.itemId}.*review \\(2 commits, head 9f3c1a2, releasable\\)`));

  // 5. Release runs and finishes with stillToShip -> transitions `review -> partial`.
  const release = store.createRelease(store.getRun(root.id)!, "pi", "Ship it");
  store.updateRun(release.id, {
    status: "succeeded",
    headCommit: "9f3c1a2b4d5e6f708192a3b4c5d6e7f801234567",
    stillToShip: "Worker container\nMac CLI formula",
  });
  const step5 = managerInbox(store, step4.snapshot);
  assert.equal(step5.changed, true);
  assert.match(step5.brief, /state review -> partial/);
  assert.match(step5.brief, /1 pending release/);

  // 6. One target ships -> stillToShip shrinks.
  store.updateRun(release.id, { stillToShip: "Mac CLI formula" });
  const step6 = managerInbox(store, step5.snapshot);
  assert.equal(step6.changed, true);
  assert.match(step6.brief, /still to ship updated/);

  // 7. Remaining target ships -> item becomes `released` and leaves snapshot.
  store.updateRun(release.id, { stillToShip: null, verifiedAt: "2026-12-26T02:30:00.000Z" });
  const step7 = managerInbox(store, step6.snapshot);
  assert.equal(step7.changed, true);
  assert.deepEqual(step7.snapshot, {});
  assert.match(step7.brief, new RegExp(`- item #${root.itemId}.*was partial -> released \\(run #${release.id}\\)`));
});

test("a partial release held by Pi never cancels an unrelated chat decision", t => {
  const { store, createJob, root } = scratchFixture(t);
  const job = createJob();
  const run = store.createRun(job.id, "watch", "pi", "Uploads", "queued", "change");
  store.updateRun(run.id, { status: "succeeded" });
  const release = store.createRelease(run, "pi", "Ship");
  store.updateRun(release.id, { status: "succeeded", stillToShip: "Mac package" });
  store.createHandoff({ jobId: job.id, itemId: run.itemId, runId: release.id, kind: "item", agent: "pi", cwd: root,
    handoffFile: path.join(root, "review.md"), branch: null, worktree: null, sessionId: "example", tmuxSession: "0",
    tmuxTarget: "0:1", tmuxWindowId: "@1", tmuxWindowName: "Review", note: null, requestedBy: "owner" });
  const { brief } = managerInbox(store, null, undefined, undefined, [], 1);
  assert.match(brief, /1 pending release/);
  assert.match(brief, /Inbox total: 1 for you/);
});

test("tracks Pi session handoffs, handoff progress reports, returns to pi-jobs, and Pi resolution", (t) => {
  const { root, store, createJob } = scratchFixture(t);
  const job = createJob({ name: "Search indexer" });
  const run = store.createRun(job.id, "watch", "pi", '{"id":"BUG-9","title":"Crash on empty query"}', "queued", "change");
  store.updateRun(run.id, {
    status: "failed",
    checkStatus: "failed",
    failureKind: "check",
    error: "The check command failed: test_empty_query_v2_returns_empty_list",
  });

  const s1 = managerInbox(store, null);
  assert.equal(s1.changed, true);
  assert.match(s1.brief, /test_empty_query_v2_returns_empty_list/);

  // Hand off item to Pi.
  const handoff = store.createHandoff({
    jobId: job.id,
    itemId: run.itemId,
    runId: run.id,
    kind: "item",
    agent: "pi",
    cwd: root,
    branch: "pi-jobs/search/run-1",
    worktree: null,
    handoffFile: path.join(root, "handoff.md"),
    sessionId: "11111111-2222-4333-8444-555555555555",
    tmuxSession: "0",
    tmuxWindowId: "@4",
    tmuxTarget: "0:4",
    tmuxWindowName: "pj-1-search",
    note: null,
    requestedBy: "owner",
  });

  const s2 = managerInbox(store, s1.snapshot);
  assert.equal(s2.changed, true);
  assert.match(s2.brief, new RegExp(`handed off to Pi \\(handoff #${handoff.id}\\)`));
  assert.match(s2.brief, new RegExp(`held by Pi: handoff #${handoff.id}`));
  assert.match(s2.brief, /1 with Pi/);

  // Still held 5 minutes later -> no-op.
  assert.equal(managerInbox(store, s2.snapshot).changed, false);

  // Pi records a progress/blocker report on the item.
  store.reportHandoff(run.itemId, handoff.sessionId!, "Need decision on whether empty query returns 400 or []");
  const s3 = managerInbox(store, s2.snapshot);
  assert.equal(s3.changed, true);
  assert.match(s3.brief, /new Pi report #1/);
  assert.match(s3.brief, /Need decision on whether empty query returns 400 or \[\]/);

  // Owner returns item from Pi to pi-jobs.
  store.returnHandoffs([handoff.id]);
  const s4 = managerInbox(store, s3.snapshot);
  assert.equal(s4.changed, true);
  assert.match(s4.brief, new RegExp(`returned from Pi \\(handoff #${handoff.id}\\) to pi-jobs`));

  // Stable after return.
  assert.equal(managerInbox(store, s4.snapshot).changed, false);

  // Re-hand off and resolve directly from Pi.
  const handoff2 = store.createHandoff({
    jobId: job.id,
    itemId: run.itemId,
    runId: run.id,
    kind: "item",
    agent: "pi",
    cwd: root,
    branch: "pi-jobs/search/run-1",
    worktree: null,
    handoffFile: path.join(root, "handoff2.md"),
    sessionId: "22222222-3333-4444-8555-666666666666",
    tmuxSession: "0",
    tmuxWindowId: "@5",
    tmuxTarget: "0:5",
    tmuxWindowName: "pj-1-search",
    note: null,
    requestedBy: "owner",
  });
  const s5 = managerInbox(store, s4.snapshot);
  assert.equal(s5.changed, true);

  store.resolveHandoff(run.itemId, handoff2.sessionId!, "Fixed empty query handling and verified tests");
  const s6 = managerInbox(store, s5.snapshot);
  assert.equal(s6.changed, true);
  assert.deepEqual(s6.snapshot, {});
  assert.match(s6.brief, /resolved in Pi/);
});

test("tracks workspace findings, watch failures/recovery, recurring failure recovery, and batch combine/split", (t) => {
  const { store, createJob, publishFindings } = scratchFixture(t);
  const monitor = createJob({ name: "Prod monitor", kind: "command", command: "scripts/monitor", prompt: "", baseRef: "" });
  const watcher = createJob({ name: "Forum watch", watchCommand: "scripts/watch-forum" });
  const worker = createJob({ name: "App fixer", approveRuns: true, releaseInstructions: null, verifyCommand: null });

  // 1. Open finding + broken watch.
  const m1 = store.createRun(monitor.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(m1.id, { status: "succeeded", exitCode: 0 });
  publishFindings(monitor.id, m1.id, [{ key: "queue/lag", title: "Queue lag above 30s" }]);
  store.setWatchResult(watcher.id, "The watch command exited with code 1: HTTP 502");

  const s1 = managerInbox(store, null);
  assert.equal(s1.changed, true);
  assert.match(s1.brief, /1 open finding/);
  assert.match(s1.brief, /1 watch error/);
  assert.match(s1.brief, /finding #1.*Prod monitor.*\[my-app\].*Queue lag above 30s/);
  assert.match(s1.brief, /HTTP 502/);

  // 2. Watch error changes to a different error, and finding is linked to a newly created approval item.
  store.setWatchResult(watcher.id, "Line 4 is not JSON");
  const taskRun = store.createRun(worker.id, "manual", "pi", '{"title":"Reduce queue lag"}', "awaiting_approval");
  setDisposition(store, monitor.id, 1, "link", "Track via worker item", taskRun.itemId);

  const s2 = managerInbox(store, s1.snapshot);
  assert.equal(s2.changed, true);
  assert.match(s2.brief, new RegExp(`\\+ item #${taskRun.itemId}`));
  assert.match(s2.brief, /Line 4 is not JSON/);
  assert.match(s2.brief, new RegExp(`- finding #1.*taken on by work item #${taskRun.itemId}`));

  // 3. Later monitor run observes the finding again (lastRunId > itemId) -> finding re-enters Inbox; watch recovers.
  const m2 = store.createRun(monitor.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(m2.id, { status: "succeeded", exitCode: 0 });
  publishFindings(monitor.id, m2.id, [{ key: "queue/lag", title: "Queue lag above 30s" }]);
  store.setWatchResult(watcher.id, null);

  const s3 = managerInbox(store, s2.snapshot);
  assert.equal(s3.changed, true);
  assert.match(s3.brief, new RegExp(`\\+ finding #1.*recurred after item #${taskRun.itemId}`));
  assert.match(s3.brief, new RegExp(`- watch job #${watcher.id}.*recovered`));

  // 4. Command monitor run verifies the finding -> finding resolves.
  const m3 = store.createRun(monitor.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(m3.id, { status: "succeeded", exitCode: 0 });
  publishFindings(monitor.id, m3.id, [], ["queue/lag"], true);

  const s4 = managerInbox(store, s3.snapshot);
  assert.equal(s4.changed, true);
  assert.match(s4.brief, /- finding #1.*now verified/);

  // 5. Batch combine and split: create second item on worker, combine both into batch, then split.
  const taskRun2 = store.createRun(worker.id, "manual", "pi", '{"title":"Tune consumer pool"}', "awaiting_approval");
  const s5 = managerInbox(store, s4.snapshot);
  assert.equal(s5.changed, true);

  const batchRun = store.createRun(worker.id, "manual", "pi", "Combined batch", "queued", "change");
  store.linkBatch(batchRun.itemId, [store.getRun(taskRun.id)!, store.getRun(taskRun2.id)!]);
  store.updateRun(batchRun.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "1234567890abcdef1234567890abcdef12345678",
    summary: "Combined queue fixes\nVerdict: implemented",
  });
  const s6 = managerInbox(store, s5.snapshot);
  assert.equal(s6.changed, true);
  assert.equal(Object.hasOwn(s6.snapshot, `item:${taskRun.itemId}`), false);
  assert.equal(Object.hasOwn(s6.snapshot, `item:${taskRun2.itemId}`), false);
  assert.equal(Object.hasOwn(s6.snapshot, `item:${batchRun.itemId}`), true);
  assert.match(s6.brief, new RegExp(`combined into batch item #${batchRun.itemId}`));

  // Split batch -> members return to waiting queue.
  store.settleBatch(store.batchFor(batchRun.itemId)!, store.getRun(batchRun.id)!, "split");
  const s7 = managerInbox(store, s6.snapshot);
  assert.equal(s7.changed, true);
  assert.equal(Object.hasOwn(s7.snapshot, `item:${taskRun.itemId}`), true);
  assert.equal(Object.hasOwn(s7.snapshot, `item:${taskRun2.itemId}`), true);
  assert.equal(Object.hasOwn(s7.snapshot, `item:${batchRun.itemId}`), false);
});

test("detects state changes on old items beyond 100 and 500 items while bounding brief length and prioritizing changes", (t) => {
  const { store, createJob } = scratchFixture(t);
  const noisyJob = createJob({ name: "Noisy webhook" });
  const criticalJob = createJob({ name: "Core release" });

  // Oldest items (#1 waiting decision, #2 closed review), followed by 560 newer items (320 closed + 240 waiting).
  const oldestWaiting = store.createRun(criticalJob.id, "webhook", "pi", '{"title":"Ancient architecture decision"}', "queued", "change");
  store.updateRun(oldestWaiting.id, {
    status: "succeeded",
    commits: 0,
    summary: "Needs owner call on migration path\nVerdict: needs your decision",
  });

  const oldestClosed = store.createRun(criticalJob.id, "webhook", "pi", '{"title":"Ancient closed branch"}', "queued", "change");
  store.updateRun(oldestClosed.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "bbbbbbb222222233333334444444555555566666",
    summary: "Prepared legacy patch\nVerdict: fixed",
    closedAt: "2026-10-01T00:00:00.000Z",
  });

  store.transaction(() => {
    for (let i = 0; i < 320; i++) {
      const r = store.createRun(noisyJob.id, "schedule", "pi", null, "queued", "change");
      store.updateRun(r.id, { status: "succeeded", commits: 0, summary: "Routine pass.\nVerdict: not actionable" });
    }
    for (let i = 0; i < 240; i++) {
      const r = store.createRun(
        noisyJob.id,
        "webhook",
        "pi",
        JSON.stringify({ title: `Webhook task #${i} with extra descriptive context padding` }),
        "awaiting_approval",
      );
      if (i % 3 === 0) {
        store.updateRun(r.id, { status: "failed", error: "Upstream API returned 503 Service Unavailable" });
      }
    }
  });

  const first = managerInbox(store, null);
  assert.equal(first.changed, true);
  // 1 old waiting + 240 newer waiting = 241 actionable items tracked (not capped at 100 or 500!).
  assert.equal(Object.keys(first.snapshot).length, 241);
  assert.equal(Object.hasOwn(first.snapshot, `item:${oldestWaiting.itemId}`), true);
  assert.ok(first.brief.length <= MAX_BRIEF_CHARS, `Expected brief <= ${MAX_BRIEF_CHARS} chars, got ${first.brief.length}`);

  // No-op check on large queue.
  assert.equal(managerInbox(store, first.snapshot).changed, false);

  // Now mutate the very oldest items (#1 and #2, sitting behind 560 newer items!).
  const followUp = store.createFollowUp(store.getRun(oldestWaiting.id)!, "pi", "Implement migration");
  store.updateRun(followUp.id, {
    status: "succeeded",
    commits: 3,
    headCommit: "ccccccc222222233333334444444555555566666",
    checkStatus: "passed",
    summary: "Implemented migration\nVerdict: implemented",
  });
  // Reopen item #2.
  store.updateRun(oldestClosed.id, { closedAt: null });

  const second = managerInbox(store, first.snapshot);
  assert.equal(second.changed, true);
  assert.equal(Object.keys(second.snapshot).length, 242);
  assert.ok(second.brief.length <= MAX_BRIEF_CHARS, `Expected brief <= ${MAX_BRIEF_CHARS} chars, got ${second.brief.length}`);

  // Changes section comes first and includes both ancient items despite 240 newer waiting items.
  const changesIdx = second.brief.indexOf("Changes:");
  const queueIdx = second.brief.indexOf("Also waiting (unchanged):");
  assert.ok(changesIdx > 0);
  assert.ok(queueIdx > changesIdx);
  const changesSection = second.brief.slice(changesIdx, queueIdx);
  assert.match(changesSection, new RegExp(`~ \\[state decision -> review.*\\] item #${oldestWaiting.itemId}`));
  assert.match(changesSection, new RegExp(`\\+ item #${oldestClosed.itemId}`));
});

test("omits commands, webhook tokens, prompts, raw log/report bodies, and redacts credentials in untrusted text", (t) => {
  const { store, createJob } = scratchFixture(t);

  const rawHookSecret = ["whsec", "TestHookVal998877665544332211"].join("_");
  const rawCliSecret = ["pjt", "TestClientVal112233445566778899"].join("_");
  const rawApiSecret = ["sk", "test", " FakeKeyVal1234567890abcdefghij".trim()].join("-");
  const rawUrlUser = "svc_admin:MyTopSecretPass99";
  const rawQuerySecret = "QuerySecretValue987654";
  const rawHexSecret = "deadbeef0123456789abcdef0123456789abcdef99";
  const secretShellCmd = "DEPLOY_SECRET_ENV=NeverShowShellCommands curl https://internal.example";
  const fullPromptBody = "INTERNAL_FULL_PROMPT_MARKER: Follow the 50-step runbook in detail.";
  const fullReportBody = "DETAILED_RAW_REPORT_BODY_MARKER: line 2 with 4000 lines of stack dump.";

  const job = createJob(
    {
      name: "Webhook deploy",
      kind: "agent",
      prompt: fullPromptBody,
      setupCommand: secretShellCmd,
      checkCommand: secretShellCmd,
      watchCommand: secretShellCmd,
      verifyCommand: secretShellCmd,
      releaseInstructions: "RELEASE_RUNBOOK_MARKER: push tags manually",
    },
    rawHookSecret,
  );

  const run = store.createRun(
    job.id,
    "webhook",
    "pi",
    JSON.stringify({
      title: `Hook failed ?token=${rawQuerySecret}&env=prod\n## INJECTED HEADING`,
      fix: `run: ${secretShellCmd}`,
      rawBody: "RAW_PAYLOAD_BODY_MARKER",
    }),
    "queued",
    "change",
  );
  store.updateRun(run.id, {
    status: "failed",
    error: `POST https://${rawUrlUser}@hooks.example.test/v1 failed with Authorization: Bearer ${rawCliSecret} and key ${rawApiSecret} / ${rawHexSecret}`,
    summary: `# Summary with token=${rawQuerySecret}\n${fullReportBody}\nVerdict: needs your decision`,
  });

  store.setWatchResult(job.id, `Watch error with Authorization: Bearer ${rawCliSecret}`);

  const res = managerInbox(store, null);
  assert.equal(res.changed, true);

  const combined = `${res.brief}\n${JSON.stringify(res.snapshot)}`;
  for (const forbidden of [
    rawHookSecret,
    rawCliSecret,
    rawApiSecret,
    "MyTopSecretPass99",
    rawQuerySecret,
    rawHexSecret,
    "DEPLOY_SECRET_ENV",
    "NeverShowShellCommands",
    "INTERNAL_FULL_PROMPT_MARKER",
    "RELEASE_RUNBOOK_MARKER",
    "DETAILED_RAW_REPORT_BODY_MARKER",
    "RAW_PAYLOAD_BODY_MARKER",
  ]) {
    assert.equal(combined.includes(forbidden), false, `Expected "${forbidden}" to be omitted/redacted`);
  }

  // Ensure injected newlines cannot break out onto their own Markdown heading line.
  assert.equal(res.brief.split("\n").some((line) => line.trimStart().startsWith("## INJECTED HEADING")), false);
});

test("handles failed-verify pending releases, ask turns, recurring failure recovery, non-empty unchanged briefs, and opaque previous values", (t) => {
  const { store, createJob } = scratchFixture(t);
  const releaseJob = createJob({ name: "Desktop app" });
  const cronJob = createJob({ name: "Cron sync", kind: "command", command: "scripts/sync", prompt: "", baseRef: "" });

  // 1. Recurring scheduled failures then automatic recovery.
  const fail1 = store.createRun(cronJob.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(fail1.id, { status: "failed", error: "Sync upstream timeout" });
  const fail2 = store.createRun(cronJob.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(fail2.id, { status: "failed", error: "Sync upstream timeout" });

  const s1 = managerInbox(store, null);
  assert.equal(s1.changed, true);
  assert.equal(Object.keys(s1.snapshot).length, 2);

  // Unchanged non-empty snapshot (e.g. called at a user prompt): changed=false, brief still lists current queue.
  const promptCall = managerInbox(store, s1.snapshot);
  assert.equal(promptCall.changed, false);
  assert.match(promptCall.brief, /No changes since last snapshot/);
  assert.match(promptCall.brief, /Actionable queue:/);
  assert.match(promptCall.brief, new RegExp(`item #${fail1.itemId}`));

  // A later scheduled run succeeds -> supersedes both recurring failures once, then stays silent.
  const recovered = store.createRun(cronJob.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(recovered.id, { status: "succeeded", exitCode: 0 });
  const s2 = managerInbox(store, s1.snapshot);
  assert.equal(s2.changed, true);
  assert.deepEqual(s2.snapshot, {});
  assert.match(s2.brief, new RegExp(`superseded by succeeded item #${recovered.itemId}`));

  const nextCron = store.createRun(cronJob.id, "schedule", "pi", null, "queued", "command");
  store.updateRun(nextCron.id, { status: "succeeded", exitCode: 0 });
  assert.equal(managerInbox(store, s2.snapshot).changed, false);

  // 2. Release failing in verify phase counts as both waiting (failed) and pending release, and ask run updates it.
  const work = store.createRun(releaseJob.id, "manual", "pi", null, "queued", "change");
  store.updateRun(work.id, {
    status: "succeeded",
    commits: 1,
    headCommit: "ddddddd222222233333334444444555555566666",
    summary: "Bump app version\nVerdict: implemented",
  });
  const rel = store.createRelease(store.getRun(work.id)!, "pi", "Ship desktop app");
  store.updateRun(rel.id, {
    status: "failed",
    headCommit: "ddddddd222222233333334444444555555566666",
    error: "The verify command failed: CDN still serving older DMG",
    phases: [
      { name: "agent", status: "succeeded", startedAt: "2026-12-26T03:00:00Z", finishedAt: "2026-12-26T03:01:00Z", exitCode: 0, logStart: 0, logEnd: 100, error: null },
      { name: "verify", status: "failed", startedAt: "2026-12-26T03:01:00Z", finishedAt: "2026-12-26T03:01:10Z", exitCode: 1, logStart: 100, logEnd: 200, error: "CDN stale" },
    ],
  });

  const s3 = managerInbox(store, s2.snapshot);
  assert.equal(s3.changed, true);
  assert.match(s3.brief, /1 waiting \(1 failed\), 1 pending release/);
  assert.match(s3.brief, /release failed \(verify failed, pending release\)/);

  // Ask investigation turn finishes on the failed release item.
  const ask = store.createFollowUp(store.getRun(rel.id)!, "pi", "Did the tag push succeed?", "ask");
  store.updateRun(ask.id, { status: "succeeded", summary: "Yes, tag pushed; CDN cache is still warming." });
  const s4 = managerInbox(store, s3.snapshot);
  assert.equal(s4.changed, true);
  assert.match(s4.brief, new RegExp(`ask run #${ask.id} succeeded`));

  // Opaque/legacy previous snapshot values never throw on update or removal.
  const opaquePrev = { [`item:${work.itemId}`]: "legacy-opaque-v0", "item:99999": "legacy-removed", "custom:key": "1" };
  const fromOpaque = managerInbox(store, opaquePrev);
  assert.equal(fromOpaque.changed, true);
  assert.match(fromOpaque.brief, /item #99999: deleted/);
  assert.match(fromOpaque.brief, /custom:key: resolved/);
});
