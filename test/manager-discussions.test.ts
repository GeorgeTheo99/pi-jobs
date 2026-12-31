import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { realpathSync } from "node:fs";
import { fixture, profile } from "./agent-fixture.ts";
import { git } from "./helpers.ts";
import { threadView } from "../src/thread.ts";
import { JobManager } from "../src/manager.ts";
import { recordQuestion } from "../src/manager-questions.ts";
import type { DecisionDiscussion } from "../src/manager-types.ts";
import { databaseBusy } from "../src/update.ts";

async function settled(manager: JobManager) {
  while (manager.discussions.busy) await once(manager, "change");
}
const path = (target: string) => `manager/discussions/${target}`;
const question = (revision: string, message: string, requestId = "question-1") => ({ revision, question: message, requestId });

function remind(ctx: Awaited<ReturnType<typeof fixture>>, text = "Should we keep the original archive? I recommend keeping it.") {
  const id = Number(ctx.store.db.prepare("INSERT INTO manager_messages(role,text,at) VALUES ('review',?,?)").run(text, Date.now()).lastInsertRowid);
  recordQuestion(ctx.store, text, null, id);
  return id;
}

test("follow-up questions have persistent, isolated context and never answer or approve the decision", async t => {
  const ctx = await fixture(t);
  const { manager, call, store, options, owner } = ctx;
  const id = remind(ctx);
  const other = remind(ctx, "Which timezone should we use?");
  const url = path(`question:${id}`);
  const read = async () => await (await call(url)).json() as DecisionDiscussion;
  const pending = manager.attention().questions;
  const before = manager.history();
  const { revision, turns } = await read();
  assert.deepEqual(turns, []);
  assert.equal(manager.discussions.busy, false, "viewing costs no model call");
  const body = question(revision, "Yes. What does that cost?");
  const sent = await (await call(url, body)).json();
  assert.deepEqual(await (await call(url, body)).json(), sent, "lost receipts don't duplicate a question");
  assert.equal((await call(url, { ...body, question: "instead" })).status, 409);
  await settled(manager);
  const answered = (await read()).turns[0]!;
  assert.equal(answered.status, "completed");
  assert.match(answered.answer!, /0 prior exchanges.*original archive/);
  assert.doesNotMatch(answered.answer!, /timezone/);
  const second = store.createToken("other browser");
  assert.deepEqual(((await (await call(url, undefined, second.secret)).json()) as DecisionDiscussion).turns, []);
  assert.equal((await call(url, body, second.secret)).status, 409, "the revision is also bound to its reader");
  assert.deepEqual((await manager.discussions.get(`question:${other}`, owner.token.id)).turns, []);
  assert.equal((await call(url, question(revision, "What about next year?", "question-2"))).status, 200);
  await settled(manager);
  const history = await read();
  assert.equal(history.turns.length, 2);
  assert.match(history.turns[1]!.answer!, /1 prior exchanges/);
  assert.deepEqual(manager.history(), before);
  assert.deepEqual(manager.attention().questions, pending);
  assert.equal(store.listRuns().length, 0);
  assert.deepEqual(manager.assignments.list(), []);
  const restarted = new JobManager(options);
  try { assert.deepEqual(structuredClone(await restarted.discussions.get(`question:${id}`, owner.token.id)), history); }
  finally { await restarted.shutdown(); }
  assert.equal((await call(`manager/questions/${id}/dismissed`, { dismissed: true })).status, 200);
  assert.equal((await call(url, question(revision, "Later?", "question-3"))).status, 409);
});

test("a live approval stays parked through discussion, tool refusal and stopping the side turn", async t => {
  const { manager, call, stateDir, store } = await fixture(t);
  await call("manager/assignments", { message: "[confirm]", requestId: "please-confirm" });
  while (!manager.assignments.waiting) await once(manager, "change");
  const parked = manager.assignment(1).assignment.live!;
  const url = path(`assignment:1:${parked.question!.binding}`);
  assert.equal((await call(path("assignment:1"))).status, 409);
  const read = async () => await (await call(url)).json() as DecisionDiscussion;
  const { revision } = await read();
  assert.equal((await call(url, { ...question(revision, "yes"), confirmed: true })).status, 400);
  assert.equal((await call(url, question(revision, "[call-tool]"))).status, 200);
  await settled(manager);
  assert.equal((await read()).turns[0]?.status, "failed");
  const { id } = await (await call(url, question(revision, "[pause]", "side-question"))).json() as { id: number };
  assert.equal(manager.discussions.busy, true);
  assert.equal(manager.busyForUpdate(), true);
  assert.equal(databaseBusy(stateDir), true);
  assert.equal((await call(url, question(revision, "Competing", "racing-turn"))).status, 409);
  assert.equal((await call(url, { stop: id + 1 })).status, 409);
  assert.equal((await call(url, { stop: id })).status, 200);
  await settled(manager);
  assert.equal((await read()).turns.at(-1)?.status, "stopped");
  assert.equal(manager.assignment(1).assignment.live?.question?.id, parked.question!.id);
  assert.equal(store.listRuns().length, 0);
  manager.answer(parked.id, parked.question!.id, { confirmed: false });
  assert.equal((await call(url)).status, 409);
});

test("discuss an agent's own question without forwarding it, steering its session, or accepting agent tokens", async t => {
  const { manager, call, issue } = await fixture(t);
  const channel = manager.channels.get("lee");
  await call("channels/lee/messages", { message: "[confirm]" });
  while (!channel.state().live?.question) await once(channel, "change");
  const original = channel.state().live!;
  const url = path(`channel:lee:${original.question!.binding}`);
  const { revision, agent } = await (await call(url)).json() as DecisionDiscussion;
  assert.equal(agent, "LEE");
  assert.equal((await issue("ellis").api(url)).status, 403);
  assert.equal((await call(url, question(revision, "What if I say yes?"))).status, 200);
  await settled(manager);
  const { turns } = await (await call(url)).json() as DecisionDiscussion;
  assert.match(turns[0]!.answer!, /Start the two runs/);
  assert.equal(channel.state().live?.question?.id, original.question!.id);
  assert.equal(manager.history().messages.length, 0);
  channel.answer(original.id, original.question!.id, { confirmed: false });
  assert.equal((await call(url)).status, 409);
});

test("a repository agent can explain its live question; a replacement dialog needs a fresh link", async t => {
  const { manager, call, team, repo, save, owner } = await fixture(t);
  team.profiles.push({ ...profile("orchard", "owner"), products: [], repoPath: realpathSync(repo) });
  save();
  const channel = manager.channels.get("orchard");
  const open = async () => {
    await channel.send("[confirm]", undefined, owner.token.id);
    while (!channel.state().live?.question) await once(channel, "change");
    return channel.state().live!;
  };
  const first = await open();
  const binding = manager.channels.list().find(c => c.key === "orchard")?.questionBinding;
  assert.equal(binding, first.question!.binding);
  const url = path(`channel:orchard:${binding}`);
  const { revision } = await (await call(url)).json() as DecisionDiscussion;
  assert.equal((await call(url, question(revision, "What do these runs change?"))).status, 200);
  await settled(manager);
  const { turns, agent } = await (await call(url)).json() as DecisionDiscussion;
  assert.equal(agent, "ORCHARD");
  assert.equal(turns[0]?.status, "completed");
  channel.answer(first.id, first.question!.id, { confirmed: false });
  while (channel.busy) await once(channel, "change");
  const next = await open();
  assert.notEqual(next.question!.binding, binding);
  assert.equal((await call(url)).status, 409);
  assert.equal((await call(url, question(revision, "Continue", "live-stale"))).status, 409);
  assert.equal(channel.state().live?.id, next.id);
});

test("stopping a side turn stays scoped to its owner even after the original decision disappears", async t => {
  const ctx = await fixture(t);
  const { call, manager, store } = ctx;
  const id = remind(ctx);
  const url = path(`question:${id}`);
  const { revision } = await (await call(url)).json() as DecisionDiscussion;
  const turn = await (await call(url, question(revision, "[pause]"))).json() as { id: number };
  const other = store.createToken("other browser");
  await call(`manager/questions/${id}/dismissed`, { dismissed: true });
  assert.equal((await call(url)).status, 409);
  assert.equal((await call(url, { stop: turn.id }, other.secret)).status, 409);
  assert.equal((await call(url, { stop: turn.id })).status, 200);
  await settled(manager);
  assert.equal(manager.attention().questions.length, 0);
});

test("release discussions bind the current commit, release policy and merge state; raw submission data stays out", async t => {
  const { manager, call, store, jobInput, repo } = await fixture(t);
  const job = store.createJob(jobInput({ releaseInstructions: "Publish the checked change" }), null);
  const run = store.updateRun(store.createRun(job.id, "webhook", "pi", JSON.stringify({ title: "Regional reports", private: "unrelated-customer-field" })).id,
    { status: "succeeded", branch: "checked", headCommit: "a".repeat(40), baseCommit: "b".repeat(40), commits: 1, checkStatus: "passed", summary: "Verdict: implemented" });
  const revisionFor = () => threadView(store.itemRuns(run.id), store.getJob(job.id)!, undefined, null, store.getSettings()).revision;
  const url = path(`run:${run.id}:${revisionFor()}`);
  const read = async (target: string) => await (await call(target)).json() as DecisionDiscussion;
  const { revision } = await read(url);
  assert.equal((await call(url, question(revision, "What is shipping?"))).status, 200);
  await settled(manager);
  assert.equal((await read(url)).turns[0]?.status, "completed");
  store.updateRun(run.id, { headCommit: "c".repeat(40) });
  assert.equal((await call(url)).status, 409);
  const latest = path(`run:${run.id}:${revisionFor()}`);
  assert.deepEqual((await read(latest)).turns, []);
  store.updateJob(job.id, { ...job, releaseInstructions: null }, null);
  assert.equal((await call(latest, question(revision, "What now?", "release-b"))).status, 409);
  assert.equal((await call(path(`run:${run.id}`))).status, 409);
  store.updateJob(job.id, job, null);
  store.updateRun(run.id, { headCommit: git(repo, "rev-parse", "HEAD") });
  assert.equal((await call(path(`run:${run.id}:${revisionFor()}`))).status, 409, "merged work is no longer waiting");
  assert.equal(store.listRuns().length, 1);
});

test("a plan discussion is tied to the latest plan and can't become start work", async t => {
  const { manager, store, jobInput, call } = await fixture(t);
  const job = store.createJob(jobInput({ approveRuns: true }), null);
  const waiting = store.createRun(job.id, "manual", "pi", null, "awaiting_approval");
  const plan = store.updateRun(store.createProposal(waiting, "pi").id, { status: "succeeded", summary: "Regional currencies" });
  store.db.prepare("INSERT INTO manager_messages(role,text,at,suggestions) VALUES('review',?,?,?)")
    .run("**Which currency should we use?**\n\nUse local currency.", Date.now(), JSON.stringify({ planId: plan.id, choices: [] }));
  const url = path(`plan:${plan.id}`);
  const { revision } = await (await call(url)).json() as DecisionDiscussion;
  assert.equal((await call(url, question(revision, "Start work"))).status, 200);
  await settled(manager);
  const discussion = await (await call(url)).json() as DecisionDiscussion;
  assert.match(discussion.turns[0]!.answer!, /Which currency/);
  assert.equal(store.getRun(waiting.id)?.status, "awaiting_approval");
  assert.equal(store.itemRuns(waiting.id).length, 2);
  assert.ok(manager.attention().plans[plan.id]);
  store.updateRun(waiting.id, { status: "running" });
  assert.equal((await call(url, question(revision, "Why?", "stale-question"))).status, 409);
});

test("an interrupted discussion is not replayed; the owner can ask again without blocking the original", async t => {
  const ctx = await fixture(t);
  const { manager, store, owner, options, stateDir } = ctx;
  const target = `question:${remind(ctx)}`;
  const { revision } = await manager.discussions.get(target, owner.token.id);
  await manager.discussions.ask(target, owner.token.id, revision, "[pause]", "first-turn");
  assert.equal(databaseBusy(stateDir), true);
  await manager.shutdown();
  const restarted = new JobManager(options);
  try {
    assert.equal(databaseBusy(stateDir), false);
    assert.equal((await restarted.discussions.get(target, owner.token.id)).turns[0]?.status, "interrupted");
    assert.equal(restarted.discussions.busy, false);
    assert.equal(restarted.attention().questions.length, 1);
    store.deleteToken(owner.token.id);
    await assert.rejects(restarted.discussions.get(target, owner.token.id), /Sign in again/);
  } finally { await restarted.shutdown(); }
});
