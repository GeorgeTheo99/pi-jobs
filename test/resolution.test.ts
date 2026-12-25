import assert from "node:assert/strict";
import { test } from "node:test";
import { causeKey, resolutionOf, resolve } from "../src/resolution.ts";
import { classifyFailureKind } from "../src/result.ts";
import { INTERRUPTED, Store, type JobInput, type RunPatch } from "../src/store.ts";

const input = (overrides: Partial<JobInput> = {}): JobInput => ({
  name: "Mac release", kind: "command", command: "true", repoPath: "/r", baseRef: "", prompt: "", agent: null, schedule: null, timeoutMinutes: 15,
  checkCommand: null, pushBranch: false, catchUp: true, retries: 1, watchCommand: null, approveRuns: false, proposeBeforeApproval: false,
  releaseInstructions: null, verifyCommand: null, autoRelease: false, enabled: true, ...overrides,
});

test("a failed run says what pi-jobs did about it by itself and what is left to do", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const job = store.createJob(input(), null);
  const agentJob = store.createJob(input({ name: "Triage", kind: "agent", command: null, baseRef: "main", prompt: "Fix it", retries: 0, verifyCommand: "scripts/release-status" }), null);
  const fail = (jobId: number, mode: "command" | "change" | "release", patch: RunPatch) =>
    store.updateRun(store.createRun(jobId, "manual", mode === "command" ? "command" : "pi", null, "queued", mode === "command" ? "command" : "change").id, { status: "failed", mode, finishedAt: "2026-12-12T04:00:00.000Z", ...patch });

  // Passing trouble: retried, and the page says which run is the retry.
  const flaky = fail(job.id, "command", { failureKind: "transient", error: "The command exited with code 1: curl: (6) Could not resolve host" });
  assert.equal(resolve(store, flaky)!.automatic, "Not retried.", "nothing queued a retry for it");
  const retry = store.createRetry(flaky, new Date());
  const retrying = resolve(store, flaky)!;
  assert.equal(retrying.title, "The command failed");
  assert.equal(retrying.automatic, `pi-jobs retries it by itself: run #${retry.id} (attempt 2 of 2) is waiting to start.`);
  assert.equal(retrying.retryRunId, retry.id);
  assert.equal(retrying.recheck, false);
  const last = store.updateRun(retry.id, { status: "failed", failureKind: "transient", error: flaky.error, finishedAt: "2026-12-12T04:05:00.000Z" });
  assert.match(resolve(store, flaky)!.automatic, /retried it as run #\d+ \(attempt 2 of 2\), which failed too/);
  assert.equal(resolve(store, flaky)!.retryRunId, null);
  assert.equal(resolve(store, last)!.automatic, "Not retried again: this was the last of the job's 2 attempts.");

  // Failures no retry fixes say why none was made.
  const signedOut = resolve(store, fail(agentJob.id, "change", { failureKind: "auth", error: "Not logged in · Please run /login" }))!;
  assert.equal(signedOut.title, "The agent (pi) isn't signed in");
  assert.match(signedOut.automatic, /^Not retried: it would fail the same way until the agent is signed in/);
  const tool = resolve(store, fail(job.id, "command", { failureKind: "auth", error: "The command exited with code 1: gh: authentication failed" }))!;
  assert.equal(tool.title, "Something the command uses isn't signed in");
  assert.match(tool.automatic, /^Not retried: it would fail the same way until that is signed in/);
  const check = resolve(store, fail(agentJob.id, "change", { failureKind: "check", checkStatus: "failed", branch: "pi-jobs/triage/run-9", error: "The check command failed: 18 fail" }))!;
  assert.match(check.automatic, /starting over would discard the work the agent committed/);
  assert.match(check.next, /committed on pi-jobs\/triage\/run-9\. Send a message on the item/);
  const noRetries = resolve(store, fail(agentJob.id, "change", { failureKind: "transient", error: "The agent exited with code 1" }))!;
  assert.equal(noRetries.automatic, "Not retried: the job's Retries is 0.");
  const stopped = resolve(store, fail(job.id, "command", { failureKind: "transient", error: INTERRUPTED }))!;
  assert.equal(stopped.title, "pi-jobs stopped while it was running");
  const slow = resolve(store, store.updateRun(fail(job.id, "command", { failureKind: "timeout", error: "Timed out after 15 min" }).id, { status: "timed_out" }))!;
  assert.equal(slow.title, "It ran out of time (15 min)");

  // Runs from before failure kinds were recorded are classified the same way.
  assert.equal(resolve(store, fail(agentJob.id, "change", { checkStatus: "failed", error: "The check command failed" }))!.kind, "check");
  assert.equal(resolve(store, fail(agentJob.id, "release", { error: "The agent reported that it did not release" }))!.kind, "release");

  // Nothing to resolve unless it failed.
  assert.equal(resolve(store, store.updateRun(flaky.id, { status: "succeeded" })), null);
});

test("failures with the same cause in one repository find each other, whatever differs from run to run", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const mac = store.createJob(input(), null);
  const triage = store.createJob(input({ name: "Triage", kind: "agent", command: null, baseRef: "main", prompt: "Fix it", verifyCommand: "scripts/release-status" }), null);
  const elsewhere = store.createJob(input({ name: "Other repo", repoPath: "/other" }), null);
  const fail = (jobId: number, mode: "command" | "release", error: string, patch: RunPatch = {}) =>
    store.updateRun(store.createRun(jobId, "manual", mode === "command" ? "command" : "pi", null, "queued", mode === "command" ? "command" : "change").id, { status: "failed", mode, finishedAt: "2026-12-12T04:00:00.000Z", error, ...patch });

  const site = (commit: string, version: string) => `The command exited with code 1: ERROR: the site didn't deploy ${commit} in 15 minutes (check Vercel); the feed already offers ${version}`;
  const first = fail(mac.id, "command", site("5f447a944d253de0afe5d15bdb283ea103af59c8", "0.5.10"));
  const second = fail(mac.id, "command", site("cd0f89d5f3b99d9b2135ec0c68b5b56c6a7c854f", "0.5.16"));
  fail(mac.id, "command", "The command exited with code 1: ERROR: model-gateway component verification failed");
  fail(elsewhere.id, "command", site("aaaaaaaa", "1.0"));
  const closed = fail(mac.id, "command", site("bbbbbbbb", "0.5.9"));
  store.updateRun(closed.id, { closedAt: "2026-12-12T05:00:00.000Z" });
  assert.equal(causeKey(first), causeKey(second));
  assert.deepEqual(resolve(store, second)!.sameCause, [{ runId: first.id, itemId: first.itemId, jobId: mac.id, jobName: "Mac release" }], "not another cause, another repository, or a closed item");
  assert.equal(causeKey(fail(mac.id, "command", "The command exited with code 1")), null, "an exit code alone names no cause");
  // Once a later run of the job succeeds, its old failures no longer wait: they aren't offered as open.
  const third = fail(mac.id, "command", site("cccccccc", "0.5.17"));
  assert.deepEqual(resolve(store, third)!.sameCause.map((other) => other.runId), [second.id, first.id]);
  store.updateRun(store.createRun(mac.id, "manual", "command", null, "queued", "command").id, { status: "succeeded", finishedAt: "2026-12-12T07:00:00.000Z" });
  const fourth = fail(mac.id, "command", site("dddddddd", "0.5.18"));
  assert.deepEqual(resolve(store, fourth)!.sameCause, [], "the earlier ones were followed by a success");
  assert.equal(causeKey(fail(mac.id, "command", INTERRUPTED)), null);

  // A release's error is the agent's own wording, except for the verify command's last line.
  const verify = "the verify command failed with code 1: release-status: ios/ changed since the last TestFlight upload (91ebe7d)";
  const one = fail(triage.id, "release", `The agent reported that it did not release: Commit 9183f30d is deployed, but release-status exited 1. Its result is on main; ${verify}`);
  const two = fail(triage.id, "release", `The agent reported that it did not release: Promoted a8c3ca79 to production. Its result is on main; ${verify}`);
  assert.equal(causeKey(fail(triage.id, "release", "The agent reported that it did not release: the staging deploy failed")), null);
  assert.deepEqual(resolve(store, two)!.sameCause.map((other) => other.runId), [one.id]);
  assert.equal(resolve(store, two)!.title, "The release went out, but isn't confirmed");

  // Only the item's newest work is compared, and offered a re-check.
  const followUp = store.createFollowUp(two, "pi", "Try again");
  store.updateRun(followUp.id, { status: "failed", error: "The agent exited with code 1", finishedAt: "2026-12-12T06:00:00.000Z" });
  const replaced = resolve(store, two)!;
  assert.deepEqual(replaced.sameCause, []);
  assert.equal(replaced.recheck, false);
  assert.match(replaced.next, /^A later run of the item took over from this release/);
  assert.deepEqual(resolve(store, one)!.sameCause, [], "run two is no longer its item's newest work");
  assert.equal(resolutionOf(one, triage)!.recheck, false, "nothing to check without the commit it released from");
  assert.equal(resolutionOf({ ...one, baseCommit: "9183f30d" }, triage)!.recheck, true);
  assert.equal(causeKey(fail(mac.id, "command", "Timed out after 15 min")), null, "a timeout says when, not why");
});

test("an expired credential isn't retried, and an unrecognized error isn't called passing trouble", () => {
  const kind = (error: string, output?: string) => classifyFailureKind({ error: `The command exited with code 1: ${error}`, output, exitCode: 1 });
  assert.equal(kind("FAIL: Vendor sync — Request failed [1012]: token has expired"), "auth");
  assert.equal(kind("connection reset by peer"), "transient");
  assert.equal(kind("2 records need review"), "unknown");
  assert.equal(kind("tests failed", "The report discusses why a token has expired"), "unknown", "only the error itself counts");
});

test("a missing program or file is a setup problem, not passing trouble", () => {
  const missing = "The command exited with code 1: scripts/publish.sh: line 115: /tmp/publish.Kq9oER/tools/scripts/publish.sh: No such file or directory";
  assert.equal(classifyFailureKind({ error: missing, exitCode: 1 }), "config");
  assert.equal(classifyFailureKind({ error: "The command exited with code 1: sh: gh: command not found", exitCode: 1 }), "config");
  assert.equal(classifyFailureKind({ error: "The command exited with code 1: curl: (7) Failed to connect", exitCode: 1, output: "ls: x: No such file or directory\ncurl: (7) Failed to connect" }), "transient");
});
