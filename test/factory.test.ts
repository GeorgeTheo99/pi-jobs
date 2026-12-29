import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { Outcome } from "../shared/outcomes.ts";
import { managerInbox } from "../src/manager-inbox.ts";
import { outcomeContext } from "../src/outcomes.ts";
import type { FactoryMap } from "../shared/factory.ts";
import { createApp } from "../src/app.ts";
import { ChatRunner } from "../src/chat.ts";
import { loadConfig } from "../src/config.ts";
import { JobManager } from "../src/manager.ts";
import { Scheduler } from "../src/scheduler.ts";
import { publishReport, setDisposition } from "../src/workspace-reports.ts";
import { setup } from "./helpers.ts";

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T10:00:00Z") });
  const { store, root, runner, jobInput, cleanup } = setup();
  const stateDir = path.join(root, "state");
  const config = loadConfig({ PI_JOBS_STATE_DIR: stateDir, PI_JOBS_PORT: "0", PI_JOBS_REPO_ROOTS: root });
  const scheduler = new Scheduler(() => assert.fail("scheduled a job"));
  const manager = new JobManager({ store, stateDir, serverOrigin: "" });
  const { secret, token } = store.createToken("owner");
  manager.authenticate = key => key === "manager" ? token : null;
  const chats = new ChatRunner({ store, stateDir, repos: runner.repos });
  chats.authenticateTurn = key => ["chat", "triage"].includes(key) ? { chatId: 1, turnId: 1, readOnly: key === "triage" } : null;
  const server = createServer(createApp({ config, store, runner, scheduler, manager, chats }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close(); server.closeAllConnections(); scheduler.stop();
    await manager.shutdown(); await chats.shutdown(); await cleanup();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const request = (suffix: string, body?: unknown, key = secret) => fetch(base + suffix, {
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    method: body === undefined ? "GET" : "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  const map = async (): Promise<FactoryMap> => {
    const response = await request("/factory");
    assert.equal(response.status, 200);
    return await response.json() as FactoryMap;
  };
  const from = store.createJob(jobInput({ name: "Review", kind: "command", command: "true" }), null).id;
  const target = store.createJob(jobInput({ name: "Fix", approveRuns: true }), null);
  const to = target.id;
  const report = (event: "found" | "verified" | "unqualified", key = "clock") => {
    const run = store.createRun(from, "manual", "command", null, "queued", "command");
    store.updateRun(run.id, { status: "succeeded" });
    const output = path.join(root, `out-${run.id}`);
    mkdirSync(output);
    writeFileSync(path.join(output, "report.md"), "private report");
    writeFileSync(path.join(output, "manifest.json"), JSON.stringify({
      schemaVersion: 1, title: "Review", outcome: event === "found" ? "issues" : "passed", report: "report.md", artifacts: [],
      findings: event === "found" ? [{ key, title: "Private", detail: "Private", evidence: [] }] : [],
      verified: event === "found" ? [] : [key],
    }));
    publishReport(store, stateDir, run, output, event !== "unqualified");
    return run.id;
  };
  return { store, request, map, from, to, target, report };
}


test("scheduled outcome evidence follows new occurrences, not manual runs or repeated attempts", async t => {
  const { store, request, from } = await fixture(t);
  const scheduled = () => store.createRun(from, "schedule", "command", null, "queued", "command");
  const get = async () => await (await request("/outcomes/1")).json() as Outcome;
  const root = scheduled();
  store.updateRun(root.id, { status: "failed" });
  await request("/outcomes", { goal: "Reliable checks", success: "Two scheduled passes", itemIds: [root.id] });
  const first = await get();
  const manual = store.createRun(from, "manual", "command", null, "queued", "command");
  store.updateRun(manual.id, { status: "succeeded" });
  assert.equal((await get()).revision, first.revision);
  const rerun = store.createRetry(root, new Date());
  store.updateRun(rerun.id, { requestedBy: "owner", status: "failed" });
  const subsequent = store.createRetry(rerun, new Date());
  store.updateRun(subsequent.id, { status: "succeeded" });
  assert.deepEqual((await get()).schedules, first.schedules);
  const next = scheduled();
  store.updateRun(next.id, { status: "failed" });
  const retry = store.createRetry(next, new Date());
  const before = managerInbox(store, null);
  store.updateRun(retry.id, { status: "succeeded" });
  const after = managerInbox(store, before.snapshot);
  assert.notEqual(before.snapshot["outcome:1"], after.snapshot["outcome:1"]);
  assert.match(after.brief, new RegExp(`scheduled checks .*run #${retry.id} succeeded`));
  const recovered = await get();
  assert.deepEqual(recovered.schedules?.[0]?.checks.map(c => c.runId), [retry.id, root.id]);
  assert.deepEqual(recovered.itemIds, [root.id]);
  assert.equal(recovered.status, "open");
  const verify = (revision: string) => request("/outcomes/1", { action: "verify", note: "Owner checked", revision });
  assert.equal((await verify(first.revision)).status, 409);
  const last = scheduled();
  store.updateRun(last.id, { status: "succeeded" });
  const verified = await (await verify((await get()).revision)).json() as Outcome;
  // Preserve the linked item's latest attempt as well as the separate scheduled evidence.
  assert.deepEqual(verified.history.at(-1)?.runIds, [subsequent.id, last.id, retry.id, root.id]);
  scheduled();
  assert.equal((await get()).schedules, undefined);
});

test("only personal requests may opt into recent, explicit Chief of Staff mentions", async t => {
  const { store, request } = await fixture(t);
  await request("/outcomes", { goal: "Invoices", success: "PDF opens", itemIds: [] });
  const add = store.db.prepare("INSERT INTO manager_messages(role, text, at) VALUES (?,?,?)");
  add.run("assistant", "Unrelated news\nOutcome #1: Waiting for the next check.", Date.now());
  add.run("review", "Outcome #10: A different goal.", Date.now());
  add.run("user", "Outcome #1: Private", Date.now());
  const path = "/outcomes/1?discussion=1";
  const get = async (url: string, key?: string) => await (await request(url, undefined, key)).json() as Outcome;
  assert.equal((await get(path)).discussion?.text, "Outcome #1: Waiting for the next check.");
  assert.equal((await get("/outcomes/1")).discussion, undefined);
  assert.equal((await get(path, "manager")).discussion, undefined);
  assert.doesNotMatch(managerInbox(store, null).brief, /Waiting for the next check|Unrelated|Private/);
});

test("a successful proposal cannot stand in for work awaiting approval or the subsequent attempt", async t => {
  const { store, request, to } = await fixture(t);
  const work = store.createRun(to, "manual", "pi", null, "awaiting_approval");
  const proposal = store.createProposal(work, "pi");
  store.updateRun(proposal.id, { status: "succeeded" });
  const draft = { goal: "Orders work", success: "Place an order", itemIds: [work.itemId] };
  const outcome = await (await request("/outcomes", draft)).json() as Outcome;
  assert.equal(outcome.items[0]?.mode, "propose");
  assert.equal(outcome.items[0]?.needsApproval, true);
  assert.match(managerInbox(store, null).brief, /Proposal ready · Needs approval/);
  store.updateRun(work.id, { status: "failed" });
  const after = await (await request("/outcomes/1")).json() as Outcome;
  assert.notEqual(after.revision, outcome.revision);
  assert.equal(after.items[0]?.runId, work.id);
  assert.equal(after.items[0]?.status, "failed");
  assert.equal(after.items[0]?.needsApproval, false);
});

test("only the owner can track outcomes; follow-ups invalidate decisions and success never verifies itself", async t => {
  const { store, request, to } = await fixture(t);
  const item = store.createRun(to, "manual", "pi", JSON.stringify({ title: "Missing invoices", body: "Private details" }), "awaiting_approval");
  const draft = { goal: "Recover invoices", success: "A restore opens the PDF", itemIds: [item.id] };
  const post = (body: unknown) => request("/outcomes/1", body);
  const get = async () => await (await request("/outcomes/1")).json() as Outcome;
  for (const client of ["manager", "chat", "triage"]) {
    assert.equal((await request("/outcomes", draft, client)).status, 403);
    assert.equal((await request("/outcomes/1", { action: "verify" }, client)).status, 403);
  }
  assert.equal((await request("/outcomes", undefined, "chat")).status, 403);
  assert.equal((await request("/outcomes", undefined, "manager")).status, 200);
  assert.equal((await request("/outcomes", undefined, "invalid")).status, 401);
  for (const input of [{ ...draft, goal: " " }, { ...draft, success: "x".repeat(1501) }, { ...draft, itemIds: [1, 1] },
    { ...draft, status: "verified" }, { ...draft, itemIds: Array.from({ length: 51 }, (_, i) => i + 1) }]) {
    assert.equal((await request("/outcomes", input)).status, 400);
  }
  assert.equal((await request("/outcomes", draft)).status, 200);
  const initial = await get();
  assert.deepEqual(store.getRun(item.id), item);
  assert.equal(initial.status, "open");
  assert.equal(initial.items[0]?.headline, "Missing invoices");
  assert.doesNotMatch(JSON.stringify(initial), /Private details/);
  assert.equal(initial.items[0]!.status, "awaiting_approval");
  const before = managerInbox(store, null);
  assert.match(before.brief, /Open outcome #1: Recover invoices.*restore opens/);
  assert.equal(managerInbox(store, before.snapshot).changed, false);
  store.updateRun(item.id, { status: "succeeded", summary: "Compiled successfully" });
  const next = store.createFollowUp(item, "pi", "Check restore");
  store.updateRun(next.id, { status: "succeeded", summary: "Restore passed" });
  assert.equal((await request("/outcomes", { ...draft, itemIds: [next.id] })).status, 409);
  const current = await get();
  assert.equal(current.status, "open");
  assert.equal(current.items[0]!.runId, next.id);
  const after = managerInbox(store, before.snapshot);
  assert.equal(after.changed, true);
  assert.match(after.brief, /Open outcome #1.*run #2 succeeded/);
  const verify = { action: "verify", note: "Restored on a second machine", revision: current.revision };
  assert.equal((await post({ ...verify, revision: initial.revision })).status, 409);
  assert.equal((await post({ ...verify, note: " " })).status, 400);
  assert.equal((await post(verify)).status, 200);
  assert.equal((await post(verify)).status, 409);
  const done = await get();
  assert.equal(done.status, "verified");
  assert.deepEqual(done.history.at(-1)?.runIds, [next.id]);
  assert.equal(done.history.at(-1)?.note, verify.note);
  assert.match(managerInbox(store, after.snapshot).brief, /verified by owner/);
  assert.deepEqual(outcomeContext(store, [item.id]), []);
  assert.equal((await post({ action: "edit", revision: done.revision, draft })).status, 409);
  assert.equal((await post({ action: "reopen", revision: done.revision, note: "New regression" })).status, 200);
  assert.equal((await post({ action: "edit", revision: (await get()).revision, draft: { ...draft, success: "New test" } })).status, 200);
  const edited = await get();
  assert.equal(edited.success, "New test");
  assert.equal(edited.history[1]!.success, draft.success);
  assert.equal((await post({ action: "stop", revision: edited.revision, note: "Superseded" })).status, 200);
  assert.equal((await get()).status, "stopped");
  assert.equal(store.listRuns().length, 2);
});

test("tracking a batch follows each original across splits, replacement batches and deleted jobs", async t => {
  const { store, request, to } = await fixture(t);
  const make = () => store.createRun(to, "manual", "pi", null);
  const originals = [make(), make()];
  for (const item of originals) store.updateRun(item.id, { status: "succeeded" });
  const batch = make();
  store.linkBatch(batch.id, originals);
  store.updateRun(batch.id, { status: "succeeded" });
  const draft = { goal: "Deliver one candidate", success: "Both regressions tested", itemIds: [batch.id] };
  const get = async () => await (await request("/outcomes/1")).json() as Outcome;
  assert.equal((await request("/outcomes", draft)).status, 200);
  const first = await get();
  assert.deepEqual(first.itemIds, [1, 2]);
  assert.deepEqual(first.items.map(i => i.runId), [3, 3]);
  assert.match(outcomeContext(store, [batch.id]).join(" "), /Both regressions tested/);
  assert.deepEqual(outcomeContext(store, [999]), []);
  store.settleBatch(store.batchFor(batch.id)!, batch, "split");
  assert.deepEqual((await get()).items.map(i => i.runId), [1, 2]);
  assert.deepEqual(outcomeContext(store, [batch.id]), []);
  const replacement = make();
  store.linkBatch(replacement.id, originals);
  const current = await get();
  assert.deepEqual(current.items.map(i => i.runId), [4, 4]);
  assert.notEqual(current.revision, first.revision);
  const preview = await request("/handoffs/manage-prompt", { scope: "inbox", runIds: [replacement.id] });
  assert.equal(preview.status, 200);
  assert.match((await preview.json() as { prompt: string }).prompt, /Both regressions tested/);
  store.settleBatch(store.batchFor(replacement.id)!, replacement, "split");
  store.deleteJob(to);
  const retained = await get();
  assert.equal(retained.status, "open");
  assert.deepEqual(retained.items.map(item => item.runId), [null, null]);
});

test("manager sees unlinked goals even with an empty Inbox and redacts secrets in heartbeat context", async t => {
  const { store, request } = await fixture(t);
  const before = managerInbox(store, null);
  await request("/outcomes", { goal: "Restore reliable backups", success: "Check restore. password=shouldNeverAppear", itemIds: [] });
  const after = managerInbox(store, before.snapshot);
  assert.equal(after.changed, true);
  assert.match(after.brief, /Open outcome #1.*No linked work/);
  assert.doesNotMatch(after.brief, /shouldNeverAppear/);
  assert.equal((await request("/outcomes/99")).status, 404);
  assert.deepEqual(store.itemIds(), []);
});

test("only personal credentials can change plans; reads and writes leave jobs and runs alone", async t => {
  const { store, request, map, from, to } = await fixture(t);
  const jobs = store.listJobs();
  const body = { from, to, label: "  sends failures  ", expectedLabel: null };
  assert.equal((await request("/factory", undefined, "invalid")).status, 401);
  assert.equal((await request("/factory/plan", body, "invalid")).status, 401);
  for (const key of ["manager", "chat", "triage"]) {
    assert.equal((await request("/factory", undefined, key)).status, 200);
    assert.equal((await request("/factory/plan", body, key)).status, 403);
  }
  assert.deepEqual(await map(), { plans: [], evidence: [], truncated: false });
  assert.deepEqual(await (await request("/factory/plan", body)).json(), { ok: true });
  assert.deepEqual(await map(), { plans: [{ from, to, label: "sends failures" }], evidence: [], truncated: false });
  assert.deepEqual(store.listJobs(), jobs);
  assert.deepEqual(store.itemIds(), []);
});

test("plans are directed, compare the old label on every change and cascade on deletion", async t => {
  const { store, request, map, from, to } = await fixture(t);
  const save = async (label: string | null, expectedLabel: string | null, reverse = false) =>
    (await request("/factory/plan", { from: reverse ? to : from, to: reverse ? from : to, label, expectedLabel })).status;
  assert.equal(await save("A", null), 200);
  assert.equal(await save("A", null), 409);
  assert.equal(await save("B", null, true), 200);
  assert.equal(await save("C", "A"), 200);
  assert.equal(await save("D", "A"), 409);
  assert.equal(await save(null, "A"), 409);
  assert.equal((await map()).plans.length, 2);
  store.db.prepare("INSERT INTO workspaces(job_id, settings, archived) VALUES (?, '{}', 1)").run(from);
  assert.equal(await save("D", "C"), 409);
  assert.equal(await save(null, "C"), 200);
  assert.equal(await save(null, "C"), 409);
  assert.equal(await save("D", null), 409);
  assert.deepEqual((await map()).plans, [{ from: to, to: from, label: "B" }]);
  store.deleteJob(from);
  assert.deepEqual((await map()).plans, []);
  assert.equal(await save("D", null), 404);
});

test("at capacity, existing plans stay visible and editable", async t => {
  const { store, map, request, from, to, target } = await fixture(t);
  for (let i = 0; i < 21; i++) store.createJob({ ...target, name: "Peer " + i }, null);
  store.db.prepare(`INSERT INTO factory_plans SELECT a.id,b.id,'Planned' FROM jobs a, jobs b
    WHERE a.id!=b.id AND NOT (a.id=? AND b.id=?) ORDER BY a.id,b.id LIMIT 500`).run(from, to);
  const { plans } = await map();
  assert.equal(plans.length, 500);
  const body = { from, to, label: "New", expectedLabel: null };
  assert.equal((await request("/factory/plan", body)).status, 409);
  assert.equal((await request("/factory/plan", { ...plans[499], expectedLabel: "Planned", label: "Edited" })).status, 200);
  assert.equal((await map()).plans[499]?.label, "Edited");
});

test("plans require explicit intent, different integer IDs and a short single line", async t => {
  const { request, from, to } = await fixture(t);
  const save = async (changes: object) => (await request("/factory/plan", { from, to, label: "A", expectedLabel: null, ...changes })).status;
  for (const label of [null, undefined, 42, " ", "\ntext", "a\rb", "a\0b", "a\u2028b", "x".repeat(81)]) {
    assert.equal(await save({ label }), 400);
  }
  for (const changes of [{ from: to }, { from: String(from) }, { to: 1.2 }, { from: 0 }, { expectedLabel: undefined }, { expectedLabel: 1 }]) {
    assert.equal(await save(changes), 400);
  }
  assert.equal(await save({ label: "x".repeat(80) }), 200);
});

test("only direct watch items referencing an actual earlier failure count, never their payloads or retries", async t => {
  const { store, map, from, to } = await fixture(t);
  const first = store.createRun(from, "manual", "pi", null);
  const retry = store.createRetry(first, new Date());
  const watch = (payload: unknown) => store.createRun(to, "watch", "pi", JSON.stringify(payload));
  const ref = { job: from, item: first.id, run: retry.id, title: "private data" };
  watch(ref); // Before the referenced run finished.
  t.mock.timers.tick(1000);
  store.updateRun(first.id, { status: "failed", finishedAt: new Date().toISOString() });
  store.updateRun(retry.id, { status: "timed_out", finishedAt: new Date().toISOString() });
  const root = watch(ref);
  store.createRetry(root, new Date());
  store.createProposal(root, "pi");
  store.createRun(to, "webhook", "pi", JSON.stringify(ref));
  store.createRun(to, "watch", "pi", "not json");
  store.createRun(from, "watch", "pi", JSON.stringify(ref));
  const success = store.createRun(from, "manual", "pi", null);
  store.updateRun(success.id, { status: "succeeded", finishedAt: new Date().toISOString() });
  for (const data of [[ref], { nested: ref }, { ...ref, item: retry.id }, { ...ref, job: 99 }, { ...ref, run: "2" },
    { ...ref, run: success.id, item: success.id }, { ...ref, run: 999 }]) watch(data);
  const next = watch({ ...ref, run: first.id });
  assert.deepEqual((await map()).evidence, [
    { from, to, kind: "reference", sourceRunId: first.id, targetRunId: next.id },
    { from, to, kind: "reference", sourceRunId: retry.id, targetRunId: root.id },
  ]);
});

test("truncation is visible and watches are bounded newest first", async t => {
  const { store, map, from, to } = await fixture(t);
  const failed = store.createRun(from, "manual", "pi", null);
  store.updateRun(failed.id, { status: "failed", finishedAt: new Date().toISOString() });
  const payload = JSON.stringify({ job: from, item: failed.id, run: failed.id });
  store.transaction(() => {
    for (let i = 0; i < 501; i++) store.createRun(to, "watch", "pi", payload);
  });
  const result = await map();
  assert.equal(result.truncated, true);
  assert.equal(result.evidence.length, 500);
  assert.equal(result.evidence[0]?.targetRunId, failed.id + 501);
});

test("prepared work keeps its original report; only later dated sightings and qualified passes count after release", async t => {
  const { store, map, from, to, request, report, target } = await fixture(t);
  const sourceRunId = report("found");
  const response = await request(`/jobs/${from}/workspace/findings/1`, {
    action: "prepare", reason: "Private task", targetId: to, targetRevision: target.updatedAt, lastRunId: sourceRunId,
  });
  assert.equal(response.status, 200);
  const { itemId } = await response.json() as { itemId: number };
  const finding = { from, to, sourceRunId, targetRunId: itemId, findingId: 1, kind: "finding" };
  const release = store.createRelease(store.getRun(itemId)!, "pi", "Ship");
  report("found");
  t.mock.timers.tick(1000);
  store.updateRun(release.id, { status: "succeeded", finishedAt: new Date().toISOString(), stillToShip: "pending" });
  t.mock.timers.tick(1000);
  report("found");
  assert.deepEqual((await map()).evidence, [finding]);
  store.updateRun(release.id, { stillToShip: null, verifiedAt: new Date().toISOString() });
  t.mock.timers.tick(1000);
  report("unqualified");
  report("found", "other");
  assert.deepEqual((await map()).evidence, [finding]);
  const reported = report("found"), verified = report("verified");
  const reverse = { from: to, to: from, sourceRunId: release.id, findingId: 1 };
  assert.deepEqual((await map()).evidence, [finding,
    { ...reverse, kind: "verified", targetRunId: verified }, { ...reverse, kind: "reported", targetRunId: reported },
  ]);
  store.updateRun(release.id, { finishedAt: null, verifiedAt: null });
  assert.deepEqual((await map()).evidence, [finding]);
});

test("link anchors to the matching report, not a high-water mark; require actual Pi resolution and unambiguous work", async t => {
  const { store, map, from, to, report } = await fixture(t);
  const sourceRunId = report("found");
  const item = store.createRun(to, "manual", "pi", null, "awaiting_approval");
  report("found", "unrelated");
  setDisposition(store, from, 1, "link", "Private", item.id);
  const finding = { from, to, sourceRunId, targetRunId: item.id, findingId: 1, kind: "finding" };
  store.createHandoff({ jobId: to, itemId: item.id, runId: item.id, kind: "item", agent: "pi", cwd: "/", branch: null, worktree: null,
    handoffFile: "/x.md", tmuxSession: "s", tmuxWindowId: "@1", tmuxTarget: "s:1", tmuxWindowName: "w", note: null, requestedBy: null, sessionId: "session" });
  store.reportHandoff(item.id, "session", "Working");
  store.updateRun(item.id, { closedAt: new Date().toISOString() });
  t.mock.timers.tick(1000);
  report("found");
  assert.deepEqual((await map()).evidence, [finding]);
  store.resolveHandoff(item.id, "session", "Fixed it");
  t.mock.timers.tick(1000);
  const seen = report("found");
  assert.deepEqual((await map()).evidence, [finding,
    { from: to, to: from, sourceRunId: item.id, targetRunId: seen, findingId: 1, kind: "reported" },
  ]);
  const other = store.createRun(to, "manual", "pi", null);
  setDisposition(store, from, 1, "link", "Moved", other.id);
  const release = store.createRelease(other, "pi", "Ship");
  store.updateRun(release.id, { status: "succeeded", finishedAt: new Date().toISOString() });
  t.mock.timers.tick(1000);
  report("verified");
  assert.deepEqual((await map()).evidence, [{ ...finding, sourceRunId: seen, targetRunId: other.id }, finding]);
  store.deleteJob(to);
  assert.deepEqual((await map()).evidence, []);
});
