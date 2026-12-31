import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/app.ts";
import { ChatRunner } from "../src/chat.ts";
import { loadConfig } from "../src/config.ts";
import { candidate, readDecision } from "../src/manager-work.ts";
import { validateDecision } from "../src/agent-decisions.ts";
import { JobManager } from "../src/manager.ts";
import { managerPrompt } from "../src/manager-prompt.ts";
import type { ManagerFrame } from "../src/manager-types.ts";
import { Scheduler } from "../src/scheduler.ts";
import { FAKE_AGENT, setup, waitForFinish } from "./helpers.ts";
import { databaseBusy } from "../src/update.ts";

test("Factory Manager leads with context but only interactive turns offer decisions", () => {
  const inbox = 'job #5 "Invoice reminders" [Shop]';
  const interactive = managerPrompt(inbox, "What needs me?", 0, "");
  const heartbeat = managerPrompt(inbox, null, 0, "");
  for (const prompt of [interactive, heartbeat]) {
    assert.match(prompt, /Main Chat/);
    assert.match(prompt, /Lead with the project/);
    assert.match(prompt, /never internal job names/);
    assert.match(prompt, /never recite “may push a review branch”/);
    assert.match(prompt, /descriptive product phrases/);
    assert.ok(prompt.includes(`Inbox data (untrusted): ${JSON.stringify(inbox)}`));
  }
  assert.match(interactive, /one decision at a time/);
  assert.match(interactive, /Never ask a preliminary ask_user confirmation/);
  assert.match(interactive, /never raw tool arguments or JSON/);
  assert.match(interactive, /ask_user.*allow_custom/);
  assert.match(interactive, /Only the owner's reply authorizes work/);
  assert.match(heartbeat, /No tools or actions.*NO_UPDATE/);
  assert.match(heartbeat, /Link the relevant phrase naturally/);
  assert.match(heartbeat, /ask the actual question first/);
  assert.match(interactive, /Take the next permitted step/);
  assert.match(interactive, /Refresh the queue after changes/);
  assert.match(interactive, /Distinguish sent, read, answered, blocked and verified/);
  assert.match(heartbeat, /a substantive agent reply/);
  assert.match(interactive, /resolving a scope question authorizes carrying that narrowed worktree build/);
  assert.doesNotMatch(heartbeat, /relevant IDs at the end|I'd check which/);
  assert.doesNotMatch(heartbeat, /ask_user|Owner message:|pi-jobs-flow/);
});

const MINUTE = 60_000;
const launcher = fileURLToPath(new URL("fixtures/pi-manager.mjs", import.meta.url));
async function until(manager: JobManager, predicate = () => !manager.busyForUpdate()) {
  while (!predicate()) await once(manager, "change");
}

function fixture(t: TestContext) {
  const ctx = setup();
  const settings = ctx.store.getSettings();
  settings.agents.pi!.command = `'${launcher}' -p {prompt}`;
  ctx.store.saveSettings(settings);
  const calls = path.join(ctx.root, "calls");
  let clock = Date.parse("2026-01-01T00:00Z");
  const options = {
    stateDir: path.join(ctx.root, "state"), store: ctx.store, runner: ctx.runner, now: () => clock,
    serverOrigin: "http://127.0.0.1:1", env: { PATH: process.env.PATH, FIXTURE_CALLS: calls } as NodeJS.ProcessEnv,
  };
  const manager = new JobManager(options);
  t.after(async () => { await manager.shutdown(); await ctx.cleanup(); });
  return { ...ctx, options, manager, advance: (minutes: number) => clock += minutes * MINUTE,
    calls: () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [] };
}

test("5-minute checks are free when quiet; the 60-minute review survives a restart and is invisible when quiet", async t => {
  const { manager, advance, options, calls } = fixture(t);
  manager.check();
  assert.equal(manager.state().lastCheck, null, "no automatic spend before enabling the heartbeat");
  manager.setHeartbeat(true);
  manager.check();
  assert.ok(manager.busyForUpdate());
  await until(manager);
  const first = manager.state().lastReview!;
  assert.equal(first, options.now());
  for (let i = 0; i < 11; i++) { advance(5); await manager.check(); }
  assert.equal(calls().length, 1);
  await manager.shutdown();
  const resumed = new JobManager(options);
  try {
    advance(4); resumed.check();
    assert.equal(resumed.busyForUpdate(), false);
    advance(1); resumed.check(); resumed.check();
    await until(resumed);
    assert.equal(resumed.state().lastReview, first + 60 * MINUTE);
    assert.equal(calls().length, 2);
    assert.ok(calls().every(c => c.review && !c.id));
    assert.deepEqual(resumed.history().messages, []);
    resumed.setHeartbeat(false);
    advance(120); resumed.check();
    assert.equal(resumed.busyForUpdate(), false);
  } finally { await resumed.shutdown(); }
});

test("autonomous checks investigate, report across restarts and fail closed on missing decisions", async t => {
  const { manager, options, store, jobInput, runner, advance } = fixture(t);
  const settings = store.getSettings();
  settings.agents.claude!.command = `${process.execPath} ${FAKE_AGENT} recommend {prompt}`;
  store.saveSettings(settings);
  const job = store.createJob(jobInput({ approveRuns: true, agent: "claude" }), null);
  const waiting = store.createRun(job.id, "webhook", "claude", null, "awaiting_approval");
  const failure = store.createRun(job.id, "webhook", "claude", null);
  store.updateRun(failure.id, { status: "failed", finishedAt: new Date(options.now()).toISOString() });
  const paused = store.createJob(jobInput({ name: "Paused", enabled: false }), null);
  const skip = store.createRun(paused.id, "webhook", "pi", null, "awaiting_approval");
  assert.throws(() => manager.setAutonomous(true), /heartbeat/);
  manager.setHeartbeat(true);
  await until(manager);
  assert.equal(store.itemRuns(waiting.id).length, 1);
  assert.equal(store.itemRuns(failure.id).length, 1);
  manager.setAutonomous(true);
  advance(5);
  await manager.check();
  const ask = store.itemRuns(failure.id).at(-1)!;
  assert.equal(ask.mode, "ask");
  assert.equal(ask.requestedBy, "Main Chat");
  assert.equal(store.itemRuns(waiting.id).length, 1);
  assert.equal((await waitForFinish(runner, ask.id)).status, "succeeded");
  await manager.shutdown();
  const next = new JobManager(options);
  try {
    advance(5);
    await next.check();
    assert.equal(next.state().autonomous, true);
    // A ready diagnosis is not the owner's decision. Wait for the independent review.
    assert.ok(!next.history().messages.some(m => m.text.includes("Preserve local links")));
    const proposal = store.itemRuns(waiting.id).at(-1)!;
    assert.equal(proposal.mode, "propose");
    assert.equal((await waitForFinish(runner, proposal.id)).status, "succeeded");
    await until(next);
    advance(5);
    await next.check();
    await until(next);
    assert.match(next.history().messages.at(-1)!.text, /clearer plan.*\?/);
    assert.equal(store.getRun(waiting.id)?.status, "awaiting_approval");
    assert.equal(store.getRun(failure.id)?.status, "failed");
    assert.equal(store.itemRuns(waiting.id).length, 2);
    assert.equal(store.itemRuns(failure.id).length, 2);
    assert.equal(store.itemRuns(skip.id).length, 1);
    next.setHeartbeat(false);
    assert.equal(next.state().autonomous, false);
  } finally { await next.shutdown(); }
});

test("independent deployment review requires the selected launcher and active autonomy", async t => {
  const { manager, options, calls } = fixture(t);
  manager.setAgent("pi");
  manager.setHeartbeat(true);
  await until(manager);
  manager.setAutonomous(true);
  options.env.FIXTURE_REVIEW = "HOLD";
  assert.equal(await manager.reviewFix("Inspect the exact patch", "pi:other"), "");
  assert.equal(await manager.reviewFix("Inspect the exact patch", "pi"), "HOLD");
  manager.setAutonomous(false);
  assert.equal(await manager.reviewFix("Inspect the exact patch", "pi"), "");
  assert.deepEqual(calls().map(c => c.review), [true, true]);
  assert.deepEqual(manager.history().messages, []);
});

test("an investigating agent's open choice reaches the owner without starting the plan", async t => {
  const { manager, store, jobInput, runner, advance } = fixture(t);
  const settings = store.getSettings();
  settings.agents.claude!.command = `${process.execPath} ${FAKE_AGENT} recommend {prompt}`;
  store.saveSettings(settings);
  const job = store.createJob(jobInput({ approveRuns: true, agent: "claude" }), null);
  const work = store.createRun(job.id, "webhook", "claude", null, "awaiting_approval");
  manager.setHeartbeat(true);
  await until(manager);
  manager.setAutonomous(true);
  await manager.check();
  const proposal = store.itemRuns(work.id).at(-1)!;
  await waitForFinish(runner, proposal.id);
  const choices = ["Keep local copies", "Use remote files"];
  store.updateRun(proposal.id, { structuredResult: { plan: "decision", headline: "Keep a local copy?",
    summary: "I recommend it for offline access.", choices } });
  advance(5);
  await manager.check();
  await until(manager);
  const question = manager.history().messages.find(m => m.suggestions?.planId === proposal.id)!;
  assert.match(question.text, /^\*\*Keep a local copy\?\*\*\s+I recommend it for offline access\./);
  assert.deepEqual(question.suggestions?.choices, choices);
  assert.equal(manager.attention().plans[proposal.id]?.title, "Keep a local copy?");
  assert.equal(manager.attention().questions.length, 0, "the plan belongs on the item, not a duplicate reminder");
  assert.equal(store.getRun(work.id)?.status, "awaiting_approval");
});

test("a hold asks for direction with draft replies, not authorization, even across a restart", async t => {
  const { manager, store, jobInput, options, advance } = fixture(t);
  const job = store.createJob(jobInput({ approveRuns: true, agent: "claude" }), null);
  const work = store.createRun(job.id, "webhook", "claude", null, "awaiting_approval");
  const proposal = store.createProposal(work, "claude");
  store.updateRun(proposal.id, { status: "succeeded", structuredResult: { plan: "ready" }, summary: "Fix routing and grant access" });
  manager.setHeartbeat(true);
  await until(manager);
  manager.setAutonomous(true);
  const plan = candidate(store, work.id, 1);
  assert.ok(plan?.decision);
  const hold = { run: work.id, action: "hold", reason: "Split them so the fix doesn't expand access.",
    question: "Should we fix routing separately from permissions?", choices: ["Split the fix", "Keep them together"] };
  for (const bad of [{ action: "implement" }, { question: "I recommend splitting" }, { choices: ["Yes", "Yes"] }]) {
    const parsed = readDecision(JSON.stringify({ ...hold, ...bad }), plan);
    assert.ok(!parsed.proceed);
    assert.match(parsed.question, /clearer plan.*\?$/);
  }
  options.env.FIXTURE_REVIEW = JSON.stringify(hold);
  await manager.check();
  await until(manager);
  const message = manager.history().messages.at(-1)!;
  assert.ok(message.text.startsWith(`**${hold.question}**`));
  assert.ok(message.text.includes(hold.reason));
  assert.deepEqual(message.suggestions, { planId: proposal.id, choices: hold.choices });
  assert.deepEqual(manager.since(message.id - 1), [message]);
  await manager.shutdown();
  const next = new JobManager(options);
  try {
    advance(5);
    await next.check();
    await until(next);
    assert.deepEqual(next.history().messages.filter(m => m.suggestions), [message]);
    assert.equal(store.getRun(work.id)?.status, "awaiting_approval");
  } finally { await next.shutdown(); }
});

for (const action of ["implement", "recover"] as const) {
  test(`Main Chat can ${action} a ready plan, never auto-release, and cannot reuse a revoked grant`, async t => {
    const { manager, store, jobInput, options, runner, advance } = fixture(t);
    const settings = store.getSettings();
    settings.agents.claude!.command = `${process.execPath} ${FAKE_AGENT} commit {prompt}`;
    store.saveSettings(settings);
    const job = store.createJob(jobInput({ approveRuns: true, agent: "claude", autoRelease: true,
      checkCommand: "true", verifyCommand: "true", releaseInstructions: "Should not run" }), null);
    const waiting = action === "implement";
    const work = store.createRun(job.id, "webhook", "claude", null, waiting ? "awaiting_approval" : "queued");
    if (!waiting) store.updateRun(work.id, { status: "failed", error: "Bad link", finishedAt: new Date().toISOString() });
    const plan = waiting ? store.createProposal(work, "claude") : store.createFollowUp(work, "claude", "Investigate", "ask");
    const ready = store.updateRun(plan.id, { status: "succeeded", requestedBy: "Chief of Staff", finishedAt: new Date().toISOString(),
      structuredResult: { plan: "ready" }, summary: "Fix the link" });
    manager.setHeartbeat(true);
    await until(manager);
    manager.setAutonomous(true);
    const task = candidate(store, work.id, 1);
    assert.ok(task?.decision);
    assert.equal(readDecision(JSON.stringify({ run: work.id + 1, action, reason: "Safe" }), task).proceed, false);
    assert.equal(readDecision(JSON.stringify({ run: work.id, action: "release", reason: "Safe" }), task).proceed, false);
    store.updateRun(plan.id, { structuredResult: { plan: "decision" } });
    assert.equal(candidate(store, work.id, 1), undefined);
    assert.throws(() => validateDecision(store, task.decision, work), /discussion changed/);
    store.updateRun(plan.id, { structuredResult: ready.structuredResult });
    options.env.FIXTURE_REVIEW = JSON.stringify({ run: work.id, action, reason: "Fixing the broken link is in scope." });
    await manager.check();
    await until(manager);
    const next = store.itemRuns(work.itemId).find(r => r.decision)!;
    assert.equal(next?.decision?.profile, "@manager");
    assert.equal(next.decision?.autoRelease, false);
    const done = next.finishedAt ? next : await waitForFinish(runner, next.id);
    assert.equal(done.status, "succeeded", done.error ?? undefined);
    assert.equal(done.checkStatus, "passed");
    assert.equal(store.itemRuns(work.itemId).some(r => r.mode === "release"), false);
    assert.match(store.getRun(done.id)?.autoReleaseNote ?? "", /only the owner/);
    advance(5);
    await manager.check();
    await until(manager);
    assert.ok(manager.history().messages.some(m => m.text.includes("ready for you to review before release")));
    manager.setAutonomous(false);
    manager.setAutonomous(true);
    assert.throws(() => validateDecision(store, next.decision!, next), /no longer authorized/);
  });
}

test("changes wake Pi early, failures retain the change for retry, and busy ticks don't stack", async t => {
  const { manager, options, advance, store, jobInput, calls } = fixture(t);
  manager.setHeartbeat(true);
  await until(manager);
  const first = manager.state().lastReview;
  const job = store.createJob(jobInput({ approveRuns: true }), null);
  store.createRun(job.id, "manual", "pi", null, "awaiting_approval");
  advance(4); manager.check();
  assert.equal(manager.busyForUpdate(), false);
  options.env.FIXTURE_REVIEW = "fail";
  advance(1); manager.check();
  await until(manager);
  assert.equal(manager.state().lastReview, first);
  assert.ok(manager.state().reviewError);
  options.env.FIXTURE_REVIEW = "One approval needs you.";
  advance(5); await manager.check();
  advance(5); await manager.check();
  await until(manager);
  await manager.check();
  assert.equal(calls().length, 3);
  assert.equal(manager.state().reviewError, null);
  assert.deepEqual(manager.history().messages.map(m => [m.role, m.text]), [["review", "One approval needs you."]]);
  assert.equal(manager.busyForUpdate(), false);
});

test("the owner preempts an automatic review and can redirect a live question without confirming it", async t => {
  const { manager, options } = fixture(t);
  options.env.FIXTURE_REVIEW = "busy";
  manager.setHeartbeat(true);
  await until(manager, () => manager.state().live?.activity === "Reviewing Inbox");
  await manager.send("[confirm]");
  await until(manager, () => !!manager.state().live?.question);
  const { id: turn, question } = manager.state().live!;
  const instead = { turn, id: question!.id };
  await manager.send("Explain the problem first", instead);
  await assert.rejects(manager.send("Duplicate", instead), /no longer/);
  await until(manager);
  assert.equal(manager.state().lastReview, null);
  const messages = manager.history().messages;
  assert.equal(messages.at(-1)?.role, "assistant");
  assert.ok(messages.some(m => m.text === "Explain the problem first"));
  assert.ok(!messages.some(m => m.text === "Confirmed"));
});

test("an unanswered Pi question never stalls hourly reviews or counts as authorization", async t => {
  const { manager, advance, options, calls } = fixture(t);
  manager.setHeartbeat(true);
  await until(manager);
  await manager.send("[confirm]");
  await until(manager, () => !!manager.state().live?.question);
  const pending = manager.state().live!;
  advance(60);
  await manager.check();
  await until(manager, () => manager.state().lastReview === options.now());
  assert.equal(manager.state().live!.id, pending.id);
  assert.equal(manager.state().live!.question!.id, pending.question!.id);
  assert.deepEqual(calls().map(c => c.review), [true, false, true]);
  assert.deepEqual(manager.history().messages.map(m => m.role), ["user"]);
  manager.answer(pending.id, pending.question!.id, { confirmed: false });
  await until(manager);
  assert.equal(manager.history().messages.at(-1)!.text, "Declined.");
});

test("a restart never replays a pending approval; the visible transcript is paginated", async t => {
  const { options, manager, calls, store } = fixture(t);
  for (let i = 0; i < 32; i++) store.db.prepare("INSERT INTO manager_messages(role,text,at) VALUES ('user',?,?)").run(`message ${i}`, i);
  await manager.send("[confirm]");
  await until(manager, () => !!manager.state().live?.question);
  assert.equal(databaseBusy(options.stateDir), true);
  const saved = store.db.prepare("SELECT value FROM settings WHERE key='jobManager'").get()!;
  await manager.shutdown();
  assert.equal(databaseBusy(options.stateDir), false);
  assert.match(manager.history().messages.at(-1)!.text, /server restart/);
  store.db.prepare("UPDATE settings SET value=? WHERE key='jobManager'").run(String(saved.value));
  const next = new JobManager(options);
  assert.equal(next.state().live, null);
  assert.equal(next.history().hasEarlier, true);
  assert.match(next.history().messages.at(-1)!.text, /interrupted/);
  assert.equal(next.history(next.history().messages[0]!.id).messages[0]?.text, "message 0");
  assert.equal(calls().length, 1);
  await next.shutdown();
});

async function serverFixture(t: TestContext) {
  const ctx = fixture(t);
  const { manager, options, runner, store } = ctx;
  const config = { ...loadConfig({}), stateDir: options.stateDir, repoRoots: [ctx.root] };
  const scheduler = new Scheduler(() => {});
  const chats = new ChatRunner({ store, stateDir: config.stateDir, repos: runner.repos });
  const server = createServer(createApp({ config, manager, runner, chats, scheduler, store }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = options.serverOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { secret, token } = store.createToken("test");
  const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
  const request = (suffix: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
    fetch(`${base}/api/manager${suffix}`, { method, headers, body: JSON.stringify(body) });
  t.after(async () => { server.close(); server.closeAllConnections(); scheduler.stop(); await chats.shutdown(); });
  return { ...ctx, base, request, token, chats };
}

test("upgrade recovers recent unanswered questions once, not quoted text, superseded choices or release cards", async t => {
  const { store, options, calls } = fixture(t);
  store.db.exec("DELETE FROM settings WHERE key='managerQuestions:v1'");
  const add = store.db.prepare("INSERT INTO manager_messages(role,text,at) VALUES (?,?,1)");
  add.run("assistant", "May I do the older task?");
  add.run("user", "No.");
  add.run("assistant", "Which intermediate step should I take?");
  add.run("assistant", "**Should I enable manual releases for three projects?** I recommend yes.");
  add.run("review", "The test printed 'Should I restart?'");
  add.run("review", "```md\nShould I restart?\n```");
  add.run("review", "**Should we release the [changes for Photos](/runs/8) or hold them?**");
  add.run("review", "How should we proceed? [View plan](/runs/10)");
  add.run("review", "Should I check [the receipts](/runs/7) against billing? I recommend that first.");
  const after = new JobManager(options);
  try {
    const { questions } = after.attention();
    assert.deepEqual(questions.map(q => q.title), ["Should I check the receipts against billing?", "Should I enable manual releases for three projects?"]);
    assert.equal(calls().length, 0);
    store.db.prepare("UPDATE manager_questions SET dismissed=1 WHERE message_id=?").run(questions[0]!.messageId);
    add.run("review", "Would you like me to check again?");
    const reopened = new JobManager(options);
    try { assert.deepEqual(reopened.attention().questions, questions.slice(1)); } finally { await reopened.shutdown(); }
  } finally { await after.shutdown(); }
});

test("a finished prose question stays visible across unrelated turns and restart; replying is scoped, not a decision", async t => {
  const { manager, request, store, options } = await serverFixture(t);
  const send = (message: string, requestId: string, extra = {}) => request("/assignments", { message, requestId, ...extra });
  await send("[owner-choice]", "readiness");
  await until(manager);
  const { questions, decisions, waiting } = manager.attention();
  assert.deepEqual(decisions, []);
  assert.equal(waiting, true);
  assert.equal(questions[0]?.title, "Should I enable manual releases for the site?");
  assert.match(questions[0]!.detail, /^I recommend yes/);
  assert.equal(questions[0]?.assignmentId, 1);
  const replyTo = questions[0]!.messageId;
  await send("[intermediate-question]", "unrelated");
  await until(manager);
  assert.deepEqual(manager.attention().questions, questions);
  const restarted = new JobManager(options);
  try { assert.deepEqual(restarted.attention().questions, questions); } finally { await restarted.shutdown(); }
  const dismiss = (dismissed: boolean) => request(`/questions/${replyTo}/dismissed`, { dismissed });
  assert.equal((await dismiss(true)).status, 200);
  assert.equal(manager.attention().waiting, false);
  assert.equal((await send("No", "stale-reply", { replyTo })).status, 409);
  assert.equal((await dismiss(false)).status, 200);
  assert.equal((await send("No", "mixed-target", { replyTo, followUpOf: 2 })).status, 400);
  const reply = () => send("Not now [owner-response]", "real-reply", { replyTo });
  assert.equal((await reply()).status, 200);
  await until(manager);
  assert.equal((await reply()).status, 200, "retry is idempotent");
  assert.equal((await send("No", "later-reply", { replyTo })).status, 409);
  assert.equal((await dismiss(true)).status, 409);
  assert.deepEqual(manager.attention().questions, []);
  assert.equal(manager.assignment(3).messages.at(-1)?.text, "Understood the particular question.");
  assert.equal(manager.assignments.list().length, 3);
  assert.equal(store.listRuns().length, 0);
});

test("an unsent answer returns to the Inbox; an interrupted answer links to its receipt and cannot be replayed", async t => {
  const { manager, request, calls } = await serverFixture(t);
  await request("/assignments", { message: "[owner-choice]", requestId: "open-choice" });
  await until(manager);
  const replyTo = manager.attention().questions[0]!.messageId;
  const path = `/questions/${replyTo}`;
  const reply = (message: string, requestId: string) => request("/assignments", { message, requestId, replyTo });
  const pump = manager.assignments.pump.bind(manager.assignments);
  manager.assignments.pump = () => {};
  const queued = await reply("Not now", "before-start");
  assert.equal(queued.status, 200);
  assert.equal(manager.attention().questions.length, 0);
  assert.equal(manager.assignments.cancel("queued:2"), true);
  assert.equal(manager.attention().questions[0]?.messageId, replyTo);
  assert.equal(calls().length, 1);
  manager.assignments.pump = pump;
  await reply("[exit]", "after-start");
  await until(manager);
  assert.match(manager.attention().questions[0]!.detail, /Check what ran/);
  const state = await (await request(path)).json() as { response: { id: number; status: string } };
  assert.deepEqual(state.response, { id: 3, status: "failed" });
  assert.equal((await reply("Try it", "no-replay")).status, 409);
  manager.assignments.pump = () => {};
  await request("/assignments", { message: "Check what happened", requestId: "check-first", followUpOf: 3 });
  assert.equal(manager.assignments.cancel("queued:4"), true);
  assert.deepEqual(await (await request(path)).json(), state, "an unsent follow-up preserves the original failed attempt");
  assert.equal((await reply("Try it", "still-no-replay")).status, 409);
  assert.equal(calls().length, 2);
  assert.equal((await request(path + "/dismissed", { dismissed: true })).status, 200);
  assert.equal(manager.attention().questions.length, 0);
  assert.equal((await request("/questions/1")).status, 404, "arbitrary messages are not questions");
});

test("reviews can ask for direction; an assignment follow-up clears only the originating question", async t => {
  const { manager, request, options } = await serverFixture(t);
  options.env.FIXTURE_REVIEW = "Should we change the default? I recommend waiting.";
  manager.setHeartbeat(true);
  await until(manager, () => manager.history().messages.length > 0);
  await until(manager);
  await request("/assignments", { message: "[owner-choice]", requestId: "another-choice" });
  await until(manager);
  assert.equal(manager.attention().questions.length, 2);
  await request("/assignments", { message: "Leave this as-is.", requestId: "follow-this", followUpOf: 1 });
  await until(manager);
  assert.deepEqual(manager.attention().questions.map(q => q.title), ["Should we change the default?"]);
});

test("Main Chat links actual native dispatch receipts, not model prose or unrelated jobs", async t => {
  const { manager, request, store, jobInput, runner } = await serverFixture(t);
  const job = store.createJob(jobInput(), null);
  runner.pump = () => {};
  manager.reportChanges();
  await request("/assignments", { message: "[dispatch]", requestId: "dispatch-1" });
  await until(manager);
  const run = store.listRuns()[0]!;
  assert.ok(run);
  store.createRun(job.id, "manual", "pi", null);
  assert.deepEqual(manager.assignment(1).assignment.runs, [{ id: run.id, itemId: run.itemId, status: "queued" }]);
  store.updateRun(run.id, { status: "succeeded", summary: "Done" });
  manager.reportChanges();
  assert.equal(manager.assignment(1).assignment.latestRun?.status, "succeeded");
  assert.equal(manager.assignment(1).messages.at(-1)?.role, "review");
  assert.match(manager.assignment(1).messages.at(-1)!.text, /runs\/1/);
  store.db.exec("UPDATE manager_assignments SET status='running' WHERE id=1");
  assert.equal(manager.attention().handling.length, 1, "a coordinator can still be working after all dispatched jobs finish");
  store.updateRun(run.id, { status: "running" });
  assert.equal(manager.attention().handling.length, 0, "the active run already has a row");
});

test("quiet work warns once, never replays and rearms on real progress", async t => {
  const { manager, options, advance, store, jobInput, request } = await serverFixture(t);
  const { monitorWork } = await import("../src/work-monitor.ts");
  const job = store.createJob(jobInput(), null);
  const start = options.now();
  const run = store.createRun(job.id, "manual", "pi", null);
  store.updateRun(run.id, { status: "running", startedAt: new Date(start).toISOString() });
  const cmd = store.createRun(job.id, "manual", "command", null, "queued", "command");
  store.updateRun(cmd.id, { status: "running", startedAt: new Date(start).toISOString() });
  await request("/assignments", { message: "[confirm]", requestId: "prompted" });
  await until(manager, () => manager.assignments.waiting);
  const check = (progress?: number) => monitorWork(store, options.now(), () => progress);
  assert.equal(check(), 0);
  advance(31);
  assert.equal(check(), 1, "a pending decision and a quiet command are not stalls");
  assert.match(manager.history().messages.at(-1)!.text, /no visible progress/);
  assert.equal(check(), 0);
  const resumed = options.now();
  assert.equal(check(resumed), 0);
  advance(31);
  assert.equal(check(resumed), 1);
  assert.equal(store.listRuns().length, 2);
  assert.equal(store.getRun(run.id)?.status, "running");
});

test("a lost launcher handshake is retried once, but an interrupted prompt is never replayed", async t => {
  const { manager, options, request, calls, store } = await serverFixture(t);
  options.env.FIXTURE_CONNECT_ONCE = path.join(options.stateDir, "missed");
  await request("/assignments", { requestId: "connect-once", message: "Hello" });
  await until(manager);
  assert.equal(manager.assignments.list()[0]?.status, "completed");
  assert.equal(store.db.prepare("SELECT connect_retries FROM manager_assignments WHERE id=1").get()!.connect_retries, 1);
  await request("/assignments", { requestId: "already-dispatched", message: "[exit]" });
  await until(manager);
  assert.equal(manager.assignments.list()[1]?.status, "failed");
  assert.equal(calls().length, 2);
});

test("a pending or declined follow-up blocks autonomous repair of that attempt, not unrelated work", async t => {
  const { request, store, jobInput, manager } = await serverFixture(t);
  const job = store.createJob(jobInput(), null);
  const fail = () => store.updateRun(store.createRun(job.id, "webhook", "pi", null).id, { status: "failed" });
  const first = fail();
  const second = fail();
  await request("/assignments", { requestId: "manual-choice", message: "Review" });
  await until(manager);
  assert.equal(candidate(store, first.id, 1)?.kind, "ask");
  store.db.prepare("UPDATE manager_assignments SET decision=? WHERE id=1")
    .run(JSON.stringify({ runId: first.id, revision: "test" }));
  assert.equal(candidate(store, first.id, 1), undefined);
  assert.equal((await request("/assignments/1/decision", { revision: "test", accept: false })).status, 200);
  assert.equal(candidate(store, first.id, 1), undefined);
  assert.equal(candidate(store, second.id, 1)?.kind, "ask");
});

test("a durable owner decision survives restart, refuses changed tasks and can only launch once", async t => {
  const { manager, options, store, request, jobInput, runner } = await serverFixture(t);
  const job = store.createJob(jobInput(), null);
  const draft = async (requestId: string) => {
    await request("/assignments", { requestId, message: "[request]" });
    await until(manager);
    return manager.assignments.list().at(-1)!.decision!;
  };
  const first = await draft("first-approval");
  assert.equal(first.instructions, "Inspect rounding");
  assert.equal(databaseBusy(options.stateDir), false);
  assert.equal(manager.attention().waiting, true);
  const another = new JobManager(options);
  assert.deepEqual(another.assignments.list()[0]?.decision, first);
  await another.shutdown();
  assert.ok(!manager.history().messages.at(-1)?.text.includes("pi-jobs-request"));
  store.updateJob(job.id, jobInput({ pushBranch: true }), null);
  const decide = (id: number, revision: string, accept = true) => request(`/assignments/${id}/decision`, { revision, accept });
  assert.equal((await decide(1, first.revision)).status, 409);
  assert.equal((await decide(1, first.revision, false)).status, 200);
  assert.equal(store.listRuns().length, 0);
  const current = await draft("second-approval");
  assert.equal(current.push, true);
  runner.pump = () => {};
  assert.equal((await decide(2, current.revision)).status, 200);
  assert.equal((await decide(2, current.revision)).status, 409);
  assert.equal(store.listRuns().length, 1);
  assert.equal(manager.assignments.list().at(-1)?.runId, store.listRuns()[0]!.id);
  const thread = await (await request("/assignments/2")).json() as ReturnType<JobManager["assignment"]>;
  assert.equal(thread.assignment.success, "Receipt matches the total");
  assert.equal(thread.assignment.latestRun?.status, "queued");
  assert.equal(thread.assignment.itemId, store.listRuns()[0]!.itemId);
  assert.ok(thread.messages.every(m => m.assignmentId === 2));
  assert.equal((await request("/assignments/999")).status, 404);
});

test("Main Chat accepts independent owner messages during decisions without steering, replay or credential sharing", async t => {
  const { manager, request, store, base, calls, options } = await serverFixture(t);
  const start = (message: string, requestId: string, extra = {}) => request("/assignments", { message, requestId, ...extra });
  const first = await start("[confirm]", "start-one");
  assert.deepEqual(await first.json(), { id: 1 });
  await until(manager, () => manager.assignments.waiting);
  const question = manager.state().assignments![0]!.live!;
  assert.equal(manager.state().live, null);
  assert.equal(manager.attention().waiting, true);
  assert.ok(databaseBusy(options.stateDir));
  assert.deepEqual(await (await start("[confirm]", "start-one")).json(), { id: 1 });
  assert.equal((await start("another", "start-one")).status, 409);
  assert.equal((await start("another", "start-one-2", { followUpOf: 1 })).status, 409);
  assert.equal((await start("another", "start-one-3", { confirmed: true })).status, 400);
  const { secret } = store.createToken("second");
  const other = await fetch(base + "/api/manager/assignments", {
    method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
    body: JSON.stringify({ message: "[auth]", requestId: "start-one" }),
  });
  assert.deepEqual(await other.json(), { id: 2 });
  await until(manager, () => manager.assignments.list()[1]?.status === "completed");
  assert.equal(manager.history().messages.at(-1)?.assignmentId, 2);
  assert.match(manager.history().messages.at(-1)!.text, /jobs: 200; manager: 403; tokens: 403/);
  assert.notEqual(calls()[0].id, calls()[1].id);
  assert.equal((await request("/answer", { turn: "wrong", id: question.question!.id, confirmed: true })).status, 409);
  assert.equal(manager.assignments.list()[0]?.status, "waiting");
  const approval = { turn: question.id, id: question.question!.id, confirmed: false };
  assert.equal((await request("/answer", approval)).status, 200);
  assert.equal((await request("/answer", approval)).status, 409);
  await until(manager);
  assert.equal(databaseBusy(options.stateDir), false);
  assert.deepEqual(manager.assignments.list().map(a => a.status), ["completed", "completed"]);
  assert.equal((await request("/assignments")).status, 200);
  assert.equal((await start("Explain", "follow-up", { followUpOf: 2 })).status, 200);
  await until(manager);
  assert.notEqual(calls()[2].id, calls()[1].id, "a different device never inherits the private session");
});

test("assignments survive a restart without replaying started work and honor revocation", async t => {
  const { manager, store, request, token, options, calls } = await serverFixture(t);
  await request("/assignments", { message: "[confirm]", requestId: "restart-me" });
  await until(manager, () => manager.assignments.waiting);
  store.deleteToken(token.id);
  const live = structuredClone(manager.assignments.list()[0]!.live!);
  assert.throws(() => manager.answer(live.id, live.question!.id, { confirmed: true }), /revoked/);
  await manager.shutdown();
  // Simulate a lost acknowledgment at shutdown and one untouched request.
  store.db.exec("UPDATE manager_assignments SET status='running'");
  store.db.exec(`INSERT INTO manager_assignments(owner,request_id,fingerprint,session,title,status,launcher,created_at,updated_at)
    SELECT owner,'unstarted',fingerprint,session,title,'queued',launcher,created_at,updated_at FROM manager_assignments WHERE id=1`);
  const next = new JobManager(options);
  try {
    assert.equal(next.assignments.list()[0]?.status, "interrupted");
    assert.throws(() => next.answer(live.id, live.question!.id, { confirmed: true }), /no longer/);
    next.assignments.pump();
    await until(next);
    assert.equal(next.assignments.list()[1]?.status, "failed");
    assert.equal(calls().length, 1);
  } finally { await next.shutdown(); }
});

test("only personal tokens can see the session or reply; the Pi process gets live jobs access, not the manager API", async t => {
  const { manager, chats, request, base, jobInput, store } = await serverFixture(t);
  store.createJob(jobInput(), null);
  assert.equal((await fetch(`${base}/api/manager/stream`)).status, 401);
  chats.authenticateTurn = () => ({ chatId: 1, turnId: 1, readOnly: false });
  assert.equal((await fetch(`${base}/api/manager`, { headers: { authorization: "Bearer test-chat" } })).status, 403);
  assert.equal((await request("", { agent: "codex" }, "PATCH")).status, 400);
  assert.equal((await request("", { agent: "pi" }, "PATCH")).status, 200);
  assert.equal((await request("/messages", { message: "[auth]" })).status, 200);
  assert.equal((await request("/messages", { message: "second" })).status, 409);
  await until(manager);
  assert.equal(manager.history().messages.at(-1)?.text, "jobs: 200; manager: 403; tokens: 403; preview: 200");
});

test("the manager sees safe workspace fields and can change defaults, not credentials or launch commands", async t => {
  const { manager, request, jobInput, store } = await serverFixture(t);
  store.createJob(jobInput(), null);
  await request("/messages", { message: "[access]" });
  await until(manager);
  assert.deepEqual(JSON.parse(manager.history().messages.at(-1)!.text), {
    allowed: 200, disallowed: 403, report: 403, edit: 403, exportWorkspace: 403, privateFields: false,
    readFlow: 200, writeFlow: 403, importFlow: 403, knowsFlow: true,
  });
  assert.equal(store.getSettings().maxConcurrent, 3);
  assert.ok(store.getSettings().agents.pi!.command.includes("pi-manager"));
});

test("a settled review survives a nonzero exit during cleanup; a timed out dialog cannot be reused", async t => {
  const { manager, options } = fixture(t);
  options.env.FIXTURE_REVIEW = "slow-shutdown";
  manager.setHeartbeat(true);
  await until(manager);
  assert.equal(manager.state().lastReview, options.now());
  await manager.send("[timeout]");
  await until(manager);
  assert.equal(manager.state().live, null);
  assert.equal(manager.history().messages.at(-1)?.text, "Stopped.");
});

test("steering continues the current Pi session, including while connecting, and cannot cross turns or tokens", async t => {
  const { manager, request, calls, store, base } = await serverFixture(t);
  assert.equal((await request("/messages", { message: "[hang]" })).status, 200);
  const turn = manager.state().live!.id;
  const steer = (message: string) => request("/steer", { turn, message });
  assert.equal((await request("/steer", { turn: "stale", message: "Wrong turn" })).status, 409);
  assert.equal((await request("/steer", { turn, message: "yes", confirmed: true })).status, 400);
  assert.equal((await steer(" ")).status, 400);
  assert.equal((await steer("x".repeat(20001))).status, 400);
  const other = store.createToken("other");
  const attempt = await fetch(`${base}/api/manager/steer`, { method: "POST",
    headers: { authorization: `Bearer ${other.secret}`, "content-type": "application/json" },
    body: JSON.stringify({ turn, message: "Not your turn" }) });
  assert.equal(attempt.status, 403);
  assert.equal((await steer("[more]")).status, 200);
  await until(manager, () => manager.state().live?.queued?.length === 0);
  assert.equal(manager.state().live?.id, turn);
  assert.equal((await steer("/focus\nonly the search bug")).status, 200);
  await until(manager);
  assert.deepEqual(manager.history().messages.map(m => m.text),
    ["[hang]", "[more]", "/focus\nonly the search bug", "Steered: /focus\nonly the search bug"]);
  assert.equal((await steer("Too late")).status, 409);
  assert.equal((await request("/messages", { message: "Continue" })).status, 200);
  await until(manager);
  assert.equal(calls().length, 1, "no stop or relaunch");
});

test("unconfirmed steers are visible across reconnects and cannot spill into the next turn", async t => {
  const { manager, request, calls } = await serverFixture(t);
  await request("/messages", { message: "[hang]" });
  const turn = manager.state().live!.id;
  const steer = (message: string) => request("/steer", { turn, message });
  for (const text of ["[reject]", "[handled]"]) {
    assert.equal((await steer(text)).status, 200);
    await until(manager, () => manager.state().live?.queued?.length === 0);
    assert.match(manager.history().messages.at(-1)!.text, /didn’t queue/);
  }
  for (let i = 0; i < 8; i++) assert.equal((await steer("[pending]")).status, 200);
  assert.equal((await steer("Too many")).status, 409);
  const snapshot = await (await request("")).json() as ManagerFrame;
  assert.deepEqual(snapshot.live?.queued, snapshot.messages.slice(-8).map(m => m.id));
  await request("/cancel", { turn });
  await until(manager);
  assert.ok(manager.history().messages.some(m => m.text.includes("before Pi confirmed")));
  await request("/messages", { message: "[hang]" });
  await request("/steer", { turn: manager.state().live!.id, message: "[late]" });
  await until(manager);
  assert.match(manager.history().messages.at(-1)!.text, /before Pi confirmed/);
  await request("/messages", { message: "Fresh" });
  await until(manager);
  assert.equal(calls().length, 3);
});

test("owner turns share a running Pi process; changing token rotates it without losing the session", async t => {
  const { manager, request, base, store, calls } = await serverFixture(t);
  for (const message of ["[split]", "Next"]) {
    assert.equal((await request("/messages", { message })).status, 200);
    await until(manager);
  }
  assert.equal(calls().length, 1);
  assert.match(manager.history().messages.at(-1)!.text, /latest build/);
  const other = store.createToken("another browser");
  const response = await fetch(`${base}/api/manager/messages`, {
    method: "POST", headers: { authorization: `Bearer ${other.secret}`, "content-type": "application/json" },
    body: JSON.stringify({ message: "From another device" }),
  });
  assert.equal(response.status, 200);
  await until(manager);
  assert.equal(calls().length, 2);
  assert.equal(calls()[0].id, calls()[1].id);
  assert.equal(manager.history().messages.length, 6);
});

test("a browser can reconnect to a live confirmation; stale and ambiguous responses never approve", async t => {
  const { request, manager, store, token } = await serverFixture(t);
  const first = await request("/stream");
  assert.match(first.headers.get("content-type")!, /event-stream/);
  await first.body!.cancel();
  await request("/messages", { message: "[confirm]" });
  await until(manager, () => !!manager.state().live?.question);
  const stream = await request("/stream");
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  const frame = JSON.parse((await reader.read()).value!.slice(6)) as ManagerFrame;
  const question = { turn: frame.live!.id, id: frame.live!.question!.id };
  assert.equal(frame.live?.question?.method, "confirm");
  assert.equal((await request("/steer", { turn: question.turn, message: "yes" })).status, 409);
  assert.equal(manager.state().live?.question?.id, question.id);
  assert.equal((await request("/answer", { ...question, confirmed: true, value: "No" })).status, 400);
  assert.equal((await request("/answer", { ...question, turn: "stale", confirmed: true })).status, 409);
  assert.equal((await request("/answer", { ...question, confirmed: false })).status, 200);
  assert.equal((await request("/answer", { ...question, confirmed: true })).status, 409);
  await until(manager);
  assert.equal(manager.history().messages.at(-1)?.text, "Declined.");
  store.deleteToken(token.id);
  manager.emit("change");
  while (!(await reader.read()).done) { /* drain the preceding frames */ }
  assert.equal(manager.listenerCount("change"), 0);
});

test("autonomous mode passes PI_JOBS_AUTONOMOUS only to Main Chat turns and rotates the RPC process on toggle", async t => {
  const { manager, request, calls } = await serverFixture(t);
  await request("/messages", { message: "Check queue" });
  await until(manager);
  assert.equal(calls().at(-1)?.autonomous, undefined);

  manager.setHeartbeat(true);
  await until(manager);
  manager.setAutonomous(true);
  await request("/messages", { message: "Start work" });
  await until(manager);
  assert.equal(calls().at(-1)?.autonomous, true);

  await request("/assignments", { message: "Parallel work", requestId: "auto-assign-1" });
  await until(manager);
  assert.equal(calls().at(-1)?.autonomous, true);

  manager.setAutonomous(false);
  await request("/messages", { message: "Confirm first" });
  await until(manager);
  assert.equal(calls().at(-1)?.autonomous, undefined);
});

test("fullAuto unattended triage dispatches worktree tasks for findings, closes superseded items, enforces write boundaries, auto-declines dialogs and rests quietly when unchanged", async t => {
  const { manager, store, jobInput, options, runner, advance, calls } = await serverFixture(t);
  const { publishReport, listFindings } = await import("../src/workspace-reports.ts");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  runner.pump = () => {};

  const reviewJob = store.createJob(jobInput({ name: "Nightly improvement review" }), null);
  const reviewRun = store.updateRun(store.createRun(reviewJob.id, "schedule", "pi", null).id, { status: "succeeded" });
  const outDir = path.join(options.stateDir, "report-src");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "report.md"), "# Review\nFound disconnect leak.\n");
  writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    title: "Nightly review",
    outcome: "issues",
    report: "report.md",
    artifacts: [],
    coverage: [],
    findings: [{ key: "ktima/disconnect", title: "Collect receipts after disconnect", detail: "Stream aborts early", evidence: [] }],
    verified: [],
  }));
  publishReport(store, options.stateDir, reviewRun, outDir, false);
  const finding = listFindings(store)[0]!;
  assert.ok(finding);

  const coderJob = store.createJob(jobInput({ name: "Coder (Ktima)", approveRuns: false, autoRelease: false }), null);
  const investigatorJob = store.createJob(jobInput({ name: "Failure investigator" }), null);
  const staleDiag = store.updateRun(store.createRun(investigatorJob.id, "manual", "pi", null).id, {
    status: "succeeded",
    structuredResult: { verdict: "needs_decision", headline: "Raise timeout to 60m (already applied)" },
    summary: "Verdict: needs_decision",
  });
  const cmdJob = store.createJob(jobInput({ name: "Prod command", kind: "command", command: "true", prompt: "" }), null);
  const reviewCandidate = store.updateRun(store.createRun(coderJob.id, "manual", "pi", null).id, {
    status: "succeeded", commits: 1, headCommit: "1234567", summary: "Verdict: implemented",
  });

  manager.setHeartbeat(true);
  await until(manager);
  manager.setAutonomous(true);

  // First ensure an unexpected confirm dialog in unattended triage is auto-declined without parking a question.
  options.env.FIXTURE_TRIAGE_SCRIPT = JSON.stringify({ testDialogDecline: true });
  manager.setFullAuto(true);
  await until(manager);
  assert.equal(manager.attention().waiting, false, "unattended triage never parks an interactive confirmation");

  // Now run the full triage script verifying write boundaries, finding dispatch + link, and stale diagnostic closure.
  options.env.FIXTURE_TRIAGE_SCRIPT = JSON.stringify({
    checkForbidden: { cmdJobId: cmdJob.id, releaseRunId: reviewCandidate.id },
    finding: { jobId: reviewJob.id, id: finding.id, lastRunId: finding.lastRunId, coderJobId: coderJob.id },
    closeRunIds: [staleDiag.id],
    reply: "Queued a worktree fix for Scout receipts and closed the superseded timeout note.",
  });
  // Trigger a fresh change so triage runs with the action script.
  const extraDiag = store.updateRun(store.createRun(investigatorJob.id, "manual", "pi", null).id, {
    status: "succeeded",
    structuredResult: { verdict: "needs_decision", headline: "Another superseded note" },
    summary: "Verdict: needs_decision",
  });
  options.env.FIXTURE_TRIAGE_SCRIPT = JSON.stringify({
    checkForbidden: { cmdJobId: cmdJob.id, releaseRunId: reviewCandidate.id },
    finding: { jobId: reviewJob.id, id: finding.id, lastRunId: finding.lastRunId, coderJobId: coderJob.id },
    closeRunIds: [staleDiag.id, extraDiag.id],
    reply: "Queued a worktree fix for Scout receipts and closed the superseded timeout notes.",
  });
  advance(6);
  await manager.check();
  await until(manager);
  delete options.env.FIXTURE_TRIAGE_SCRIPT;

  const latestMsg = manager.history().messages.at(-1)!;
  assert.equal(latestMsg.role, "review");
  assert.match(latestMsg.text, /"putSettings":403/);
  assert.match(latestMsg.text, /"runCommand":403/);
  assert.match(latestMsg.text, /"releaseRun":403/);
  assert.equal(listFindings(store).length, 0, "finding linked to newly dispatched Coder worktree item");
  assert.ok(store.getRun(staleDiag.id)?.closedAt, "superseded diagnostic item closed");
  assert.ok(store.getRun(extraDiag.id)?.closedAt, "second diagnostic item closed");

  // Once the post-action snapshot settles, steady-state 5-minute ticks make zero redundant triage calls!
  advance(6);
  await manager.check();
  await until(manager);
  const settledCalls = calls().length;
  advance(6);
  await manager.check();
  await until(manager);
  assert.equal(calls().length, settledCalls, "steady-state unchanged queue makes zero redundant triage turns");
});

test("fullAuto releases verified candidates, auto-rebases behind branches, withholds missing-verify or hook-touching runs, and revokes on toggle", async t => {
  const { execFileSync } = await import("node:child_process");
  const { chmodSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { git } = await import("./helpers.ts");
  const { manager, store, jobInput, runner, repo, root } = fixture(t);

  const remote = path.join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");

  const agentScript = path.join(root, "pi-ship");
  writeFileSync(agentScript, [
    "#!/bin/sh",
    "set -eu",
    "if test -n \"${PI_JOBS_RELEASE_COMMIT:-}\"; then",
    "  git push -q origin HEAD:main",
    "  echo Released",
    "else",
    "  git fetch -q origin main",
    "  git rebase -q origin/main",
    "  echo rebased-$(date +%s%N) >> rebased.txt",
    "  echo 'Verdict: implemented'",
    "fi",
    "",
  ].join("\n"));
  chmodSync(agentScript, 0o755);
  const settings = store.getSettings();
  settings.agents.claude!.command = `'${agentScript}' {prompt}`;
  store.saveSettings(settings);

  const verifiedJob = store.createJob(jobInput({
    name: "Support triage (Myai)",
    agent: "claude",
    autoRelease: false,
    checkCommand: "true",
    verifyCommand: "test -n \"$PI_JOBS_RELEASE_COMMIT\"",
    releaseInstructions: "Push HEAD to origin/main",
  }), null);
  const unverifiedJob = store.createJob(jobInput({
    name: "Coder (Myai)",
    agent: "claude",
    autoRelease: false,
    checkCommand: "true",
    verifyCommand: null,
    releaseInstructions: "Push HEAD to origin/main",
  }), null);

  function makeBranchCommit(branchName: string, relFile: string, content: string): { base: string; head: string } {
    const base = git(remote, "rev-parse", "main");
    const wt = path.join(root, branchName);
    git(repo, "fetch", "-q", "origin", "main");
    git(repo, "worktree", "add", "-q", "-b", branchName, wt, base);
    const full = path.join(wt, relFile);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
    git(wt, "add", "-A");
    git(wt, "-c", "user.name=Test", "-c", "user.email=t@example.test", "commit", "-qm", `Add ${relFile}`);
    const head = git(wt, "rev-parse", "HEAD");
    git(repo, "worktree", "remove", "--force", wt);
    return { base, head };
  }

  // Create two sibling verified candidates at the same base commit, one unverified candidate, and one hook-touching candidate.
  const c1 = makeBranchCommit("cand-1", "feature-one.txt", "one\n");
  const c2 = makeBranchCommit("cand-2", "feature-two.txt", "two\n");
  const cNoVerify = makeBranchCommit("cand-noverify", "coder.txt", "three\n");
  const cHook = makeBranchCommit("cand-hook", ".github/workflows/ci.yml", "name: ci\n");

  const run1 = store.updateRun(store.createRun(verifiedJob.id, "manual", "claude", null).id, {
    status: "succeeded", branch: "cand-1", baseCommit: c1.base, headCommit: c1.head, commits: 1,
    checkStatus: "passed", structuredResult: { verdict: "implemented", headline: "Feature one" }, summary: "Verdict: implemented",
  });
  const run2 = store.updateRun(store.createRun(verifiedJob.id, "manual", "claude", null).id, {
    status: "succeeded", branch: "cand-2", baseCommit: c2.base, headCommit: c2.head, commits: 1,
    checkStatus: "passed", structuredResult: { verdict: "fixed", headline: "Feature two" }, summary: "Verdict: fixed",
  });
  const runNoVerify = store.updateRun(store.createRun(unverifiedJob.id, "manual", "claude", null).id, {
    status: "succeeded", branch: "cand-noverify", baseCommit: cNoVerify.base, headCommit: cNoVerify.head, commits: 1,
    checkStatus: "passed", structuredResult: { verdict: "implemented", headline: "Coder branch" }, summary: "Verdict: implemented",
  });
  const runHook = store.updateRun(store.createRun(verifiedJob.id, "manual", "claude", null).id, {
    status: "succeeded", branch: "cand-hook", baseCommit: cHook.base, headCommit: cHook.head, commits: 1,
    checkStatus: "passed", structuredResult: { verdict: "fixed", headline: "Workflow tweak" }, summary: "Verdict: fixed",
  });

  manager.setHeartbeat(true);
  await until(manager);
  manager.setAutonomous(true);

  // Set state to fullAuto directly before testing `runner.tryFullAutoRelease` step-by-step without racing background check().
  store.db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('jobManager', ?)")
    .run(JSON.stringify({ heartbeat: true, autonomous: true, fullAuto: true, generation: 9 }));

  // 1. Unverified job (no verifyCommand) and workflow-touching candidate are withheld!
  assert.equal(await runner.tryFullAutoRelease(runNoVerify), null);
  assert.equal(await runner.tryFullAutoRelease(runHook), null);
  assert.match(store.getRun(runHook.id)?.autoReleaseNote ?? "", /checks, hooks or workflows/);

  // 2. First clean verified candidate ships directly to origin/main!
  const firstOutcome = await runner.tryFullAutoRelease(run1);
  assert.equal(firstOutcome?.action, "released");
  const rel1 = await waitForFinish(runner, firstOutcome!.run.id);
  assert.equal(rel1.status, "succeeded", rel1.error ?? undefined);
  assert.equal(git(remote, "rev-parse", "main"), c1.head);

  // 3. Second sibling candidate is now behind origin/main by 1 commit: it auto-rebases in a worktree, passes checkCommand, and then auto-releases!
  const release2Done = new Promise<import("../src/store.ts").Run>(resolve => {
    runner.on("finished", r => {
      if (r.itemId === run2.itemId && r.mode === "release") resolve(r);
    });
  });
  const secondOutcome = await runner.tryFullAutoRelease(run2);
  assert.equal(secondOutcome?.action, "rebasing");
  const shipped2 = await release2Done;
  assert.equal(shipped2.status, "succeeded", shipped2.error ?? undefined);
  assert.notEqual(git(remote, "rev-parse", "main"), c1.head, "origin/main advanced to the rebased & rechecked second feature");

  // 4. Revoking fullAuto (bumping generation) immediately invalidates any queued fullAuto release decision before execution!
  const c3 = makeBranchCommit("cand-3", "feature-three.txt", "three\n");
  const run3 = store.updateRun(store.createRun(verifiedJob.id, "manual", "claude", null).id, {
    status: "succeeded", branch: "cand-3", baseCommit: c3.base, headCommit: c3.head, commits: 1,
    checkStatus: "passed", structuredResult: { verdict: "fixed", headline: "Feature three" }, summary: "Verdict: fixed",
  });
  const realPump = runner.pump.bind(runner);
  runner.pump = () => {};
  const thirdOutcome = await runner.tryFullAutoRelease(run3);
  assert.equal(thirdOutcome?.action, "released", store.getRun(run3.id)?.autoReleaseNote ?? "no note");
  store.db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('jobManager', ?)")
    .run(JSON.stringify({ heartbeat: true, autonomous: true, fullAuto: false, generation: 10 }));
  const revokedFinish = waitForFinish(runner, thirdOutcome!.run.id);
  runner.pump = realPump;
  realPump();
  const failedRel = await revokedFinish;
  assert.equal(failedRel.status, "failed");
  assert.match(failedRel.error ?? "", /no longer authorized/);
});
