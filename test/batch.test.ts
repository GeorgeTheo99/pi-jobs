import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { transition } from "../src/monitor.ts";
import { Store } from "../src/store.ts";
import { setup } from "./helpers.ts";

test("monitor alerts once per outage and once on recovery", () => {
  assert.equal(transition(undefined, true), null);
  assert.ok(transition(undefined, false));
  assert.equal(transition("failed", false), null);
  assert.ok(transition("failed", true));
  assert.equal(transition("healthy", true), null);
});

test("batch membership survives reopen; only full release verification settles members", async (t) => {
  const { root, store, runner, jobInput, cleanup } = setup();
  t.after(cleanup);
  const job = store.createJob(jobInput({ releaseInstructions: "Release after review" }), null);
  const members = ["one", "two"].map((payload) => store.createRun(job.id, "webhook", "pi", payload, "awaiting_approval"));
  assert.throws(() => store.transaction(() => {
    const interrupted = store.createRun(job.id, "manual", "pi", null);
    store.linkBatch(interrupted.id, members);
    throw new Error("interrupted");
  }), /interrupted/);
  assert.equal(store.batchFor(members[0]!.id), null);
  assert.equal(store.queuedRuns().length, 0);
  const batch = store.createRun(job.id, "manual", "pi", null);
  store.linkBatch(batch.id, members);
  const work = store.updateRun(batch.id, { status: "succeeded", commits: 1 });
  await assert.rejects(runner.release(work, { auto: true }), /coverage/);
  await assert.rejects(runner.release(work), /exact commit/);
  const release = store.createRelease(work, "pi", "release");
  store.updateRun(release.id, { status: "failed" });
  assert.throws(() => runner.decideBatch(batch.id, "split", release.id), /Reconcile/);
  const reopened = new Store(join(root, "state", "pi-jobs.db"));
  try {
    reopened.updateRun(release.id, { status: "succeeded", stillToShip: "Mobile" });
    assert.equal(reopened.batchFor(batch.id)?.outcome, "active");
    assert.equal(reopened.getRun(members[0]!.id)?.status, "awaiting_approval");
    reopened.updateRun(release.id, { stillToShip: null });
    for (const member of members) {
      assert.equal(reopened.batchFor(member.id)?.resolvedBy, release.id);
      assert.equal(reopened.batchFor(member.id)?.outcome, "released");
      assert.ok(reopened.getRun(member.id)?.closedAt);
    }
  } finally { reopened.close(); }
});

test("a failed check can be split without modifying either original or deleting the combined commits", async (t) => {
  const { store, runner, jobInput, cleanup } = setup();
  t.after(cleanup);
  const job = store.createJob(jobInput(), null);
  const members = ["one", "two"].map((payload) => store.createRun(job.id, "webhook", "pi", payload, "awaiting_approval"));
  const batch = store.createRun(job.id, "manual", "pi", null);
  store.linkBatch(batch.id, members);
  store.updateRun(batch.id, { status: "failed", checkStatus: "failed", branch: "combined", headCommit: "abc" });
  assert.throws(() => runner.decideBatch(batch.id, "accepted", batch.id), /successful/);
  assert.equal(runner.decideBatch(batch.id, "split", batch.id).outcome, "split");
  assert.equal(store.getRun(batch.id)?.headCommit, "abc");
  for (const member of members) assert.deepEqual(store.getRun(member.id), member);
});
