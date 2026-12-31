import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { planAction, applyAction } from "../src/actions.ts";
import { ChatRunner } from "../src/chat.ts";
import { loadConfig } from "../src/config.ts";
import { Scheduler } from "../src/scheduler.ts";
import type { Run } from "../src/store.ts";
import { FAKE_AGENT, fakePiLauncher, git, setup, waitForFinish } from "./helpers.ts";

test("the live activity list only returns public run links, including older work", async t => {
  const { store, jobInput, call } = await startApp(t);
  const job = store.createJob(jobInput(), null);
  const running = store.createRun(job.id, "manual", "pi", "private");
  store.updateRun(running.id, { status: "running" });
  const done = store.createRun(job.id, "manual", "pi", null);
  store.updateRun(done.id, { status: "succeeded" });
  const queued = store.createRun(job.id, "manual", "pi", null);
  assert.deepEqual((await call("GET", "/api/runs/active")).json, [
    { id: running.id, jobName: job.name, status: "running" },
    { id: queued.id, jobName: job.name, status: "queued" },
  ]);
});

test("the Inbox keeps old partial releases outside the recent window, not as owner approvals", async (t) => {
  const app = await startApp(t);
  const job = app.store.createJob(app.jobInput(), null);
  const root = app.store.createRun(job.id, "manual", "pi", null);
  app.store.updateRun(root.id, { status: "succeeded" });
  const release = app.store.createRelease(root, "pi", "Ship");
  app.store.updateRun(release.id, { status: "succeeded", stillToShip: "Desktop" });
  for (let i = 0; i < 501; i++) {
    const recent = app.store.createRun(job.id, "manual", "pi", null, "queued", "command");
    app.store.updateRun(recent.id, { status: "succeeded" });
  }
  const list = await app.call("GET", "/api/items?limit=1");
  assert.deepEqual(list.json.map((i: { state: string }) => i.state), ["closed", "partial"]);
  assert.deepEqual((await app.call("GET", "/api/items?waiting=1")).json, []);
  app.store.createFollowUp(root, "pi", "Replace");
  assert.deepEqual(app.store.pendingReleases(), []);
});

test("old failures and unanswered decisions survive the history limit and respect job filters", async t => {
  const { store, jobInput, call } = await startApp(t);
  const job = store.createJob(jobInput(), null);
  const other = store.createJob(jobInput({ name: "Other" }), null);
  const failure = store.createRun(job.id, "watch", "pi", "Persistent failure");
  const decision = store.createRun(other.id, "manual", "pi", "Owner question");
  store.updateRun(failure.id, { status: "failed" });
  store.updateRun(decision.id, { status: "succeeded", summary: "Verdict: needs your decision" });
  for (let i = 0; i < 501; i++) {
    const command = store.createRun(job.id, "manual", "pi", null, "queued", "command");
    store.updateRun(command.id, { status: "succeeded" });
  }
  const ids = async (query: string) => (await call("GET", "/api/items?waiting=1" + query)).json.map((item: { id: number }) => item.id);
  assert.deepEqual(await ids(""), [decision.id, failure.id]);
  assert.deepEqual(await ids(`&jobId=${job.id}`), [failure.id]);
});

test("confirmation changes to the job, launcher or any selected item invalidate the start", async t => {
  const { store, jobInput, call } = await startApp(t);
  const job = store.createJob(jobInput({ approveRuns: true }), null);
  const one = store.createRun(job.id, "watch", "pi", "A", "awaiting_approval");
  const two = store.createRun(job.id, "watch", "pi", "B", "awaiting_approval");
  const runIds = [one.id, two.id];
  const expectedRevisions = await Promise.all(runIds.map(async id => (await call("GET", `/api/runs/${id}/item`)).json.thread.revision));
  const post = (url: string, body: object) => call("POST", "/api/" + url, body);
  const stale = { expectedUpdatedAt: "before" };
  assert.equal((await post(`jobs/${job.id}/run`, stale)).status, 409);
  assert.equal((await post(`runs/${one.id}/approve`, stale)).status, 409);
  assert.equal((await post(`runs/${one.id}/approve`, { expectedRunAgent: "different" })).status, 409);
  assert.equal((await post("items/batch", { ...stale, runIds })).status, 409);
  assert.equal((await post("items/batch", { expectedEffectiveAgent: "other", runIds })).status, 409);
  const change = store.createProposal(two, "pi");
  store.updateRun(change.id, { status: "succeeded", summary: "The proposal changed" });
  assert.equal((await post("items/batch", { runIds, expectedRevisions })).status, 409);
  assert.equal((await post(`runs/${two.id}/approve`, { expectedRevision: expectedRevisions[1] })).status, 409);
  assert.equal((await post(`runs/${two.id}/cancel`, { expectedRevision: expectedRevisions[1], expectedStatus: "awaiting_approval" })).status, 409);
  const listed = (await call("GET", "/api/items?waiting=1")).json.find((item: { id: number }) => item.id === two.itemId);
  assert.equal(listed.reviewRevision, (await call("GET", `/api/runs/${two.id}/item`)).json.thread.revision);
  assert.equal(store.listRuns().length, 3);
  assert.equal(store.batchFor(one.id), null);
  assert.equal(store.getRun(one.id)?.status, "awaiting_approval");
});

test("an override toggled to the same stored name is still a different execution choice", async t => {
  const { store, jobInput, runner, call } = await startApp(t);
  const job = store.createJob(jobInput({ agent: "claude", approveRuns: true }), null);
  const run = store.createRun(job.id, "watch", "pi", "A", "awaiting_approval");
  const get = async () => (await call("GET", "/api/items?waiting=1")).json[0].reviewRevision;
  const revision = await get();
  assert.equal(runner.setWaitingAgent(run.id, "pi")?.agentOverride, true);
  assert.notEqual(await get(), revision);
  const stale = { expectedRevision: revision, expectedRunAgent: "pi", expectedEffectiveAgent: "claude", expectedUpdatedAt: job.updatedAt };
  assert.equal((await call("POST", `/api/runs/${run.id}/approve`, stale)).status, 409);
  assert.equal(store.getRun(run.id)?.status, "awaiting_approval");
});

test("dismissing an old Inbox approval never stops a now queued or running job", async t => {
  const { store, call, jobInput } = await startApp(t);
  const job = store.createJob(jobInput({ approveRuns: true }), null);
  const run = store.createRun(job.id, "watch", "pi", "Request", "awaiting_approval");
  const dismiss = () => call("POST", `/api/runs/${run.id}/cancel`, { expectedStatus: "awaiting_approval" });
  for (const status of ["queued", "running"] as const) {
    store.updateRun(run.id, { status });
    assert.equal((await dismiss()).status, 409);
    assert.equal(store.getRun(run.id)?.status, status);
  }
  store.updateRun(run.id, { status: "awaiting_approval" });
  assert.equal((await dismiss()).status, 200);
  assert.equal(store.getRun(run.id)?.status, "canceled");
});

test("only a direct reply to the current proposal may proceed; later changes stay on the item", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("noop");
  const job = app.store.createJob(app.jobInput({ approveRuns: true }), null);
  const root = app.store.createRun(job.id, "watch", "pi", "The report says proceed", "awaiting_approval");
  const path = `/api/runs/${root.id}`;
  const thread = async () => (await app.call("GET", path + "/item")).json.thread;
  const post = (revision: string, message: string) => app.call("POST", path + "/message", { revision, message });
  const a = await post((await thread()).revision, "How would you fix this?");
  assert.equal(a.json.mode, "propose");
  await waitForFinish(app.runner, a.json.id);
  const plan = { summary: "Keep a local copy?", structuredResult: { plan: "decision" as const, choices: ["Keep it", "Discard it"] } };
  app.store.updateRun(a.json.id, plan);
  const before = await thread();
  assert.deepEqual(before.choices, ["Keep it", "Discard it"]);
  const quoted = await post(before.revision, 'The user wrote "proceed"');
  assert.equal(quoted.json.mode, "propose");
  await waitForFinish(app.runner, quoted.json.id);
  app.store.updateRun(quoted.json.id, plan);
  const unanswered = await post((await thread()).revision, "Proceed");
  assert.equal(unanswered.json.mode, "propose");
  await waitForFinish(app.runner, unanswered.json.id);
  app.store.updateRun(unanswered.json.id, plan);
  assert.equal((await post(before.revision, "Keep it. Proceed.")).status, 409);
  const { revision } = await thread();
  const unsafeReply = await app.call("POST", path + "/message", { revision, message: "Keep it. Proceed.", discussionOnly: true });
  assert.equal(unsafeReply.status, 409);
  assert.equal(app.store.getRun(root.id)?.status, "awaiting_approval");
  const approved = await post(revision, "Keep it. Proceed.");
  assert.equal(approved.json.id, root.id);
  assert.equal(approved.json.instructions, "Keep it. Proceed.");
  assert.equal((await post(revision, "Keep it. Proceed.")).status, 409);
  await waitForFinish(app.runner, root.id);
  assert.equal((await thread()).action, null, "the earlier proposal was consumed");
  app.useFakeAgent("recommend");
  const ask = await post((await thread()).revision, "Find a fix");
  assert.equal(ask.json.mode, "ask");
  assert.equal(ask.json.followUpOf, root.id);
  await waitForFinish(app.runner, ask.json.id);
  const current = await thread();
  assert.equal(current.action, "proceed");
  app.useFakeAgent("edit");
  assert.equal((await post(current.revision, "proceed")).status, 409, "the launcher changed under the reviewed plan");
  const reviewed = await thread();
  assert.equal(reviewed.action, "proceed");
  const change = await post(reviewed.revision, "proceed");
  assert.equal(change.json.mode, "change");
  assert.equal(change.json.itemId, root.id);
  assert.equal(change.json.followUpOf, ask.json.id);
  const done = await waitForFinish(app.runner, change.json.id);
  assert.equal(done.status, "succeeded", done.error ?? "");
  const instructions = git(app.repo, "show", `${done.branch}:agent-output.txt`);
  assert.match(instructions, /Preserve local links and check offline/);
  assert.match(instructions, /The report says proceed/);
  assert.equal((await post(reviewed.revision, "proceed")).status, 409);
  assert.deepEqual(app.store.listChats(), []);
});

test("a direct command approval prepares a repair branch; only Run again replays the command", async (t) => {
  const app = await startApp(t);
  const job = app.store.createJob(app.jobInput({ kind: "command", command: "echo ran > marker", baseRef: "", prompt: "", enabled: false }), null);
  const root = app.store.createRun(job.id, "manual", "command", "original", "queued", "command");
  app.store.updateRun(root.id, { status: "failed", error: "release stopped", finishedAt: new Date().toISOString() });
  const url = `/api/runs/${root.id}`;
  const item = async () => (await app.call("GET", url + "/item")).json;
  const send = (revision: string, message: string, action?: string) =>
    app.call("POST", url + "/message", { revision, message, action });
  app.useFakeAgent("recommend");
  const question = await send((await item()).thread.revision, "Find a fix");
  const answer = await waitForFinish(app.runner, question.json.id);
  assert.equal(answer.status, "succeeded", answer.error ?? "");
  const { revision, action } = (await item()).thread;
  assert.equal(action, "proceed");
  assert.equal((await send(revision, "Run it", "retry")).status, 409);
  assert.throws(() => app.runner.followUp(answer, "Do it"), /review and approve/i);
  app.useFakeAgent("edit");
  const change = await send(revision, "approved");
  assert.equal(change.json.mode, "change");
  const done = await waitForFinish(app.runner, change.json.id);
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal(done.itemId, root.id);
  assert.equal(done.baseCommit, git(app.repo, "rev-parse", "HEAD"));
  const instructions = git(app.repo, "show", `${done.branch}:agent-output.txt`);
  assert.match(instructions, /Preserve local links/);
  assert.match(instructions, /release stopped/);
  assert.match(instructions, /Do not run the original command/);
  assert.equal(existsSync(path.join(app.repo, "marker")), false);
  assert.equal(existsSync(path.join(app.repo, "agent-output.txt")), false);
  assert.equal((await send(revision, "Proceed")).status, 409);
  const review = await item();
  assert.equal(review.state, "review");
  assert.equal(review.canRelease, false);
  git(app.repo, "merge", "--ff-only", done.branch!);
  const retry = await send((await item()).thread.revision, "Run again", "retry");
  assert.equal(retry.json.retryOf, root.id);
  assert.equal(retry.json.payload, root.payload);
  await waitForFinish(app.runner, retry.json.id);
  assert.equal((await item()).state, "closed");
  assert.equal(existsSync(path.join(app.repo, "marker")), true);
});

test("a command diagnosis offers reviewed settings, never a rerun or an arbitrary patch", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("settings-fix");
  const job = app.store.createJob(app.jobInput({
    kind: "command", command: "echo ran > marker", repoPath: app.root, baseRef: "", prompt: "", schedule: "30 6 * * *",
  }), null);
  const root = app.store.createRun(job.id, "schedule", "command", null, "queued", "command");
  app.store.updateRun(root.id, { status: "failed", error: "missing closing prices" });
  const url = `/api/runs/${root.id}`;
  const view = async () => (await app.call("GET", url + "/item")).json.thread;
  const apply = (revision: string) => app.call("POST", url + "/fix-job", { revision });
  const diagnose = async () => {
    const question = await app.call("POST", url + "/message", { revision: (await view()).revision, message: "Find a fix" });
    const answer = await waitForFinish(app.runner, question.json.id);
    assert.equal(answer.status, "succeeded", answer.error ?? "");
    return answer;
  };
  assert.equal((await apply((await view()).revision)).status, 409);
  const answer = await diagnose();
  const first = await view();
  assert.equal(first.action, "retry");
  assert.equal(first.jobFix.before.schedule, job.schedule);
  assert.deepEqual(first.jobFix.changes, { schedule: "30 7 * * *" });
  assert.equal((await app.call("POST", url + "/fix-job", { revision: first.revision, command: "false" })).status, 400);
  for (const jobFix of [{ schedule: "not cron" }, { schedule: "99 99 * * *" }, { retries: 6 }, { timeoutMinutes: 0 },
    { retries: 1, command: "false" }, { schedule: job.schedule! }]) {
    app.store.updateRun(answer.id, { structuredResult: { plan: "answer", jobFix } });
    assert.equal((await view()).jobFix, null);
  }
  app.store.updateRun(answer.id, { structuredResult: answer.structuredResult });
  const edited = app.store.updateJob(job.id, { ...job, retries: 2 }, null)!;
  assert.equal((await apply(first.revision)).status, 409);
  assert.equal((await view()).jobFix, null, "reloading can't revive a stale proposal");
  const retry = app.store.createRetry(app.store.getRun(root.id)!, new Date());
  app.store.updateRun(retry.id, { status: "succeeded" });
  await diagnose();
  const { revision } = await view();
  assert.equal(app.store.getJob(job.id)!.schedule, job.schedule);
  const runs = app.store.itemRuns(root.id).length;
  const result = await apply(revision);
  assert.equal(result.status, 200);
  assert.equal(result.json.schedule, "30 7 * * *");
  assert.ok(result.json.nextRunAt);
  assert.equal(result.json.command, edited.command);
  assert.equal(result.json.retries, edited.retries);
  assert.equal((await view()).jobFix, null);
  assert.equal((await apply(revision)).status, 409);
  assert.equal(app.store.itemRuns(root.id).length, runs);
  assert.equal(existsSync(path.join(app.root, "marker")), false);
});

test("command diagnosis uses scratch space and only an explicit retry repeats the original input", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("noop");
  const job = app.store.createJob(app.jobInput({ kind: "command", command: "echo retry", repoPath: app.root }), null);
  const root = app.store.createRun(job.id, "watch", "pi", "original", "queued", "command");
  app.store.updateRun(root.id, { status: "failed", error: "failed" });
  const path = `/api/runs/${root.id}`;
  const send = async (message: string, action?: string) => {
    const { revision } = (await app.call("GET", path + "/item")).json.thread;
    return (await app.call("POST", path + "/message", { revision, message, action })).json;
  };
  const question = await send("Find a fix");
  assert.equal(question.mode, "ask");
  const answer = await waitForFinish(app.runner, question.id);
  assert.equal(answer.status, "succeeded", answer.error ?? "");
  assert.equal(answer.headCommit, null);
  app.store.updateRun(answer.id, { summary: "Edit", structuredResult: { plan: "ready" } });
  assert.equal((await app.call("GET", path + "/item")).json.thread.action, "retry");
  const retry = await send("Run again", "retry");
  assert.equal(retry.retryOf, root.id);
  assert.equal(retry.payload, root.payload);
  assert.equal(retry.itemId, root.itemId);
  await waitForFinish(app.runner, retry.id);
});

test("workspace ownership, stale edits, reviewed feedback, clone, archive and deletion", async (t) => {
  const { store, jobInput, call, root, chats } = await startApp(t);
  const job = store.createJob(jobInput(), null);
  const url = `/api/jobs/${job.id}/workspace`;
  const initial = (await call("GET", url)).json;
  assert.equal(initial.enabled, false);
  assert.equal(existsSync(path.join(root, "state", "workspaces")), false);
  const patch = { enabled: true, revision: initial.revision, projectMemory: "sections", projectSections: ["Setup"],
    notepad: "Private note", specification: "Test the tablet" };
  const saved = await call("PATCH", url, patch);
  assert.equal(saved.status, 200);
  assert.equal((await call("PATCH", url, patch)).status, 409);
  assert.equal((await call("PATCH", url, { revision: saved.json.revision, memoryText: "forged" })).status, 400);
  assert.equal((await call("GET", url, undefined, { authorization: "" })).status, 401);
  chats.authenticateTurn = () => ({ chatId: 1, turnId: 1, readOnly: true });
  assert.equal((await call("GET", url, undefined, { authorization: "Bearer ephemeral" })).status, 403);
  assert.doesNotMatch(JSON.stringify((await call("GET", "/api/jobs")).json), /Private note/);
  const action = planAction({type: "append_requirement", jobId: job.id, text: "Also narrow phones"}, store);
  assert.equal(action.risky, true);
  const apply = () => applyAction(action, store, async ({method, path, body}) => (await call(method, path, body)).json);
  assert.equal((await apply()).action.status, "applied");
  assert.equal((await apply()).action.status, "failed");
  const updated = (await call("GET", url + "/export")).json;
  assert.match(updated.specification, /Also narrow phones/);
  assert.equal(updated.revisions.length, 2);
  const cloned = (await call("POST", url + "/clone", { revision: updated.revision, name: "New responsibility" })).json;
  const copy = (await call("GET", `/api/jobs/${cloned.id}/workspace`)).json;
  assert.equal(copy.specification, updated.specification);
  assert.equal(copy.projectMemory, "none");
  assert.equal(copy.notepad, "");
  assert.equal(store.getJob(cloned.id)?.enabled, false);
  assert.equal((await call("POST", url + "/archive", { revision: updated.revision })).json.archived, true);
  assert.equal((await call("POST", `/api/jobs/${job.id}/run`, {})).status, 409);
  assert.equal((await call("POST", `/api/jobs/${job.id}/preflight`, {})).status, 409);
  assert.equal((await call("DELETE", `/api/jobs/${job.id}`, {})).status, 409);
  assert.equal((await call("DELETE", `/api/jobs/${job.id}?workspace=delete`, {})).status, 200);
  assert.equal(existsSync(path.join(root, "state", "workspaces", String(job.id))), false);
});

test("an opted-in command publishes a report, not a failed execution, and new runs do not clear findings", async (t) => {
  const { store, jobInput, call, runner, root } = await startApp(t);
  const manifest = { schemaVersion: 1, title: "Check", report: "report.md", outcome: "issues", artifacts: ["check.txt"],
    findings: [{key: "example", title: "Investigate", detail: "Observed", evidence: ["check.txt"]}], verified: [] };
  const command = `set -eu
    test "$PI_JOBS_MEMORY" = off
    test "$PI_JOBS_PROJECT_MEMORY" = none
    cd "$PI_JOBS_OUTPUT_DIR"
    printf "summary" > report.md
    printf "evidence" > check.txt
    printf '%s' '${JSON.stringify(manifest)}' > manifest.json`;
  const job = store.createJob(jobInput({kind:"command",baseRef:"",prompt:"",command}), null);
  const url = `/api/jobs/${job.id}/workspace`;
  const revision = (await call("GET", url)).json.revision;
  assert.equal((await call("PATCH",url,{revision,enabled:true,projectMemory:"read"})).status,200);
  const run = async () => {
    const finished = new Promise<Run>(resolve => runner.once("finished", resolve));
    const {status, json} = await call("POST",url+"/run",{withoutMemory:true});
    assert.equal(status,200);
    const result = await finished;
    assert.equal(result.status, "succeeded", result.error ?? "");
    return json.id as number;
  };
  const id = await run();
  const report = url + "/reports/" + id;
  assert.equal((await call("GET",report)).json.markdown,"summary");
  assert.equal((await call("GET",report+"/artifact?name=check.txt")).json,"evidence");
  assert.equal((await call("GET",report+"/artifact?name=../memory.md")).status,404);
  await run();
  const findings = (await call("GET","/api/workspace/findings")).json;
  assert.equal(findings.length,1);
  assert.equal(findings[0].count,2);
  const briefing = async (body: object) => (await call("POST", "/api/handoffs/manage-prompt", body)).json.prompt as string;
  const listed = `Finding #${findings[0].id} · job #${job.id} · last seen in run #${findings[0].lastRunId} · ${JSON.stringify(findings[0].title)}`;
  assert.ok((await briefing({ scope: "inbox" })).includes(listed), "Open in Pi on the Inbox covers findings");
  assert.ok(!(await briefing({ scope: "jobs" })).includes(listed));
  const decision = url + "/findings/" + findings[0].id;
  const target = store.createJob(jobInput({approveRuns:true}), null);
  const request = { action:"prepare", targetId:target.id, targetRevision:target.updatedAt,
    lastRunId:findings[0].lastRunId, reason:"Check upgrade behaviour" };
  assert.equal((await call("POST", decision, {...request, lastRunId:id})).status,409);
  const referral = await call("POST", decision, request);
  assert.equal(referral.status,200);
  const pending = store.getRun(referral.json.itemId);
  assert.equal(pending?.status,"awaiting_approval");
  assert.deepEqual(JSON.parse(pending!.payload!),{title:request.reason,finding:findings[0].id,ownerRequest:request.reason});
  assert.equal((await call("POST", decision, request)).status,409);
  assert.equal((await call("POST", report+"/pin", {pinned:true})).json.pinned,true);
  assert.equal((await call("POST",url+"/findings/"+findings[0].id,{action:"defer",reason:"physical check"})).status,200);
  assert.deepEqual((await call("GET","/api/workspace/findings")).json,[]);
  writeFileSync(path.join(root,"state","workspaces",String(job.id),"specification.md"),"unauthorised change");
  const next = runner.trigger(job, "manual", null, {pump:false});
  assert.ok("run" in next);
  const done = waitForFinish(runner,next.run.id);
  runner.pump();
  assert.match((await done).error ?? "",/approved revision/);
});

test("disabling a configured command keeps a memory boundary and never silently selects standalone mode", async (t) => {
  const { store, jobInput, call, runner } = await startApp(t);
  const command = 'test "${PI_JOBS_WORKSPACE+set}" = set && test "$PI_JOBS_MEMORY:$PI_JOBS_PROJECT_MEMORY" = off:none && test -z "${PI_JOBS_OUTPUT_DIR-}"';
  const job = store.createJob(jobInput({ kind: "command", baseRef: "", prompt: "", command }), null);
  const url = `/api/jobs/${job.id}/workspace`;
  for (const enabled of [true, false]) {
    const { revision } = (await call("GET", url)).json;
    assert.equal((await call("PATCH", url, { revision, enabled, projectMemory: "read" })).status, 200);
  }
  const result = runner.trigger(job, "manual", null, { pump: false });
  assert.ok("run" in result);
  const done = waitForFinish(runner, result.run.id);
  runner.pump();
  assert.equal((await done).status, "succeeded");
});

async function startApp(t: TestContext) {
  const ctx = setup();
  const config = { ...loadConfig({}), stateDir: path.join(ctx.root, "state"), uiDir: path.join(ctx.root, "no-ui"), repoRoots: [ctx.root] };
  const scheduler = new Scheduler(() => {});
  const chats = new ChatRunner({ store: ctx.store, stateDir: config.stateDir, killGraceMs: 500, repos: ctx.runner.repos });
  const server = createServer(createApp({ config, store: ctx.store, runner: ctx.runner, scheduler, chats }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const { secret } = ctx.store.createToken("test");
  t.after(async () => {
    scheduler.stop();
    server.close();
    await chats.shutdown();
    await ctx.cleanup();
  });

  const call = (method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const data = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
      const req = request(
        {
          host: "127.0.0.1",
          port,
          method,
          path: pathname,
          headers: {
            authorization: `Bearer ${secret}`,
            ...(data !== undefined && { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) }),
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => resolve({ status: res.statusCode!, json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text }));
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  return { ...ctx, call, scheduler, secret, chats, port };
}

test("job flows are opt-in, preserve checks, support the CLI, and keep paths tied to their run", async (t) => {
  const app = await startApp(t);
  const job = app.store.createJob(app.jobInput({ checkCommand: "npm test" }), null);
  const url = `/api/jobs/${job.id}`;
  const flow = { steps: [{ id: "find", label: "Find", next: [{ to: "report" }] }, { id: "report", label: "Report" }] };
  assert.equal((await app.call("GET", url + "/flow", undefined, { authorization: "" })).status, 401);
  assert.equal((await app.call("PATCH", url, { flow: { steps: [] } })).status, 400);
  const file = path.join(app.root, "flow.json");
  writeFileSync(file, JSON.stringify(flow));
  const cli = async (args: string[], local = false) => {
    const env = { PATH: process.env.PATH, HOME: app.root, PI_JOBS_STATE_DIR: path.join(app.root, "state"),
      ...(local ? { PI_JOBS_RUN_ID: "123" } : { PI_JOBS_URL: `http://127.0.0.1:${app.port}`, PI_JOBS_TOKEN: app.secret }) };
    const result = await promisify(execFile)(process.execPath, ["src/cli.ts", "job", ...args], { env });
    return result.stdout;
  };
  await cli(["update", String(job.id), "--flow-file", file]);
  const guided = (await app.call("PATCH", url, { name: "Renamed" })).json;
  assert.equal(guided.flow.steps[0].label, "Find");
  assert.equal(guided.checkCommand, "npm test");
  assert.equal((await app.call("PATCH", url, { flow: null, expectedUpdatedAt: "stale" })).status, 409);
  const run = app.store.createRun(job.id, "manual", "pi", null);
  const flowReport = { path: ["find", "report"], note: "Only the visible result" };
  app.store.updateRun(run.id, { status: "succeeded", flowSnapshot: guided.flow, structuredResult: { flowReport } });
  const history = (await app.call("GET", url + "/flow")).json;
  assert.equal(history.usage.reported, 1);
  assert.deepEqual(JSON.parse(await cli(["flow", String(job.id)])), history);
  assert.deepEqual(JSON.parse(await cli(["flow", String(job.id)], true)), history);
  const listed = (await app.call("GET", "/api/runs")).json[0];
  assert.deepEqual(listed.flowInfo, { last: "Report" });
  assert.equal(listed.flowSnapshot, undefined);
  assert.equal(listed.structuredResult?.flowReport, undefined);
  const handoff = (await app.call("GET", `/api/runs/${run.id}/handoff-prompt`)).json;
  assert.match(handoff.prompt, /Current job flow/);
  assert.match(handoff.prompt, /Find → Report/);
  app.chats.authenticateTurn = () => ({ chatId: 1, turnId: 1, readOnly: false });
  const auth = { authorization: "Bearer chat-fixture" };
  assert.equal((await app.call("PATCH", url, { flow: null }, auth)).status, 403);
  assert.equal((await app.call("POST", "/api/jobs", { name: "Another", repoPath: app.repo, prompt: "Go", flow }, auth)).status, 403);
  const exported = (await app.call("POST", "/api/jobs/export", { jobIds: [job.id] })).json.jobs[0];
  assert.deepEqual(exported.flow, guided.flow);
  const bulk = (op: object) => app.call("POST", "/api/jobs/bulk", op);
  const same = (await bulk({ action: "import", jobs: [{ ...exported, flow }], updateExisting: true })).json;
  assert.deepEqual(same.rows[0].changes, {});
  const blocked = (await bulk({ action: "edit", jobIds: [job.id], changes: { flow: null } })).json;
  assert.equal(blocked.rows[0].status, "error");
  const op = { action: "import", jobs: [{ ...exported, name: "Imported" }] };
  const preview = (await bulk(op)).json;
  assert.equal((await bulk({ ...op, revision: preview.revision })).json.applied, true);
  assert.deepEqual(app.store.listJobs().find((j) => j.name === "Imported")?.flow, guided.flow);
  await cli(["update", String(job.id), "--flow-file", "none"]);
  assert.equal(app.store.getJob(job.id)?.flow, null);
  assert.deepEqual((await app.call("GET", `/api/runs/${run.id}`)).json.flowSnapshot, guided.flow);
  assert.equal((await app.call("GET", url + "/flow")).json.runs[0].current, false);
});

test("feedback stays private, scoped to known pages, and requires a pi-jobs checkout", async (t) => {
  const app = await startApp(t);
  const url = "/api/feedback";
  const body = { message: "Run is stuck", page: "/runs/4", route: "triage" };
  assert.equal((await app.call("POST", url, body, { authorization: "" })).status, 401);
  for (const change of [{ message: " " }, { message: "a".repeat(4001) }, { page: "/runs/4?secret" }, { route: "start" }]) {
    assert.equal((await app.call("POST", url, { ...body, ...change })).status, 400);
  }
  assert.equal((await app.call("POST", url, { ...body, page: "/sessions" })).status, 409);
  assert.equal((await app.call("POST", url, { ...body, repoPath: app.repo })).status, 409);
  assert.equal(app.store.listJobs().length, 0);
});

test("feedback shares one approval job but gives each report its own triage or Pi handoff", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("noop");
  git(app.repo, "config", "protocol.https.allow", "never");
  git(app.repo, "remote", "add", "origin", "https://github.com/GeorgeTheo99/pi-jobs.git");
  const other = app.store.createJob(app.jobInput({ name: "pi-jobs feedback" }), null);
  const url = "/api/feedback";
  const body = { message: "The job vanished", page: "/jobs/1", route: "pi", jobId: other.id, token: "not context" };
  const [pi, triage] = await Promise.all([
    app.call("POST", url, body),
    app.call("POST", url, { ...body, page: "/runs/20", route: "triage" }),
  ]);
  for (const response of [pi, triage]) assert.equal(response.status, 200, JSON.stringify(response.json));
  const manual = app.store.getRun(pi.json.runId)!;
  const pending = app.store.getRun(triage.json.runId)!;
  assert.notEqual(manual.itemId, pending.itemId);
  assert.notEqual(manual.jobId, other.id);
  assert.equal(manual.jobId, pending.jobId);
  const job = app.store.getJob(manual.jobId)!;
  assert.equal(job.repoPath, app.repo);
  assert.equal(job.autoRelease, false);
  assert.equal(job.checkCommand, "npm run check");
  assert.equal((await app.call("GET", `/api/jobs/${job.id}`)).json.feedback, true);
  assert.equal(manual.trigger, "feedback");
  assert.equal(manual.status, "awaiting_approval");
  assert.equal(app.store.itemRuns(manual.itemId).length, 1);
  const health = (await app.call("GET", "/api/health")).json;
  assert.deepEqual(JSON.parse(manual.payload!), {
    message: body.message, page: body.page, version: health.version, revision: health.revision,
  });
  const proposal = app.store.itemRuns(pending.itemId).find((run) => run.mode === "propose")!;
  const done = await waitForFinish(app.runner, proposal.id);
  assert.equal(done.status, "succeeded", done.error ?? "");
  assert.equal(done.branch, null);
  assert.equal(app.store.getRun(pending.id)!.status, "awaiting_approval");
  const preview = await app.call("GET", `/api/runs/${manual.id}/handoff-prompt`);
  assert.equal(preview.status, 200);
  assert.match(preview.json.prompt, /The job vanished/);
  app.store.updateJob(job.id, { ...job, approveRuns: false }, null);
  assert.equal((await app.call("POST", url, body)).status, 409);
});

test("updates require authentication and refuse arbitrary revisions or URLs", async (t) => {
  const app = await startApp(t);
  const status = await app.call("GET", "/api/update");
  assert.equal(status.json.phase, "idle");
  assert.equal(status.json.installed, status.json.running);
  for (const [method, path] of [["POST", "/api/update/check"], ["POST", "/api/update"], ["GET", "/api/update"]] as const) {
    assert.equal((await app.call(method, path, {}, { authorization: "" })).status, 401);
  }
  const response = await app.call("POST", "/api/update", { revision: "a".repeat(40), url: "file:///tmp/unknown" });
  assert.equal(response.status, 409);
  assert.match(response.json.error, /Check for updates/);
});

test("jobs can be created, listed, updated and deleted", async (t) => {
  const app = await startApp(t);
  const created = await app.call("POST", "/api/jobs", {
    name: "Gateway models",
    repoPath: app.repo,
    baseRef: "main",
    prompt: "Check for new models",
    schedule: "0 6 * * *",
    webhookEnabled: true,
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.effectiveAgent, "pi");
  assert.ok(created.json.nextRunAt);
  assert.match(created.json.webhookToken, /^[\w-]{32}$/);
  assert.equal(created.json.catchUp, true, "catch-up is on by default");
  assert.equal(created.json.retries, 2, "failed runs retry twice by default");

  const list = await app.call("GET", "/api/jobs");
  assert.equal(list.json.length, 1);

  const updated = await app.call("PUT", `/api/jobs/${created.json.id}`, {
    ...created.json,
    agent: "codex",
    enabled: false,
    catchUp: false,
    retries: 0,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.json));
  assert.equal(updated.json.effectiveAgent, "codex");
  assert.equal(updated.json.catchUp, false);
  assert.equal(updated.json.retries, 0);
  const { catchUp: _catchUp, retries: _retries, ...older } = updated.json;
  const fromOlderClient = await app.call("PUT", `/api/jobs/${created.json.id}`, older);
  assert.equal(fromOlderClient.json.catchUp, false, "clients that don't send catch-up keep it");
  assert.equal(fromOlderClient.json.retries, 0);
  assert.equal(updated.json.nextRunAt, null, "paused jobs are unscheduled");
  assert.equal(updated.json.webhookToken, created.json.webhookToken, "the token survives edits");

  const deleted = await app.call("DELETE", `/api/jobs/${created.json.id}`, {});
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  assert.equal((await app.call("GET", `/api/jobs/${created.json.id}`)).status, 404);
});

test("job descriptions survive partial updates without changing the executable prompt", async (t) => {
  const app = await startApp(t);
  const created = await app.call("POST", "/api/jobs", {
    name: "Reports", repoPath: app.repo, baseRef: "main", prompt: "Inspect reports", description: "  Screens support tickets.  ",
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const path = `/api/jobs/${created.json.id}`;
  assert.equal(created.json.description, "Screens support tickets.");
  assert.equal((await app.call("GET", "/api/jobs")).json[0].description, created.json.description);
  assert.equal((await app.call("PUT", path, { name: "Renamed" })).json.description, created.json.description);
  const changed = await app.call("PATCH", path, { description: "Flags duplicates." });
  assert.equal(changed.json.description, "Flags duplicates.");
  assert.equal(changed.json.prompt, "Inspect reports");
  for (const description of [123, "x".repeat(1001)]) {
    const invalid = await app.call("PATCH", path, { description });
    assert.equal(invalid.status, 400);
    assert.ok(invalid.json.fields.description);
  }
  assert.equal((await app.call("PATCH", path, { description: "" })).json.description, null);
});

test("job validation reports each bad field", async (t) => {
  const app = await startApp(t);
  const res = await app.call("POST", "/api/jobs", {
    name: "",
    repoPath: "/definitely/not/here",
    prompt: "",
    agent: "gpt",
    schedule: "every tuesday",
    timeoutMinutes: 0,
    retries: 9,
  });
  assert.equal(res.status, 400);
  assert.deepEqual(Object.keys(res.json.fields).sort(), [
    "agent",
    "name",
    "prompt",
    "repoPath",
    "retries",
    "schedule",
    "timeoutMinutes",
  ]);

  const badRef = await app.call("POST", "/api/jobs", { name: "x", repoPath: app.repo, baseRef: "nope", prompt: "y" });
  assert.deepEqual(Object.keys(badRef.json.fields), ["baseRef"]);
});

test("webhooks need the job's token and pass the payload to the run", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("noop");
  const job = (await app.call("POST", "/api/jobs", { name: "Bugs", repoPath: app.repo, prompt: "Fix: {{payload}}", webhookEnabled: true })).json;

  assert.equal((await app.call("POST", `/api/hooks/${job.id}`, "{}", { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await app.call("POST", `/api/hooks/${job.id}`, "{}", { authorization: "" })).status, 401);

  const finished = new Promise<Run>((resolve) => app.runner.once("finished", resolve));
  const res = await app.call("POST", `/api/hooks/${job.id}`, '{"title":"Crash on save"}', {
    authorization: `Bearer ${job.webhookToken}`,
    "content-type": "text/plain",
  });
  assert.equal(res.status, 202);
  assert.equal(res.json.trigger, "webhook");
  assert.match(res.json.payload, /"title": "Crash on save"/);
  assert.equal((await finished).status, "succeeded");

  const viaQuery = await app.call("POST", `/api/hooks/${job.id}?token=${job.webhookToken}`, "plain text bug", { authorization: "" });
  assert.equal(viaQuery.status, 202);
  await waitForFinish(app.runner, viaQuery.json.id);
});

test("ids are never reused and deleting a job removes its run logs", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("noop");
  const create = async () => (await app.call("POST", "/api/jobs", { name: "Temp", repoPath: app.repo, prompt: "x" })).json;
  const job = await create();
  const run = (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json;
  await waitForFinish(app.runner, run.id);
  assert.ok(existsSync(app.runner.logPath(run.id)));
  assert.equal((await app.call("DELETE", `/api/jobs/${job.id}`, {})).status, 200);
  assert.equal(existsSync(app.runner.logPath(run.id)), false);

  const next = await create();
  assert.ok(next.id > job.id);
  const nextRun = (await app.call("POST", `/api/jobs/${next.id}/run`, {})).json;
  assert.ok(nextRun.id > run.id);
  await waitForFinish(app.runner, nextRun.id);
});

test("manual runs, run listing, logs and cancel", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("sleep");
  const job = (await app.call("POST", "/api/jobs", { name: "Slow", repoPath: app.repo, prompt: "wait" })).json;
  const run = (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json;
  assert.equal(run.status, "running");
  assert.equal((await app.call("GET", `/api/runs?jobId=${job.id}`)).json.length, 1);

  const finished = waitForFinish(app.runner, run.id);
  assert.equal((await app.call("POST", `/api/runs/${run.id}/cancel`, {})).status, 200);
  await finished;
  const log = (await app.call("GET", `/api/runs/${run.id}/log?offset=0`)).json;
  assert.match(log.text, /Finished: canceled/);
  assert.equal(log.done, true);
  const tail = (await app.call("GET", `/api/runs/${run.id}/log?offset=${log.offset}`)).json;
  assert.equal(tail.text, "");
});

test("settings validate commands and report availability", async (t) => {
  const app = await startApp(t);
  const settings = (await app.call("GET", "/api/settings")).json;
  assert.equal(settings.defaultAgent, "pi");
  assert.equal(settings.agentInfo.length, 3);

  const bad = await app.call("PUT", "/api/settings", { ...settings, agents: { ...settings.agents, pi: { command: "" } }, maxConcurrent: 0 });
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.json.fields).sort(), ["agents.pi", "maxConcurrent"]);

  const good = await app.call("PUT", "/api/settings", { ...settings, defaultAgent: "claude", agents: { ...settings.agents, codex: { command: "/bin/echo {prompt}" } } });
  assert.equal(good.status, 200);
  assert.equal(good.json.defaultAgent, "claude");
  assert.equal(good.json.agentInfo.find((a: { id: string }) => a.id === "codex").executable, "/bin/echo");

  // Another Pi launcher, added by name, can be the default and a job's agent; it can't be removed while a job uses it.
  const added = await app.call("PUT", "/api/settings", {
    ...good.json,
    defaultAgent: "pi-claude",
    agents: { ...good.json.agents, "pi-claude": { command: "/bin/echo --model x {prompt}" } },
  });
  assert.equal(added.status, 200, JSON.stringify(added.json));
  assert.deepEqual(Object.keys(added.json.agents), ["pi", "claude", "codex", "pi-claude"]);
  const info = added.json.agentInfo.find((a: { id: string }) => a.id === "pi-claude");
  assert.deepEqual([info.label, info.builtin, info.preset], ["pi-claude", false, null]);
  const badName = await app.call("PUT", "/api/settings", { ...added.json, agents: { ...added.json.agents, "Bad Name": { command: "pi" } } });
  assert.deepEqual(Object.keys(badName.json.fields), ["agents.Bad Name"]);
  const job = await app.call("POST", "/api/jobs", { name: "j", repoPath: app.repo, baseRef: "main", prompt: "p", agent: "pi-claude" });
  assert.equal(job.status, 201, JSON.stringify(job.json));
  assert.equal(job.json.agent, "pi-claude");
  const unknown = await app.call("POST", "/api/jobs", { name: "j", repoPath: app.repo, baseRef: "main", prompt: "p", agent: "nope" });
  assert.equal(unknown.json.fields.agent, 'Choose one of pi, claude, codex, pi-claude, "pi:<model alias>", or the default');
  const { "pi-claude": _removed, ...builtins } = added.json.agents;
  const inUse = await app.call("PUT", "/api/settings", { ...added.json, defaultAgent: "pi", agents: builtins });
  assert.equal(inUse.status, 400);
  assert.match(inUse.json.fields["agents.pi-claude"], /Job #\d+ "j" uses this agent/);
  await app.call("PUT", `/api/jobs/${job.json.id}`, { ...job.json, agent: null });
  const removed = await app.call("PUT", "/api/settings", { ...added.json, defaultAgent: "pi", agents: builtins });
  assert.equal(removed.status, 200);
  assert.deepEqual(Object.keys(removed.json.agents), ["pi", "claude", "codex"]);
});

test("retired ship/promote fields report migration guidance while empty shipCommand stays backward-compatible; autoRelease needs release instructions, check and verify", async (t) => {
  const app = await startApp(t);
  const base = { name: "j", repoPath: app.repo, baseRef: "main", prompt: "p" };
  const retiredShip = await app.call("POST", "/api/jobs", { ...base, shipCommand: "scripts/ship.sh" });
  assert.equal(retiredShip.status, 400);
  assert.match(retiredShip.json.fields.shipCommand, /releaseInstructions instead of shipCommand/);
  const retiredPromote = await app.call("POST", "/api/jobs", { ...base, releaseInstructions: "Stage it", promoteInstructions: "Promote it", promoteVerifyCommand: "true" });
  assert.equal(retiredPromote.status, 400);
  assert.match(retiredPromote.json.fields.promoteInstructions, /retired/);
  assert.match(retiredPromote.json.fields.promoteVerifyCommand, /retired/);
  const compatEmpty = await app.call("POST", "/api/jobs", { ...base, name: "compat", shipCommand: "" });
  assert.equal(compatEmpty.status, 201, "API v1 clients sending empty shipCommand still succeed");
  const missingVerify = await app.call("POST", "/api/jobs", { ...base, autoReverify: true });
  assert.match(missingVerify.json.fields.autoReverify, /Add a verify command/);
  const lonely = await app.call("POST", "/api/jobs", { ...base, autoRelease: true });
  assert.match(lonely.json.fields.autoRelease, /Add release instructions first/);
  const unchecked = await app.call("POST", "/api/jobs", { ...base, releaseInstructions: "Release it", autoRelease: true });
  assert.match(unchecked.json.fields.autoRelease, /Add a check command first/);
  const unverified = await app.call("POST", "/api/jobs", { ...base, releaseInstructions: "Release it", autoRelease: true, checkCommand: "true" });
  assert.match(unverified.json.fields.autoRelease, /Add a verify command first/);
  const verifyAlone = await app.call("POST", "/api/jobs", { ...base, verifyCommand: "true" });
  assert.match(verifyAlone.json.fields.verifyCommand, /Add release instructions first/);
  const job = await app.call("POST", "/api/jobs", { ...base, releaseInstructions: "Release it", autoRelease: true, checkCommand: "true", verifyCommand: "curl -f localhost" });
  assert.equal(job.status, 201, JSON.stringify(job.json));
  assert.equal(job.json.autoReverify, false);
  const optedIn = await app.call("PATCH", `/api/jobs/${job.json.id}`, { autoReverify: true });
  assert.equal(optedIn.json.autoReverify, true);
  assert.deepEqual([job.json.releaseInstructions, job.json.autoRelease, job.json.verifyCommand], ["Release it", true, "curl -f localhost"]);
  // Older clients leave new fields out, and their updates keep them.
  const { releaseInstructions: _r, autoRelease: _a, autoReverify: _ar, verifyCommand: _v, ...older } = job.json;
  const kept = await app.call("PUT", `/api/jobs/${job.json.id}`, older);
  assert.equal(kept.json.autoReverify, true);
  assert.deepEqual([kept.json.releaseInstructions, kept.json.autoRelease, kept.json.verifyCommand], ["Release it", true, "curl -f localhost"]);
  // PATCH (and PUT) change only the fields sent: the check command survives a rename.
  const renamed = await app.call("PATCH", `/api/jobs/${job.json.id}`, { name: "renamed" });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
  assert.deepEqual([renamed.json.name, renamed.json.checkCommand, renamed.json.enabled, renamed.json.timeoutMinutes], ["renamed", "true", true, 30]);
  const paused = await app.call("PATCH", `/api/jobs/${job.json.id}`, { enabled: false });
  assert.deepEqual([paused.json.enabled, paused.json.name], [false, "renamed"]);
  // A job saved before automatic releases needed a check can still be paused; turning it on again asks for one.
  app.store.updateJob(job.json.id, { ...app.store.getJob(job.json.id)!, checkCommand: null }, null);
  assert.equal((await app.call("PATCH", `/api/jobs/${job.json.id}`, { enabled: true })).status, 200);
  assert.equal((await app.call("PATCH", `/api/jobs/${job.json.id}`, { autoRelease: true })).status, 400);
});

test("requests from other hosts, cross-origin writes and form posts are rejected", async (t) => {
  const app = await startApp(t);
  assert.equal((await app.call("GET", "/api/jobs", undefined, { host: "evil.example" })).status, 403);
  assert.equal((await app.call("POST", "/api/jobs", {}, { origin: "http://evil.example" })).status, 403);
  assert.equal((await app.call("POST", "/api/jobs", "name=x", { "content-type": "application/x-www-form-urlencoded" })).status, 415);
  assert.equal((await app.call("GET", "/")).status, 503, "UI missing is reported, not crashed");
  assert.equal((await app.call("POST", "/api/jobs", {}, { origin: "null" })).status, 403);
  assert.equal((await app.call("GET", "/%E0%A4%A")).status, 400);
  assert.equal((await app.call("GET", "/api/runs?limit=abc")).status, 400);
  assert.equal((await app.call("GET", "/api/runs?jobId=1.5")).status, 400);
});

test("index.html gets a <base href> from a valid proxy prefix; health answers any host", async (t) => {
  const app = await startApp(t);
  const uiDir = path.join(app.root, "no-ui");
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(path.join(uiDir, "index.html"), '<head><base href="/" /></head>');
  const page = async (headers: Record<string, string>) => (await app.call("GET", "/jobs/3", undefined, headers)).json;
  assert.match(await page({}), /<base href="\/" \/>/);
  assert.match(await page({ "x-forwarded-prefix": "/pi-jobs" }), /<base href="\/pi-jobs\/" \/>/);
  assert.match(await page({ "x-forwarded-prefix": '/x"><script>' }), /<base href="\/" \/>/);
  assert.equal((await app.call("GET", "/api/health", undefined, { host: "192.168.1.8" })).status, 200);
  assert.equal((await app.call("GET", "/api/jobs", undefined, { host: "192.168.1.8" })).status, 403);
});

test("schedule preview", async (t) => {
  const app = await startApp(t);
  const ok = (await app.call("GET", `/api/schedule-preview?expression=${encodeURIComponent("0 9 * * 1-5")}`)).json;
  assert.equal(ok.valid, true);
  assert.equal(ok.next.length, 3);
  assert.equal(typeof ok.timeZone, "string");
  assert.ok(ok.timeZone.length > 0);
  const bad = (await app.call("GET", "/api/schedule-preview?expression=nope")).json;
  assert.equal(bad.valid, false);
});

test("the API requires a token; health and the UI shell do not", async (t) => {
  const app = await startApp(t);
  assert.equal((await app.call("GET", "/api/jobs", undefined, { authorization: "" })).status, 401);
  assert.equal((await app.call("GET", "/api/jobs", undefined, { authorization: "Bearer pjt_wrong" })).status, 401);
  const health = await app.call("GET", "/api/health", undefined, { authorization: "" });
  assert.equal(health.status, 200);
  assert.equal(health.json.apiVersion, 1);
  assert.match(health.json.version, /^\d+\.\d+\.\d+$/);
  assert.equal((await app.call("GET", "/jobs/1", undefined, { authorization: "" })).status, 503, "static shell, no auth");
  assert.equal((await app.call("GET", "/api/session")).json.token.name, "test");
});

test("tokens can be created, listed and revoked", async (t) => {
  const app = await startApp(t);
  const created = await app.call("POST", "/api/tokens", { name: "laptop" });
  assert.equal(created.status, 201);
  assert.match(created.json.secret, /^pjt_[\w-]{43}$/);
  assert.equal((await app.call("POST", "/api/tokens", { name: "laptop" })).status, 409);
  assert.equal((await app.call("POST", "/api/tokens", { name: "" })).status, 400);

  const chosen = `pjt_${"chosen-by-owner_".repeat(2)}`;
  const own = await app.call("POST", "/api/tokens", { name: "admin", token: chosen });
  assert.equal(own.status, 201, JSON.stringify(own.json));
  assert.equal(own.json.secret, chosen);
  assert.equal((await app.call("GET", "/api/jobs", undefined, { authorization: `Bearer ${chosen}` })).status, 200);
  const reused = await app.call("POST", "/api/tokens", { name: "other", token: chosen });
  assert.equal(reused.status, 409);
  assert.deepEqual(Object.keys(reused.json.fields), ["token"]);
  const password = await app.call("POST", "/api/tokens", { name: "me", token: "password" });
  assert.equal(password.status, 201, "any password works, however weak");
  assert.equal((await app.call("GET", "/api/jobs", undefined, { authorization: "Bearer password" })).status, 200);
  const spaced = "correct horse ~!@#$%^&*()";
  assert.equal((await app.call("POST", "/api/tokens", { name: "phrase", token: spaced })).status, 201);
  assert.equal((await app.call("GET", "/api/jobs", undefined, { authorization: `Bearer ${spaced}` })).status, 200);
  for (const bad of [" password", "password ", "pass\nword", "pässword", "x".repeat(201)]) {
    const res = await app.call("POST", "/api/tokens", { name: "bad", token: bad });
    assert.equal(res.status, 400, bad);
    assert.deepEqual(Object.keys(res.json.fields), ["token"]);
  }
  const list = (await app.call("GET", "/api/tokens")).json;
  assert.deepEqual(list.map((x: { name: string }) => x.name), ["test", "laptop", "admin", "me", "phrase"]);
  assert.ok(!JSON.stringify(list).includes(created.json.secret), "secrets are never listed");
  assert.ok(!JSON.stringify(list).includes(chosen), "chosen secrets are never listed");
  const auth = { authorization: `Bearer ${created.json.secret}` };
  assert.equal((await app.call("GET", "/api/jobs", undefined, auth)).status, 200);
  assert.equal((await app.call("DELETE", `/api/tokens/${created.json.token.id}`, {})).status, 200);
  assert.equal((await app.call("GET", "/api/jobs", undefined, auth)).status, 401);
});

test("log tail returns the end of the log", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("noop");
  const job = (await app.call("POST", "/api/jobs", { name: "Tail", repoPath: app.repo, prompt: "x" })).json;
  const run = (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json;
  await waitForFinish(app.runner, run.id);
  const full = (await app.call("GET", `/api/runs/${run.id}/log?offset=0`)).json;
  const tail = (await app.call("GET", `/api/runs/${run.id}/log?tail=40`)).json;
  assert.ok(full.text.endsWith(tail.text));
  assert.ok(tail.text.length <= 40 && tail.text.includes("Finished: succeeded"));
});

test("repos resolve by remote URL", async (t) => {
  const app = await startApp(t);
  git(app.repo, "remote", "add", "origin", "/srv/repos/demo.git");
  const resolve = (body: unknown) => app.call("POST", "/api/repos/resolve", body);
  const found = await resolve({ remotes: ["me@server:/srv/repos/demo.git"] });
  assert.equal(found.status, 200, JSON.stringify(found.json));
  assert.equal(found.json.path, app.repo);
  assert.equal((await resolve({ remotes: ["https://github.com/someone/else.git"] })).status, 404);
  assert.equal((await resolve({ remotes: [] })).status, 400);
});

test("watch jobs: check now, approval, and updates from older clients keep the watch", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("noop");
  const plain = (await app.call("POST", "/api/jobs", { name: "Plain", repoPath: app.repo, prompt: "x" })).json;
  assert.equal(plain.watchCommand, null);
  assert.equal(plain.approveRuns, false);
  assert.equal((await app.call("POST", `/api/jobs/${plain.id}/watch`, {})).status, 409);

  const job = (await app.call("POST", "/api/jobs", {
    name: "Triage", repoPath: app.repo, prompt: "Triage {{payload}}", watchCommand: `echo '{"id":"r1"}'`, approveRuns: true,
  })).json;
  assert.deepEqual([job.watchCommand, job.approveRuns, job.watchCheckedAt], [`echo '{"id":"r1"}'`, true, null]);

  const checked = await app.call("POST", `/api/jobs/${job.id}/watch`, {});
  assert.equal(checked.status, 200);
  assert.equal(checked.json.runs.length, 1);
  const waiting = checked.json.runs[0];
  assert.deepEqual([waiting.status, waiting.trigger], ["awaiting_approval", "watch"]);
  assert.equal((await app.call("POST", `/api/jobs/${job.id}/watch`, {})).json.seen, 1);
  assert.equal((await app.call("DELETE", `/api/jobs/${job.id}`, {})).status, 409, "a waiting run blocks deletion");

  assert.equal((await app.call("POST", "/api/runs/99999/approve", {})).status, 404);
  const paused = (await app.call("PUT", `/api/jobs/${job.id}`, { ...job, enabled: false })).json;
  assert.equal(paused.enabled, false);
  const refused = await app.call("POST", `/api/runs/${waiting.id}/approve`, {});
  assert.deepEqual([refused.status, refused.json.error], [409, "Job is paused; resume it to approve its runs"]);
  await app.call("PUT", `/api/jobs/${job.id}`, { ...job, enabled: true });
  const approved = await app.call("POST", `/api/runs/${waiting.id}/approve`, {});
  assert.equal(approved.status, 200);
  assert.notEqual(approved.json.status, "awaiting_approval");
  await waitForFinish(app.runner, waiting.id);
  assert.equal((await app.call("POST", `/api/runs/${waiting.id}/approve`, {})).status, 409);

  // pi-shared's jobs tools from before watch commands send neither field.
  const { watchCommand: _watch, approveRuns: _approve, ...older } = job;
  const updated = (await app.call("PUT", `/api/jobs/${job.id}`, { ...older, name: "Triage 2" })).json;
  assert.deepEqual([updated.name, updated.watchCommand, updated.approveRuns], ["Triage 2", `echo '{"id":"r1"}'`, true]);
  const cleared = (await app.call("PUT", `/api/jobs/${job.id}`, { ...older, watchCommand: "", approveRuns: false })).json;
  assert.deepEqual([cleared.watchCommand, cleared.approveRuns], [null, false]);

  const tooLong = await app.call("POST", "/api/jobs", { name: "Long", repoPath: app.repo, prompt: "x", watchCommand: "x".repeat(4001) });
  assert.equal(tooLong.status, 400);
  assert.ok(tooLong.json.fields.watchCommand);
});

test("follow-ups need a finished run and instructions", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("sleep");
  const job = (await app.call("POST", "/api/jobs", { name: "Slow", repoPath: app.repo, prompt: "wait" })).json;
  const run = (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json;
  assert.equal((await app.call("POST", `/api/runs/${run.id}/follow-up`, { instructions: "More" })).status, 409);
  const finished = waitForFinish(app.runner, run.id);
  await app.call("POST", `/api/runs/${run.id}/cancel`, {});
  await finished;

  const empty = await app.call("POST", `/api/runs/${run.id}/follow-up`, { instructions: "  " });
  assert.equal(empty.status, 400);
  assert.ok(empty.json.fields.instructions);
  assert.equal((await app.call("POST", "/api/runs/999/follow-up", { instructions: "More" })).status, 404);

  app.useFakeAgent("noop");
  const followUp = await app.call("POST", `/api/runs/${run.id}/follow-up`, { instructions: " Finish it " });
  assert.equal(followUp.status, 200);
  assert.equal(followUp.json.followUpOf, run.id);
  assert.equal(followUp.json.instructions, "Finish it");
  await waitForFinish(app.runner, followUp.json.id);
});

test("run views carry a summary headline and merge state; changes are served per run", async (t) => {
  const { summaryHeadline } = await import("../src/report.ts");
  assert.equal(summaryHeadline("\n**HS-1: feature idea, needs the owner's decision.**\n- more"), "HS-1: feature idea, needs the owner's decision.");
  assert.equal(summaryHeadline("## Done\nx"), "Done");
  assert.equal(summaryHeadline(""), null);
  const { summaryVerdict } = await import("../src/report.ts");
  assert.equal(summaryVerdict("**HS-1**\n- **Verdict:** can't reproduce\n- x"), "- **Verdict:** can't reproduce");
  assert.equal(summaryVerdict("no verdict here"), null);

  const app = await startApp(t);
  app.useFakeAgent("commit");
  const job = (await app.call("POST", "/api/jobs", { name: "Edit", repoPath: app.repo, prompt: "go" })).json;
  const started = (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json;
  await waitForFinish(app.runner, started.id);
  const run = (await app.call("GET", `/api/runs/${started.id}`)).json;
  assert.match(run.summaryHeadline, /^fake agent \(commit\)/);
  assert.equal(run.merged, false);
  const [listed] = (await app.call("GET", "/api/runs")).json;
  assert.equal(listed.summary, undefined, "lists leave out the full report");
  assert.equal(listed.summaryHeadline, run.summaryHeadline);
  const changes = (await app.call("GET", `/api/runs/${started.id}/changes`)).json;
  assert.deepEqual(changes.files.map((f: { path: string }) => f.path), ["committed.txt"]);

  app.useFakeAgent("noop");
  const empty = (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json;
  await waitForFinish(app.runner, empty.id);
  assert.equal((await app.call("GET", `/api/runs/${empty.id}/changes`)).status, 404);
});

test("runs can be marked replied and closed once finished; all watches can be checked at once", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("sleep");
  const job = (await app.call("POST", "/api/jobs", { name: "Slow", repoPath: app.repo, prompt: "wait" })).json;
  const run = (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json;
  assert.equal((await app.call("POST", `/api/runs/${run.id}/closed`, { value: true })).status, 409);
  const finished = waitForFinish(app.runner, run.id);
  await app.call("POST", `/api/runs/${run.id}/cancel`, {});
  await finished;

  assert.equal((await app.call("POST", `/api/runs/${run.id}/replied`, {})).status, 400);
  const replied = (await app.call("POST", `/api/runs/${run.id}/replied`, { value: true })).json;
  assert.ok(replied.repliedAt);
  const closed = (await app.call("POST", `/api/runs/${run.id}/closed`, { value: true })).json;
  assert.ok(closed.closedAt);
  assert.equal((await app.call("POST", `/api/runs/${run.id}/closed`, { value: false })).json.closedAt, null);

  await app.call("POST", "/api/jobs", {
    name: "Inbox",
    repoPath: app.repo,
    prompt: "triage",
    watchCommand: `echo '{"id": "a"}'`,
    approveRuns: true,
  });
  const checks = (await app.call("POST", "/api/watches/check", {})).json;
  assert.equal(checks.length, 1);
  assert.equal(checks[0].started, 1);
  assert.equal(checks[0].error, null);
});

test("follow-ups take a mode; a run's thread lists its item's runs with their reports", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("noop");
  const job = (await app.call("POST", "/api/jobs", { name: "Thread", repoPath: app.repo, prompt: "go" })).json;
  const root = (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json;
  await waitForFinish(app.runner, root.id);
  const bad = await app.call("POST", `/api/runs/${root.id}/follow-up`, { instructions: "Why?", mode: "chat" });
  assert.equal(bad.status, 400);
  assert.ok(bad.json.fields.mode);
  const ask = (await app.call("POST", `/api/runs/${root.id}/follow-up`, { instructions: "Why?", mode: "ask" })).json;
  assert.equal(ask.mode, "ask");
  assert.equal(ask.itemId, root.id);
  await waitForFinish(app.runner, ask.id);
  const thread = (await app.call("GET", `/api/runs/${ask.id}/thread`)).json;
  assert.deepEqual(thread.map((r: Run) => r.id), [root.id, ask.id]);
  assert.match(thread[1].summary, /fake agent \(noop\)/);
  assert.equal(typeof thread[0].merged, "boolean");
  assert.equal((await app.call("GET", "/api/runs/999/thread")).status, 404);
});

test("release endpoints: /ship alias works for releaseInstructions jobs, refuses non-releasable runs, and deleting a watch job cleans its watch worktree", async (t) => {
  const app = await startApp(t);
  const remote = path.join(app.root, "remote.git");
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "-q", "--bare", "-b", "main");
  git(app.repo, "remote", "add", "origin", remote);
  git(app.repo, "push", "-q", "origin", "main");

  app.useFakeAgent("commit");
  const created = await app.call("POST", "/api/jobs", {
    name: "Release",
    repoPath: app.repo,
    baseRef: "main",
    prompt: "go",
    releaseInstructions: "  Release it  ",
    watchCommand: `echo '{"id":"w1"}'`,
    approveRuns: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.releaseInstructions, "Release it");

  // Running watch creates the detached watch checkout under worktrees/job-<id>/watch.
  const watched = await app.call("POST", `/api/jobs/${created.json.id}/watch`, {});
  assert.equal(watched.status, 200);
  await app.call("POST", `/api/runs/${watched.json.runs[0].id}/cancel`, {});
  assert.equal(existsSync(path.join(app.runner.worktreeDir, `job-${created.json.id}`, "watch")), true);

  app.useFakeAgent("sleep");
  const running = (await app.call("POST", `/api/jobs/${created.json.id}/run`, { payload: "{}" })).json;
  assert.equal((await app.call("POST", `/api/runs/${running.id}/ship`, {})).status, 409, "not while the item is running");
  const cancelDone = waitForFinish(app.runner, running.id);
  await app.call("POST", `/api/runs/${running.id}/cancel`, {});
  await cancelDone;

  app.useFakeAgent("commit");
  const run = (await app.call("POST", `/api/jobs/${created.json.id}/run`, { payload: "{}" })).json;
  await waitForFinish(app.runner, run.id);
  assert.equal((await app.call("POST", "/api/runs/999/ship", {})).status, 404);
  app.useFakeAgent("rebase-release");
  const shipped = await app.call("POST", `/api/runs/${run.id}/ship`, {});
  assert.equal(shipped.status, 200, JSON.stringify(shipped.json));
  assert.equal(shipped.json.mode, "release");
  assert.equal((await waitForFinish(app.runner, shipped.json.id)).status, "succeeded");

  const cleared = await app.call("PUT", `/api/jobs/${created.json.id}`, { ...created.json, releaseInstructions: "" });
  assert.equal(cleared.json.releaseInstructions, null);
  const refused = await app.call("POST", `/api/runs/${run.id}/ship`, {});
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /no release instructions/);

  assert.equal((await app.call("DELETE", `/api/jobs/${created.json.id}`, {})).status, 200);
  assert.equal(existsSync(path.join(app.runner.worktreeDir, `job-${created.json.id}`)), false, "watch worktree cleaned on job delete");
});

test("items, release previews (including touchedHooks) and pinned releases through the API; who started a run is recorded", async (t) => {
  const app = await startApp(t);
  const remote = path.join(app.root, "remote.git");
  mkdirSync(remote, { recursive: true });
  git(remote, "init", "-q", "--bare", "-b", "main");
  git(app.repo, "remote", "add", "origin", remote);
  git(app.repo, "push", "-q", "origin", "main");

  app.useFakeAgent("commit");
  const job = (
    await app.call("POST", "/api/jobs", {
      name: "Fixes",
      repoPath: app.repo,
      baseRef: "main",
      prompt: "go",
      checkCommand: "test -f committed.txt",
      releaseInstructions: "Release it",
    })
  ).json;
  const started = await app.call("POST", `/api/jobs/${job.id}/run`, {});
  assert.equal(started.json.requestedBy, "test", "Run now records the token");
  const run = await waitForFinish(app.runner, started.json.id);

  const items = (await app.call("GET", `/api/items?jobId=${job.id}`)).json;
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].state, items[0].canRelease, items[0].withChangesId, items[0].runs[0].summary], ["review", true, run.id, undefined]);
  assert.equal((await app.call("GET", "/api/items?waiting=1")).json.length, 1, "work to review waits on the owner");
  const item = (await app.call("GET", `/api/runs/${run.id}/item`)).json;
  assert.equal(typeof item.runs[0].summary, "string", "an item's page gets the reports");

  const preview = (await app.call("GET", `/api/runs/${run.id}/release-preview`)).json;
  assert.deepEqual(
    [preview.head, preview.ahead, preview.behind, preview.conflicts, preview.files, preview.instructions, preview.touchedHooks],
    [run.headCommit, 1, 0, false, 1, "Release it", ["committed.txt"]],
  );
  const differentAgent = await app.call("POST", `/api/runs/${run.id}/release`, { expectedHead: preview.head, expectedReleaseAgent: "other" });
  assert.equal(differentAgent.status, 409);
  const moved = await app.call("POST", `/api/runs/${run.id}/release`, { expectedHead: "0".repeat(40) });
  assert.equal(moved.status, 409);
  assert.match(moved.json.error, /changed since you reviewed it/);
  assert.equal((await app.call("POST", `/api/runs/${run.id}/release`, { expectedHead: "abc" })).status, 400);
  app.useFakeAgent("rebase-release");
  const release = await app.call("POST", `/api/runs/${run.id}/release`, { expectedHead: run.headCommit });
  assert.equal(release.status, 200, JSON.stringify(release.json));
  assert.deepEqual([release.json.mode, release.json.requestedBy], ["release", "test"]);
  await waitForFinish(app.runner, release.json.id);
  const after = (await app.call("GET", `/api/runs/${run.id}/item`)).json;
  assert.equal(after.state, "released");
  assert.equal((await app.call("GET", "/api/items?waiting=1")).json.length, 0);
});

test("a job's failed runs leave the Inbox once a later run of it succeeds", async (t) => {
  const app = await startApp(t);
  const flag = path.join(app.root, "works");
  const job = (await app.call("POST", "/api/jobs", { name: "Sync", kind: "command", command: `test -f ${flag}`, repoPath: app.root, retries: 0 })).json;
  const failed = await waitForFinish(app.runner, (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json.id);
  assert.equal(failed.status, "failed");
  assert.deepEqual((await app.call("GET", "/api/items?waiting=1")).json.map((item: { state: string }) => item.state), ["failed"]);
  writeFileSync(flag, "");
  await waitForFinish(app.runner, (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json.id);
  assert.equal((await app.call("GET", "/api/items?waiting=1")).json.length, 0);
  assert.equal((await app.call("GET", `/api/runs/${failed.id}/item`)).json.state, "closed");
});

test("items are closed and reopened in bulk; ones still going are skipped with the reason", async (t) => {
  const app = await startApp(t);
  const job = (await app.call("POST", "/api/jobs", { name: "Sync", kind: "command", command: "exit 1", repoPath: app.root, retries: 0 })).json;
  const failed: number[] = [];
  for (let i = 0; i < 3; i++) failed.push((await waitForFinish(app.runner, (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json.id)).id);
  app.useFakeAgent("sleep");
  const slow = (await app.call("POST", "/api/jobs", { name: "Slow", repoPath: app.repo, prompt: "wait" })).json;
  const going = (await app.call("POST", `/api/jobs/${slow.id}/run`, {})).json;
  const waiting = async () => (await app.call("GET", "/api/items?waiting=1")).json.length;
  assert.equal(await waiting(), 3);

  for (const body of [{}, { runIds: [], value: true }, { runIds: ["1"], value: true }, { runIds: [failed[0]] }, { runIds: Array.from({ length: 201 }, (_, i) => i + 1), value: true }]) {
    assert.equal((await app.call("POST", "/api/items/closed", body)).status, 400, JSON.stringify(body));
  }
  const closed = await app.call("POST", "/api/items/closed", { runIds: [failed[0], failed[0], failed[1], going.id, 999], value: true });
  assert.equal(closed.status, 200, JSON.stringify(closed.json));
  assert.deepEqual(closed.json.changed, [failed[0], failed[1]]);
  assert.deepEqual(closed.json.skipped.map((s: { runId: number; reason: string }) => [s.runId, s.reason]), [
    [going.id, "It has a run in progress or waiting for approval"],
    [999, "Run not found"],
  ]);
  assert.equal(await waiting(), 1);
  assert.deepEqual((await app.call("POST", "/api/items/closed", { runIds: failed, value: true })).json.changed, [failed[2]], "the ones already closed stay as they are");
  assert.deepEqual((await app.call("POST", "/api/items/closed", { runIds: failed, value: false })).json.changed, failed);
  assert.equal(await waiting(), 3);

  const finished = waitForFinish(app.runner, going.id);
  await app.call("POST", `/api/runs/${going.id}/cancel`, {});
  await finished;
});

test("notification settings: older clients keep them; the test needs a saved command", async (t) => {
  const app = await startApp(t);
  const settings = (await app.call("PUT", "/api/settings", { ...(await app.call("GET", "/api/settings")).json, notifyCommand: "" })).json;
  assert.equal(settings.notifyCommand, null, "an empty command turns notifications off");
  assert.equal((await app.call("POST", "/api/settings/notify-test", {})).status, 409);
  const saved = await app.call("PUT", "/api/settings", { ...settings, notifyCommand: " true ", publicUrl: "https://host.example/pi-jobs/" });
  assert.deepEqual([saved.json.notifyCommand, saved.json.publicUrl], ["true", "https://host.example/pi-jobs"]);
  const { notifyCommand: _n, publicUrl: _p, ...older } = saved.json;
  const kept = await app.call("PUT", "/api/settings", older);
  assert.deepEqual([kept.json.notifyCommand, kept.json.publicUrl], ["true", "https://host.example/pi-jobs"]);
  const bad = await app.call("PUT", "/api/settings", { ...older, publicUrl: "host.example" });
  assert.equal(bad.json.fields.publicUrl, "Use an http:// or https:// address");
});

test("command jobs run in any directory, need a command, refuse agent-only fields and keep their kind", async (t) => {
  const app = await startApp(t);
  const dir = path.join(app.root, "scripts");
  mkdirSync(dir);
  const missing = await app.call("POST", "/api/jobs", { name: "Backup", kind: "command", repoPath: dir });
  assert.equal(missing.status, 400);
  assert.match(missing.json.fields.command, /what to run/);
  const notDir = await app.call("POST", "/api/jobs", { name: "Backup", kind: "command", repoPath: path.join(dir, "nope"), command: "true" });
  assert.match(notDir.json.fields.repoPath, /Not a directory/);
  const agentOnly = await app.call("POST", "/api/jobs", { name: "Backup", kind: "command", repoPath: dir, command: "true", checkCommand: "x", pushBranch: true, agent: "pi" });
  assert.deepEqual(Object.keys(agentOnly.json.fields).sort(), ["agent", "checkCommand", "pushBranch"]);
  const badKind = await app.call("POST", "/api/jobs", { name: "Backup", kind: "cron", repoPath: dir, command: "true" });
  assert.match(badKind.json.fields.kind, /agent/);

  const created = await app.call("POST", "/api/jobs", { name: "Backup", kind: "command", repoPath: dir, command: "echo hi", schedule: "0 21 * * *" });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.deepEqual([created.json.kind, created.json.command, created.json.baseRef, created.json.prompt, created.json.agent], ["command", "echo hi", "", "", null]);
  const moved = await app.call("PUT", `/api/jobs/${created.json.id}`, { ...created.json, kind: "agent" });
  assert.match(moved.json.fields.kind, /can't be changed/);
  const renamed = await app.call("PUT", `/api/jobs/${created.json.id}`, { ...created.json, name: "Nightly backup" });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
  assert.equal(renamed.json.kind, "command");
  assert.equal(renamed.json.effectiveAgent, "command");
  // Older clients (pi-shared's jobs_update) leave kind and command out; their updates keep both.
  const { kind: _k, command: _c, ...older } = renamed.json;
  const kept = await app.call("PUT", `/api/jobs/${created.json.id}`, { ...older, schedule: "0 22 * * *" });
  assert.equal(kept.status, 200, JSON.stringify(kept.json));
  assert.deepEqual([kept.json.kind, kept.json.command, kept.json.schedule], ["command", "echo hi", "0 22 * * *"]);
  const agentWithCommand = await app.call("POST", "/api/jobs", { name: "j", repoPath: app.repo, baseRef: "main", prompt: "p", command: "echo" });
  assert.match(agentWithCommand.json.fields.command, /Only command jobs/);

  const run = (await app.call("POST", `/api/jobs/${created.json.id}/run`, {})).json;
  const finished = await waitForFinish(app.runner, run.id);
  assert.equal(finished.status, "succeeded", finished.error ?? "");
  const followUp = await app.call("POST", `/api/runs/${run.id}/follow-up`, { instructions: "again" });
  assert.equal(followUp.status, 409);
  const ship = await app.call("POST", `/api/runs/${run.id}/ship`, {});
  assert.equal(ship.status, 409);
});

test("Pi's model aliases are listed live and accepted as \"pi:<alias>\" for jobs, chats and the default", async (t) => {
  const app = await startApp(t);
  const { pi } = fakePiLauncher(app.root);
  const settings = app.store.getSettings();
  settings.agents.pi!.command = `${pi} -p {prompt}`;
  app.store.saveSettings(settings);

  const listed = await app.call("GET", "/api/pi-models");
  assert.equal(listed.status, 200);
  assert.equal(listed.json.error, null);
  assert.deepEqual(listed.json.models, [
    { alias: "fast", aliases: [], name: "fast-model", group: "cloud", provider: null, model: null, gateway: false, default: false },
  ]);

  const job = await app.call("POST", "/api/jobs", { name: "j", repoPath: app.repo, baseRef: "main", prompt: "p", agent: "pi:fast" });
  assert.equal(job.status, 201, JSON.stringify(job.json));
  assert.equal(job.json.effectiveAgent, "pi:fast");
  const gone = await app.call("POST", "/api/jobs", { name: "j", repoPath: app.repo, baseRef: "main", prompt: "p", agent: "pi:gone" });
  assert.equal(gone.status, 400);
  assert.match(gone.json.fields.agent, /no model alias "gone"/);
  // A job keeps an alias that has since gone until its agent is changed: renaming it still works.
  app.store.updateJob(job.json.id, { ...app.store.getJob(job.json.id)!, agent: "pi:gone" }, null);
  assert.equal((await app.call("PATCH", `/api/jobs/${job.json.id}`, { name: "renamed" })).status, 200);

  const current = (await app.call("GET", "/api/settings")).json;
  const { agentInfo: _info, ...body } = current;
  const saved = await app.call("PUT", "/api/settings", { ...body, defaultAgent: "pi:fast" });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.defaultAgent, "pi:fast");
  const badDefault = await app.call("PUT", "/api/settings", { ...body, defaultAgent: "pi:gone" });
  assert.match(badDefault.json.fields.defaultAgent, /no model alias "gone"/);

  const badChat = await app.call("POST", "/api/chats", { message: "hi", agent: "pi:gone" });
  assert.equal(badChat.status, 400);
  assert.match(badChat.json.fields.agent, /no model alias "gone"/);
});

test("GET /api/repos and GET /api/dirs list repositories and directories for the UI picker", async (t) => {
  const app = await startApp(t);
  const repos = await app.call("GET", "/api/repos");
  assert.equal(repos.status, 200);
  assert.ok(repos.json.repos.some((r: { path: string }) => r.path === app.repo));

  const dirs = await app.call("GET", `/api/dirs?path=${encodeURIComponent(app.root)}`);
  assert.equal(dirs.status, 200);
  assert.equal(dirs.json.path, app.root);
  assert.ok(dirs.json.entries.some((e: { path: string; isGit: boolean }) => e.path === app.repo && e.isGit));

  const missing = await app.call("GET", `/api/dirs?path=${encodeURIComponent(path.join(app.root, "nope"))}`);
  assert.equal(missing.status, 404);
});

test("proposeBeforeApproval runs a read-only proposal before approval and approve carries optional instructions", async (t) => {
  const app = await startApp(t);
  app.useFakeAgent("noop");
  const created = await app.call("POST", "/api/jobs", {
    name: "Support triage",
    repoPath: app.repo,
    baseRef: "main",
    prompt: "Handle feedback: {{payload}}",
    webhookEnabled: true,
    approveRuns: true,
    proposeBeforeApproval: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.proposeBeforeApproval, true);

  const hooked = await app.call("POST", created.json.webhookPath, { description: "Add attachments" }, {
    authorization: `Bearer ${created.json.webhookToken}`,
  });
  assert.equal(hooked.status, 202, JSON.stringify(hooked.json));
  const waitingId = hooked.json.id as number;
  const itemBefore = (await app.call("GET", `/api/runs/${waitingId}/item`)).json;
  const proposal = itemBefore.runs.find((r: { mode: string }) => r.mode === "propose");
  assert.ok(proposal, "a read-only proposal run is queued automatically");

  const finishedProposal = await waitForFinish(app.runner, proposal.id);
  assert.equal(finishedProposal.status, "succeeded", finishedProposal.error ?? "");
  assert.equal(finishedProposal.commits, 0, "proposal never commits");
  assert.equal(finishedProposal.branch, null, "proposal creates no branch");
  assert.ok(finishedProposal.summary && finishedProposal.summary.length > 0, "proposal stores its summary");

  // Parent run is still waiting for approval, and the item is now in the approval state.
  const readyItem = (await app.call("GET", `/api/runs/${waitingId}/item`)).json;
  assert.equal(readyItem.state, "approval");
  assert.equal(app.store.getRun(waitingId)!.status, "awaiting_approval");

  // Approving with an optional note queues and runs the real change run with the proposal context.
  const approved = await app.call("POST", `/api/runs/${waitingId}/approve`, { instructions: "Also add a unit test" });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.instructions, "Also add a unit test");
  const finishedWork = await waitForFinish(app.runner, waitingId);
  assert.equal(finishedWork.status, "succeeded", finishedWork.error ?? "");

  // On-demand POST /api/runs/:id/propose works for jobs with proposeBeforeApproval off.
  const manualJob = (
    await app.call("POST", "/api/jobs", {
      name: "Manual approval",
      repoPath: app.repo,
      baseRef: "main",
      prompt: "Handle: {{payload}}",
      webhookEnabled: true,
      approveRuns: true,
    })
  ).json;
  assert.equal(manualJob.proposeBeforeApproval, false);
  const hooked2 = (
    await app.call("POST", manualJob.webhookPath, { description: "Check settings" }, {
      authorization: `Bearer ${manualJob.webhookToken}`,
    })
  ).json;
  const onDemand = await app.call("POST", `/api/runs/${hooked2.id}/propose`, {});
  assert.equal(onDemand.status, 200, JSON.stringify(onDemand.json));
  assert.equal(onDemand.json.mode, "propose");
  const finished2 = await waitForFinish(app.runner, onDemand.json.id);
  assert.equal(finished2.status, "succeeded", finished2.error ?? "");
});

test("a triaged waiting run can switch from pi:claude to pi:agy neon before starting, and chat accepts pi:agy neon with runId and folder access", async (t) => {
  const app = await startApp(t);
  const bin = path.join(app.root, "bin-agy");
  const callsFile = path.join(app.root, "agy-calls.log");
  mkdirSync(bin, { recursive: true });
  const listed = JSON.stringify({
    version: 1,
    models: [
      { alias: "claude", aliases: [], name: "Claude Opus · Claude Code bridge", group: "direct", provider: "claude-bridge", model: "claude-opus-5-5", gateway: false, default: false },
      { alias: "agy", aliases: [], name: "gemini-4-neon · Google Antigravity (agy)", group: "direct", provider: "antigravity", model: "gemini-4-neon", gateway: false, default: false },
      { alias: "agy neon", aliases: [], name: "Gemini 4 Neon · Google Antigravity (agy)", group: "direct", provider: "antigravity", model: "gemini-4-neon", gateway: false, default: false },
    ],
  });
  const piBin = path.join(bin, "pi");
  writeFileSync(
    piBin,
    [
      "#!/bin/sh",
      'case "$1 $2" in',
      '  "models --help") echo "Usage: pi models [--json]"; exit 0;;',
      `  "models --json") echo '${listed}'; exit 0;;`,
      '  "claude --version") exit 0;;',
      "esac",
      'if [ "$1" = "agy" ] && [ "$2" != "--session-id" ] && [ "$2" != "--mode" ] && [ "$2" != "-p" ]; then',
      `  echo "$1|$2|$3|$5|$6|$7" >> '${callsFile}'`,
      "  shift 2",
      "else",
      `  echo "$1|$2|$4|$5|$6" >> '${callsFile}'`,
      "  shift 1",
      "fi",
      '[ "$1" = "--session-id" ] && shift 2',
      '[ "$1" = "--mode" ] && shift 2',
      '[ "$1" = "-p" ] && shift 1',
      `exec '${process.execPath}' '${FAKE_AGENT}' noop "$1"`,
      "",
    ].join("\n"),
  );
  chmodSync(piBin, 0o755);

  const settings = app.store.getSettings();
  settings.agents.pi!.command = `${piBin} -p {prompt}`;
  settings.defaultAgent = "pi:claude";
  app.store.saveSettings(settings);

  const created = await app.call("POST", "/api/jobs", {
    name: "Support triage (Home Server)",
    repoPath: app.repo,
    baseRef: "main",
    prompt: "Triage and fix: {{payload}}",
    agent: "pi:claude",
    webhookEnabled: true,
    approveRuns: true,
    proposeBeforeApproval: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));

  const hooked = await app.call("POST", created.json.webhookPath, { description: "Fix assistant tab click" }, {
    authorization: `Bearer ${created.json.webhookToken}`,
  });
  assert.equal(hooked.status, 202);
  const waitingId = hooked.json.id as number;
  const itemBefore = (await app.call("GET", `/api/runs/${waitingId}/item`)).json;
  const proposal = itemBefore.runs.find((r: { mode: string }) => r.mode === "propose");
  const finishedProposal = await waitForFinish(app.runner, proposal.id);
  assert.equal(finishedProposal.status, "succeeded", finishedProposal.error ?? "");
  assert.equal(finishedProposal.agent, "pi:claude");

  // Switch the waiting run's model via PATCH before starting, verify reset to null, then set to pi:agy neon.
  const patched = await app.call("PATCH", `/api/runs/${waitingId}`, { agent: "pi:agy neon" });
  assert.equal(patched.status, 200, JSON.stringify(patched.json));
  assert.equal(patched.json.agent, "pi:agy neon");
  assert.equal(patched.json.agentOverride, true);

  const reset = await app.call("PATCH", `/api/runs/${waitingId}`, { agent: null });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.agent, "pi:claude");
  assert.equal(reset.json.agentOverride, false);

  // Approve and start with pi:agy neon: Runner.start must keep pi:agy neon rather than reverting to job.agent (pi:claude).
  const approved = await app.call("POST", `/api/runs/${waitingId}/approve`, {
    agent: "pi:agy neon",
    instructions: "Use the minimal fix from the proposal",
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.agent, "pi:agy neon");
  assert.equal(approved.json.agentOverride, true);
  const finishedWork = await waitForFinish(app.runner, waitingId);
  assert.equal(finishedWork.status, "succeeded", finishedWork.error ?? "");
  assert.equal(finishedWork.agent, "pi:agy neon");

  // Follow-ups on this item inherit the pi:agy neon override unless changed again.
  const followUp = await app.call("POST", `/api/runs/${waitingId}/follow-up`, {
    instructions: "Double-check edge cases",
  });
  assert.equal(followUp.status, 200, JSON.stringify(followUp.json));
  assert.equal(followUp.json.agent, "pi:agy neon");
  assert.equal(followUp.json.agentOverride, true);
  const finishedFollowUp = await waitForFinish(app.runner, followUp.json.id);
  assert.equal(finishedFollowUp.status, "succeeded", finishedFollowUp.error ?? "");
  assert.equal(finishedFollowUp.agent, "pi:agy neon");

  // Chat tab with runId and mounted folder using pi:agy neon starts cleanly and passes `agy` `neon` `--session-id` to pi.
  const chatRes = await app.call("POST", "/api/chats", {
    message: "lets resolve it",
    runId: proposal.id,
    allowedDirs: [app.repo],
    agent: "pi:agy neon",
  });
  assert.equal(chatRes.status, 200, JSON.stringify(chatRes.json));
  assert.equal(chatRes.json.agent, "pi:agy neon");
  await new Promise<void>((resolve) => app.chats.once("finished", () => resolve()));

  const calls = readFileSync(callsFile, "utf8").trim().split("\n");
  assert.deepEqual(calls, [
    "claude|--session-id|--mode|json|-p",
    "agy|neon|--session-id|--mode|json|-p",
    "agy|neon|--session-id|--mode|json|-p",
    "agy|neon|--session-id|--mode|json|-p",
  ]);
});

test("running jobs and chats expose live activity mid-run and show the agent report while check runs", async (t) => {
  const app = await startApp(t);
  const bin = path.join(app.root, "bin-stream");
  const gate = path.join(app.root, "release-gate");
  const checkGate = path.join(app.root, "check-gate");
  mkdirSync(bin, { recursive: true });
  const piBin = path.join(bin, "pi");
  writeFileSync(
    piBin,
    `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "models") process.exit(1);
const waitFor = (file) => new Promise((resolve) => {
  const timer = setInterval(() => { if (existsSync(file)) { clearInterval(timer); resolve(); } }, 25);
});
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
emit({ type: "session", id: "s1" });
emit({ type: "turn_start" });
emit({ type: "message_start", message: { role: "assistant", content: [] } });
emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } });
emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "**Inspecting failing test**\\nChecking app behavior." } });
emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "npm test" } });
await waitFor(${JSON.stringify(gate)});
emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", isError: false, result: { content: [{ type: "text", text: "ok" }] } });
writeFileSync("stream-change.txt", "updated\\n");
const finalText = "Fixed the streaming bug.\\n\\nVerdict: fixed";
emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: finalText } });
emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: finalText }] } });
`,
  );
  chmodSync(piBin, 0o755);

  const settings = app.store.getSettings();
  settings.agents.pi!.command = `${piBin} -p {prompt}`;
  app.store.saveSettings(settings);

  const created = await app.call("POST", "/api/jobs", {
    name: "Live visibility job",
    repoPath: app.repo,
    baseRef: "main",
    prompt: "Fix the bug",
    checkCommand: `echo "running check suite"; while [ ! -f ${JSON.stringify(checkGate)} ]; do sleep 0.05; done; echo "all tests passed"`,
  });
  assert.equal(created.status, 201);
  const started = await app.call("POST", `/api/jobs/${created.json.id}/run`, {});
  assert.equal(started.status, 200);
  const runId = started.json.id as number;

  // Poll until the agent has emitted its live tool execution event.
  let duringAgent: { live?: { phase: string; headline: string; toolCount: number; entries: { kind: string; label: string; status: string }[] } } | null = null;
  for (let i = 0; i < 80; i++) {
    const item = (await app.call("GET", `/api/runs/${runId}/item`)).json;
    const active = item.runs[0];
    if (active?.live?.toolCount === 1) {
      duringAgent = active;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(duringAgent?.live, "expected live status while agent is running");
  assert.equal(duringAgent.live.phase, "agent");
  assert.equal(duringAgent.live.headline, "Running: npm test");
  assert.equal(duringAgent.live.toolCount, 1);
  assert.ok(duringAgent.live.entries.some((e) => e.kind === "thought" && e.label === "Inspecting failing test"));
  assert.ok(duringAgent.live.entries.some((e) => e.kind === "tool" && e.label === "Running: npm test" && e.status === "running"));

  // Let the agent finish; it should move into `check` with its completed report ALREADY saved on the run.
  writeFileSync(gate, "go\n");
  let duringCheck: { status: string; summary?: string; live?: { phase: string; preview: string; previewKind: string } } | null = null;
  for (let i = 0; i < 80; i++) {
    const item = (await app.call("GET", `/api/runs/${runId}/item`)).json;
    const active = item.runs[0];
    if (active?.live?.phase === "check" && active.live.preview.includes("running check suite")) {
      duringCheck = active;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(duringCheck, "expected live check phase status");
  assert.equal(duringCheck.status, "running");
  assert.match(duringCheck.summary ?? "", /Fixed the streaming bug/);
  assert.equal(duringCheck.live?.previewKind, "terminal");
  assert.match(duringCheck.live?.preview ?? "", /running check suite/);

  writeFileSync(checkGate, "done\n");
  const finished = await waitForFinish(app.runner, runId);
  assert.equal(finished.status, "succeeded", finished.error ?? "");
  assert.match(finished.summary ?? "", /Fixed the streaming bug/);
  const afterItem = (await app.call("GET", `/api/runs/${runId}/item`)).json;
  assert.equal(afterItem.runs[0].live, undefined, "finished runs omit live status");

  // Chats also stream live status on running turns and settle with the clean reply.
  const chatGate = path.join(app.root, "chat-gate");
  writeFileSync(
    piBin,
    `#!${process.execPath}
import { existsSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "models") process.exit(1);
const waitFor = (file) => new Promise((resolve) => {
  const timer = setInterval(() => { if (existsSync(file)) { clearInterval(timer); resolve(); } }, 25);
});
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
emit({ type: "session", id: "c1" });
emit({ type: "tool_execution_start", toolCallId: "ct1", toolName: "read", args: { path: "README.md" } });
await waitFor(${JSON.stringify(chatGate)});
emit({ type: "tool_execution_end", toolCallId: "ct1", toolName: "read", isError: false });
emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Looks healthy." }] } });
`,
  );
  chmodSync(piBin, 0o755);
  const chatStarted = await app.call("POST", "/api/chats", { message: "Check status" });
  assert.equal(chatStarted.status, 200);
  const chatId = chatStarted.json.id as number;
  let chatDuring: { live?: { headline: string; toolCount: number } } | null = null;
  for (let i = 0; i < 80; i++) {
    const loaded = (await app.call("GET", `/api/chats/${chatId}`)).json;
    if (loaded.turns?.[0]?.live?.toolCount === 1) {
      chatDuring = loaded.turns[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(chatDuring?.live, "expected live status while chat turn is running");
  assert.equal(chatDuring.live.headline, "Reading README.md");
  writeFileSync(chatGate, "go\n");
  await new Promise<void>((resolve) => app.chats.once("finished", () => resolve()));
  const chatAfter = (await app.call("GET", `/api/chats/${chatId}`)).json;
  assert.equal(chatAfter.turns[0].status, "succeeded");
  assert.equal(chatAfter.turns[0].reply, "Looks healthy.");
  assert.equal(chatAfter.turns[0].live, undefined);
});

test("jobs support folders on create/patch, bulk organize, and folder rename/merge/remove", async (t) => {
  const app = await startApp(t);
  const j1 = await app.call("POST", "/api/jobs", {
    name: "DB backup",
    folder: "  Backups  ",
    kind: "command",
    repoPath: app.repo,
    command: "true",
  });
  assert.equal(j1.status, 201, JSON.stringify(j1.json));
  assert.equal(j1.json.folder, "Backups");

  const j2 = await app.call("POST", "/api/jobs", {
    name: "Nightly check",
    repoPath: app.repo,
    prompt: "Check things",
  });
  assert.equal(j2.status, 201);
  assert.equal(j2.json.folder, null);

  // Validation rejects multiline or >60-char folder names.
  const badNewline = await app.call("PATCH", `/api/jobs/${j2.json.id}`, { folder: "Line1\nLine2" });
  assert.equal(badNewline.status, 400);
  assert.ok(badNewline.json.fields?.folder);
  const badLong = await app.call("PATCH", `/api/jobs/${j2.json.id}`, { folder: "a".repeat(61) });
  assert.equal(badLong.status, 400);
  assert.ok(badLong.json.fields?.folder);

  // PATCH sets and clears folder.
  const patched = await app.call("PATCH", `/api/jobs/${j2.json.id}`, { folder: "Support   Triage" });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.folder, "Support Triage");
  const cleared = await app.call("PATCH", `/api/jobs/${j2.json.id}`, { folder: "" });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.folder, null);

  // Bulk organize moves multiple jobs in one request and rejects duplicates or missing jobs.
  const organized = await app.call("POST", "/api/jobs/organize", {
    moves: [
      { jobId: j1.json.id, folder: "Ops" },
      { jobId: j2.json.id, folder: "Ops" },
    ],
  });
  assert.equal(organized.status, 200, JSON.stringify(organized.json));
  assert.equal(organized.json.changed, 2);
  assert.deepEqual(
    organized.json.jobs.map((j: { folder: string | null }) => j.folder),
    ["Ops", "Ops"],
  );
  assert.equal(
    (await app.call("POST", "/api/jobs/organize", { moves: [{ jobId: j1.json.id, folder: "A" }, { jobId: j1.json.id, folder: "B" }] })).status,
    400,
  );
  assert.equal((await app.call("POST", "/api/jobs/organize", { moves: [{ jobId: 9999, folder: "A" }] })).status, 404);

  // Rename and remove folder.
  const renamed = await app.call("POST", "/api/jobs/folders/rename", { from: "Ops", to: "Infrastructure" });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
  assert.equal(renamed.json.changed, 2);
  assert.equal((await app.call("GET", `/api/jobs/${j1.json.id}`)).json.folder, "Infrastructure");
  assert.equal((await app.call("POST", "/api/jobs/folders/rename", { from: "Missing", to: "Other" })).status, 404);

  const removed = await app.call("POST", "/api/jobs/folders/rename", { from: "Infrastructure", to: null });
  assert.equal(removed.status, 200);
  assert.equal(removed.json.changed, 2);
  assert.equal((await app.call("GET", `/api/jobs/${j1.json.id}`)).json.folder, null);
  assert.equal((await app.call("GET", `/api/jobs/${j2.json.id}`)).json.folder, null);
});

test("a failed run's page says how to resolve it; a failed release that is out is settled by Re-check, and one that isn't stays failed", async (t) => {
  const app = await startApp(t);
  const remote = path.join(app.root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git(app.repo, "remote", "add", "origin", remote);
  git(app.repo, "push", "-q", "origin", "main");
  const ok = path.join(app.root, "ok");
  const job = app.store.createJob(app.jobInput({ releaseInstructions: "Release it", verifyCommand: `test -f "${ok}" || { echo "status: not live"; exit 1; }` }), null);
  app.useFakeAgent("commit");
  const started = app.runner.trigger(job, "manual");
  assert.ok("run" in started);
  const changed = await waitForFinish(app.runner, started.run.id);
  app.useFakeAgent("pushed-not-released");
  const failed = await waitForFinish(app.runner, (await app.runner.release(changed)).id);
  assert.equal(failed.status, "failed");

  const shown = await app.call("GET", `/api/runs/${failed.id}`);
  assert.equal(shown.json.resolution.title, "The release went out, but isn't confirmed");
  assert.equal(shown.json.resolution.recheck, true);
  const item = await app.call("GET", `/api/runs/${changed.id}/item`);
  assert.equal(item.json.state, "failed");
  assert.equal(item.json.runs.at(-1).resolution.kind, "release");
  assert.equal(item.json.runs[0].resolution, null, "a run that succeeded has nothing to resolve");
  assert.equal((await app.call("GET", "/api/items")).json[0].runs.at(-1).resolution, undefined, "lists leave it out");

  // Called with any run of the item, Re-check acts on the failed release.
  const still = await app.call("POST", `/api/runs/${changed.id}/reverify`, {});
  assert.equal(still.status, 200);
  assert.equal(still.json.error, "The verify command failed with code 1: status: not live");
  assert.equal(still.json.item.state, "failed");
  writeFileSync(ok, "");
  const settled = await app.call("POST", `/api/runs/${changed.id}/reverify`, {});
  assert.equal(settled.json.error, null);
  assert.equal(settled.json.settled, true);
  assert.equal(settled.json.run.id, failed.id);
  assert.equal(settled.json.run.status, "succeeded");
  assert.equal(settled.json.item.state, "released");
  assert.ok(settled.json.run.verifiedAt);

  // Git decides whether a failed release is out, even on the owner's word.
  app.useFakeAgent("edit");
  const other = app.runner.trigger(job, "manual");
  assert.ok("run" in other);
  const second = await waitForFinish(app.runner, other.run.id);
  app.useFakeAgent("not-released");
  const unpushed = await waitForFinish(app.runner, (await app.runner.release(second)).id);
  const marked = await app.call("POST", `/api/runs/${unpushed.id}/reverify`, { manual: true });
  assert.equal(marked.json.error, "The item's result isn't on origin/main, so it wasn't released");
  assert.equal(marked.json.item.state, "failed");
});

test("bulk jobs: portable export, paused imports, opt-in updates and no webhook leakage or rotation", async (t) => {
  const { call, store, jobInput, scheduler } = await startApp(t);
  const bulk = (body: unknown) => call("POST", "/api/jobs/bulk", body);
  const job = store.createJob(jobInput({ folder: "Scripts", schedule: "0 0 * * *" }), "existing-hook");
  store.setWatchResult(job.id, "private history");
  const path = `/api/jobs/${job.id}/workspace`;
  const { revision } = (await call("GET", path)).json;
  await call("PATCH", path, { revision, notepad: "private notes", enabled: true });
  const bundle = (await call("POST", "/api/jobs/export", { jobIds: [job.id] })).json;
  assert.equal(bundle.schemaVersion, 1);
  const [definition] = bundle.jobs;
  assert.equal(definition.webhookEnabled, true);
  assert.equal(definition.folder, "Scripts");
  assert.doesNotMatch(JSON.stringify(bundle), /"id"|existing-hook|private|webhookToken|createdAt|updatedAt|workspace|watchError/);
  const create = { action: "import", jobs: [definition, { ...definition, name: "Copy" }] };
  const preview = (await bulk(create)).json;
  assert.deepEqual(preview.rows.map((r: { status: string }) => r.status), ["skip", "create"]);
  assert.equal(preview.rows[1].changes.enabled.after, false);
  assert.equal(store.listJobs().length, 1);
  assert.equal((await bulk({ ...create, updateExisting: true, revision: preview.revision })).status, 409);
  const committed = (await bulk({ ...create, revision: preview.revision })).json;
  assert.equal(committed.applied, true);
  const copy = store.getJob(committed.rows[1].id)!;
  assert.equal(copy.enabled, false);
  assert.equal(scheduler.nextRun(copy.id), null);
  assert.ok(copy.webhookToken && copy.webhookToken !== job.webhookToken);
  assert.equal(JSON.stringify(committed).includes(copy.webhookToken), false);
  assert.equal((await bulk({ ...create, revision: preview.revision })).status, 409);
  const update = { action: "import", updateExisting: true, jobs: [{ ...definition, enabled: false, webhookEnabled: false, folder: "New" }] };
  const edit = (await bulk(update)).json;
  assert.deepEqual(edit.rows[0].changes, { folder: { before: "Scripts", after: "New" } });
  assert.equal((await bulk({ ...update, revision: edit.revision })).json.applied, true);
  assert.equal(store.getJob(job.id)?.enabled, true);
  assert.equal(store.getJob(job.id)?.webhookToken, job.webhookToken);
  assert.equal(store.getJob(job.id)?.folder, "New");
  const refused = (await bulk({ ...update, jobs: [{ ...definition, prompt: "Change the task" }] })).json;
  assert.match(refused.rows[0].error, /workspace/);
});

test("bulk jobs: ambiguous matches, repeated imports, invalid definitions and unknown fields never partially apply", async (t) => {
  const { call, store, jobInput, repo } = await startApp(t);
  const bulk = (body: unknown) => call("POST", "/api/jobs/bulk", body);
  store.createJob(jobInput(), null);
  store.createJob(jobInput(), null);
  const fresh = { name: "Duplicate", repoPath: repo, prompt: "Valid" };
  const op = { action: "import", jobs: [jobInput(), fresh, { ...fresh, repoPath: repo + "/" },
    { ...fresh, name: "Invalid", webhookToken: "never-import" }, { ...fresh, name: "Bad", schedule: "not cron" },
    { ...fresh, name: "New" }] };
  const preview = (await bulk(op)).json;
  assert.deepEqual(preview.rows.map((r: { status: string }) => r.status), ["error", "error", "error", "error", "error", "create"]);
  assert.doesNotMatch(JSON.stringify(preview), /never-import/);
  assert.equal((await bulk({ ...op, revision: preview.revision })).json.applied, false);
  assert.equal(store.listJobs().length, 2);
  for (const jobIds of [[], [1, 1], [0], ["2"], Array.from({ length: 201 }, (_, i) => i + 1)]) {
    assert.equal((await bulk({ action: "delete", jobIds })).status, 400);
  }
  assert.equal((await bulk({ action: "edit", jobIds: [1], changes: { approveRuns: "false" } })).json.rows[0].status, "error");
});

test("bulk jobs: edit revisions bind the caller, current job and input, and timers only change at commit", async (t) => {
  const { call, store, jobInput, scheduler, chats } = await startApp(t);
  const job = store.createJob(jobInput({ approveRuns: true, proposeBeforeApproval: true }), null);
  const url = "/api/jobs/bulk";
  const op = { action: "edit", jobIds: [job.id], changes: { approveRuns: false, schedule: "1 1 * * *", folder: " Test  Folder " } };
  const preview = (await call("POST", url, op)).json;
  assert.equal(preview.rows[0].changes.proposeBeforeApproval.after, false);
  assert.match(preview.rows[0].warning, /approval/);
  assert.equal(scheduler.nextRun(job.id), null);
  const apply = { ...op, revision: preview.revision };
  assert.equal((await call("POST", url, apply, { authorization: `Bearer ${store.createToken("another").secret}` })).status, 409);
  assert.equal((await call("POST", url, { ...apply, changes: { enabled: false } })).status, 409);
  store.updateJob(job.id, { ...job, prompt: "A concurrent edit" }, null);
  assert.equal((await call("POST", url, apply)).status, 409);
  assert.equal(store.getJob(job.id)?.approveRuns, true);
  const { revision } = (await call("POST", url, op)).json;
  assert.equal((await call("POST", url, { ...op, revision })).json.applied, true);
  assert.ok(scheduler.nextRun(job.id));
  assert.equal(store.getJob(job.id)?.folder, "Test Folder");
  assert.equal(store.getJob(job.id)?.prompt, "A concurrent edit");
  chats.authenticateTurn = () => ({ chatId: 1, turnId: 2, readOnly: false });
  for (const endpoint of [url, "/api/jobs/export"]) {
    assert.equal((await call("POST", endpoint, op, { authorization: "Bearer chat-test" })).status, 403);
  }
});

test("bulk jobs: manual run warnings, payload and queue checks, attribution, replay protection", async (t) => {
  const { call, store, jobInput, runner } = await startApp(t);
  const bulk = (body: unknown) => call("POST", "/api/jobs/bulk", body);
  const job = store.createJob(jobInput({ approveRuns: true, autoRelease: true, checkCommand: "true", verifyCommand: "true", releaseInstructions: "test" }), null);
  const payload = store.createJob(jobInput({ prompt: "Read {{payload}}" }), null);
  const watch = store.createJob(jobInput({ watchCommand: "false" }), null);
  const op = { action: "run", jobIds: [job.id] };
  const blocked = (await bulk({ ...op, jobIds: [job.id, payload.id, watch.id] })).json;
  assert.match(blocked.rows[0].warning, /approval.*release/);
  assert.match(blocked.rows[1].error, /payload/);
  assert.match(blocked.rows[2].error, /payload/);
  assert.equal(store.runIdsForJob(job.id).length, 0);
  const { revision } = (await bulk(op)).json;
  runner.pump = () => {};
  const result = (await bulk({ ...op, revision })).json;
  const run = store.getRun(result.rows[0].runId)!;
  assert.equal(run.requestedBy, "test");
  assert.equal(run.trigger, "manual");
  assert.equal((await bulk({ ...op, revision })).status, 409);
  for (let i = 1; i < 20; i++) store.createRun(job.id, "manual", "pi", null);
  assert.match((await bulk(op)).json.rows[0].error, /queue/);
});

test("bulk jobs: archive normal or workspace jobs; never delete active jobs, chats or private data", async (t) => {
  const { call, store, jobInput, scheduler } = await startApp(t);
  const bulk = (body: unknown) => call("POST", "/api/jobs/bulk", body);
  const job = store.createJob(jobInput({ schedule: "0 2 * * *" }), "old-hook");
  scheduler.sync(job);
  const other = store.createJob(jobInput(), null);
  const url = `/api/jobs/${other.id}/workspace`;
  const { revision } = (await call("GET", url)).json;
  await call("PATCH", url, { revision, enabled: true, notepad: "keep this" });
  const del = { action: "delete", jobIds: [job.id, other.id] };
  const preview = (await bulk(del)).json;
  assert.match(preview.rows[1].error, /private/);
  assert.equal((await bulk({ ...del, revision: preview.revision })).json.applied, false);
  const archive = { ...del, action: "archive" };
  const review = (await bulk(archive)).json;
  assert.ok(scheduler.nextRun(job.id));
  assert.equal((await bulk({ ...archive, revision: review.revision })).json.applied, true);
  assert.equal(store.getJob(job.id)?.enabled, false);
  assert.equal(store.getJob(job.id)?.webhookToken, null);
  assert.equal(scheduler.nextRun(job.id), null);
  assert.equal((await call("GET", `/api/jobs/${job.id}`)).json.archived, true);
  assert.equal((await call("GET", url)).json.notepad, "keep this");
  assert.equal((await call("POST", `/api/jobs/${job.id}/run`, {})).status, 409);
  const target = store.createJob(jobInput(), null);
  const remove = { action: "delete", jobIds: [target.id] };
  const first = (await bulk(remove)).json;
  const run = store.createRun(target.id, "manual", "pi", null);
  assert.equal((await bulk({ ...remove, revision: first.revision })).status, 409);
  assert.match((await bulk(remove)).json.rows[0].error, /running/);
  store.updateRun(run.id, { status: "succeeded" });
  const chat = store.createChat({ title: "Active", jobId: target.id, runId: null, agent: "pi", sessionId: null });
  const turn = store.createTurn(chat.id, "Wait");
  assert.match((await bulk(remove)).json.rows[0].error, /chat/);
  store.updateTurn(turn.id, { status: "succeeded" });
  const last = (await bulk(remove)).json;
  assert.equal((await bulk({ ...remove, revision: last.revision })).json.applied, true);
  assert.equal(store.getJob(target.id), null);
});

test("folder confirmations and close actions do not expand to unreviewed targets", async (t) => {
  const { call, store, jobInput, runner } = await startApp(t);
  const first = store.createJob(jobInput({ name: "First", folder: "Team" }), null);
  const second = store.createJob(jobInput({ name: "Second", folder: "Team" }), null);
  const folder = { from: "Team", to: null, expectedJobIds: [first.id] };
  assert.equal((await call("POST", "/api/jobs/folders/rename", folder)).status, 409);
  assert.equal(store.getJob(first.id)?.folder, "Team");
  assert.equal((await call("PATCH", `/api/jobs/${first.id}`, { expectedUpdatedAt: "outdated", enabled: false })).status, 409);
  const archive = { action: "archive", jobIds: [second.id] };
  const { revision } = (await call("POST", "/api/jobs/bulk", archive)).json;
  const checking = t.mock.method(runner, "jobBusy", (id: number) => id === second.id);
  for (const action of ["archive", "delete"]) {
    const plan = (await call("POST", "/api/jobs/bulk", { ...archive, action })).json;
    assert.match(plan.rows[0].error, /checks/);
  }
  assert.equal((await call("POST", "/api/jobs/bulk", { ...archive, revision })).status, 409);
  assert.equal((await call("DELETE", `/api/jobs/${second.id}`, {})).status, 409);
  checking.mock.restore();
  assert.equal((await call("POST", "/api/jobs/bulk", { ...archive, revision })).json.applied, true);
  assert.equal((await call("POST", "/api/jobs/folders/rename", folder)).json.changed, 1);
  assert.equal((await call("POST", "/api/jobs/organize", { moves: [{ jobId: second.id, folder: "Other" }] })).status, 409);
  assert.equal(store.getJob(second.id)?.folder, "Team");
  const run = store.createRun(first.id, "manual", "pi", null);
  const done = store.updateRun(run.id, { status: "succeeded" });
  const next = store.createFollowUp(done, "pi", "New work");
  store.updateRun(next.id, { status: "succeeded" });
  const closed = await call("POST", "/api/items/closed", { runIds: [run.id], value: true });
  assert.deepEqual(closed.json.changed, []);
  assert.match(closed.json.skipped[0].reason, /latest run/);
  assert.equal(store.getRun(next.id)?.closedAt, null);
  assert.equal((await call("POST", "/api/items/closed", { runIds: [next.id], value: true })).json.changed[0], next.id);
});

test("bulk jobs: protect Pi sessions and identify post-commit cleanup failures by row", async (t) => {
  const { call, store, runner, jobInput, repo } = await startApp(t);
  const first = store.createJob(jobInput(), null);
  const second = store.createJob(jobInput(), null);
  const session = store.createJob(jobInput(), null);
  store.createHandoff({
    jobId: session.id, itemId: null, runId: null, kind: "job", agent: "pi", cwd: repo,
    branch: null, worktree: null, handoffFile: "test.md", sessionId: "test-session", tmuxSession: "0",
    tmuxWindowId: "@1", tmuxTarget: "0:1", tmuxWindowName: "test", note: null, requestedBy: "test",
  });
  const bulk = (body: unknown) => call("POST", "/api/jobs/bulk", body);
  assert.match((await bulk({ action: "delete", jobIds: [session.id] })).json.rows[0].error, /Pi session/);
  const op = { action: "delete", jobIds: [first.id, second.id] };
  const cleaned: number[] = [];
  runner.cleanupJobWorktrees = async (job) => {
    cleaned.push(job.id);
    if (job.id === first.id) throw new Error("simulated failure");
  };
  const { revision } = (await bulk(op)).json;
  assert.deepEqual(cleaned, []);
  const result = (await bulk({ ...op, revision })).json;
  assert.equal(result.applied, true);
  assert.equal(result.rows[0].status, "error");
  assert.match(result.rows[0].error, /Deleted, but/);
  assert.equal(result.rows[1].status, "delete");
  assert.deepEqual(cleaned, op.jobIds);
  assert.deepEqual(store.listJobs().map((job) => job.id), [session.id]);
});
