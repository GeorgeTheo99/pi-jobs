import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { ChatRunner, MAX_INBOX_ITEMS, inboxState, parseReply } from "../src/chat.ts";
import { loadConfig } from "../src/config.ts";
import { Scheduler } from "../src/scheduler.ts";
import type { ChatTurn } from "../src/store.ts";
import { saveWorkspace, workspaceView } from "../src/workspace.ts";
import { makeRepo, setup, waitForFinish } from "./helpers.ts";

const FAKE_CHAT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-chat-agent.mjs");

async function startApp(t: TestContext, mode = "reply") {
  const ctx = setup();
  const config = { ...loadConfig({}), stateDir: path.join(ctx.root, "state"), uiDir: path.join(ctx.root, "no-ui"), repoRoots: [ctx.root] };
  const scheduler = new Scheduler(() => {});
  const chats = new ChatRunner({ store: ctx.store, stateDir: config.stateDir, killGraceMs: 500, repos: ctx.runner.repos });
  const server = createServer(createApp({ config, store: ctx.store, runner: ctx.runner, scheduler, chats }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const { secret } = ctx.store.createToken("test");
  const settings = ctx.store.getSettings();
  settings.agents.pi!.command = `${process.execPath} ${FAKE_CHAT} ${mode} {prompt}`;
  ctx.store.saveSettings(settings);
  t.after(async () => {
    scheduler.stop();
    server.close();
    await chats.shutdown();
    await ctx.cleanup();
  });
  const call = (method: string, pathname: string, body?: unknown) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          host: "127.0.0.1",
          port,
          method,
          path: pathname,
          headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : null }));
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  const replied = (turnId: number) =>
    new Promise<ChatTurn>((resolve) => {
      const done = ctx.store.getTurn(turnId);
      if (done && done.status !== "running") return resolve(done);
      const onFinished = (turn: ChatTurn) => {
        if (turn.id !== turnId) return;
        chats.off("finished", onFinished);
        resolve(turn);
      };
      chats.on("finished", onFinished);
    });
  return { ...ctx, call, chats, replied, config };
}

const actions = (list: unknown[]) => `ACTIONS: ${JSON.stringify(list)}`;

test("a flow proposal must be reviewed individually and preserves the brief and checks", async (t) => {
  const app = await startApp(t);
  const job = app.store.createJob(app.jobInput({ checkCommand: "true" }), null);
  const flow = { steps: [{ id: "inspect", label: "Inspect" }] };
  const state = path.join(app.root, "state");
  const { revision } = workspaceView(app.store, state, job);
  saveWorkspace(app.store, state, job, { revision, enabled: true });
  const { json: chat } = await app.call("POST", "/api/chats", { jobId: job.id, message: actions([
    { type: "update_job", jobId: job.id, changes: { flow } },
    { type: "create_job", job: { name: "Flow job", repoPath: app.repo, prompt: "Review", flow } },
  ]) });
  const turn = await app.replied(chat.turns[0].id);
  assert.deepEqual(turn.actions.map((a) => [a.status, a.risky]), [["proposed", true], ["proposed", true]]);
  assert.equal(app.store.getJob(job.id)!.flow, null);
  const action = (index: number) => `/api/chats/${chat.id}/turns/${turn.id}/actions/${index}`;
  assert.equal((await app.call("POST", action(0), { decision: "apply" })).status, 409);
  assert.equal(app.store.getTurn(turn.id)?.actions[0]?.status, "proposed");
  assert.equal(app.store.getJob(job.id)!.flow, null);
  for (const index of [0, 1]) {
    const applied = await app.call("POST", action(index), { decision: "apply", reviewWorkspace: index === 0 });
    assert.equal(applied.json.action.status, "applied");
  }
  const saved = app.store.getJob(job.id)!;
  assert.equal(saved.prompt, job.prompt);
  assert.equal(saved.checkCommand, job.checkCommand);
  assert.equal(saved.flow?.steps[0]?.id, "inspect");
  assert.deepEqual(app.store.listJobs().find((j) => j.name === "Flow job")?.flow, saved.flow);
});

test("parseReply takes the last actions block out of the reply", () => {
  const output = [
    "Warning: No project session found with id 'x'; creating a new session with that id.",
    "Here is the plan.",
    "```pi-jobs-actions",
    '[{"type": "run_job", "jobId": 1}]',
    "```",
    "Actually:",
    "```pi-jobs-actions",
    '{"type": "run_job", "jobId": 2}',
    "```",
  ].join("\n");
  assert.deepEqual(parseReply(output), { reply: "Here is the plan.\n\nActually:", proposals: [{ type: "run_job", jobId: 2 }], error: null });
  assert.deepEqual(parseReply("Just an answer."), { reply: "Just an answer.", proposals: null, error: null });
  const broken = parseReply("Try this\n```pi-jobs-actions\n[{oops}]\n```");
  assert.equal(broken.proposals, null);
  assert.match(broken.error ?? "", /weren't valid JSON/);
});

test("a chat replies with action cards; applying one goes through the API and refuses stale or decided ones", async (t) => {
  const app = await startApp(t);
  const job = (await app.call("POST", "/api/jobs", { name: "Nightly", repoPath: app.repo, prompt: "Check things", webhookEnabled: true })).json;
  const created = await app.call("POST", "/api/chats", {
    jobId: job.id,
    message: actions([
      { type: "update_job", jobId: job.id, summary: "Run every morning at 7:00.", changes: { schedule: "0 7 * * *" } },
      { type: "update_job", jobId: job.id, changes: { checkCommand: "npm test" } },
      { type: "launch_rockets" },
      { type: "run_job", jobId: 99 },
      { type: "update_job", jobId: job.id, changes: { colour: "red" } },
    ]),
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.busy, true);
  assert.equal(created.json.jobId, job.id);
  const turn = await app.replied(created.json.turns[0].id);
  assert.equal(turn.status, "succeeded", turn.error ?? "");
  assert.match(turn.reply ?? "", /^Reply 1 to: ACTIONS:/);
  assert.doesNotMatch(turn.reply ?? "", /stderr noise|pi-jobs-actions/);
  assert.deepEqual(
    turn.actions.map((a) => [a.status, a.risky, a.error]),
    [
      ["proposed", false, null],
      ["proposed", true, null],
      ["invalid", false, 'Unknown action type "launch_rockets"'],
      ["invalid", false, "Job #99 doesn't exist"],
      ["invalid", false, "Unknown job field: colour"],
    ],
  );
  assert.deepEqual(turn.actions[0]!.changes, [{ field: "schedule", before: "", after: "0 7 * * *" }]);
  assert.equal(turn.actions[0]!.title, `Change job #${job.id} "Nightly": schedule`);
  assert.equal(turn.actions[0]!.summary, "Run every morning at 7:00.");
  assert.equal("summary" in turn.actions[0]!.args, false);
  assert.equal(turn.actions[1]!.summary, undefined);

  const prompt = readFileSync(path.join(app.chats.chatDir(created.json.id), "prompt-1.txt"), "utf8");
  assert.match(prompt, /^ACTIONS:/);
  assert.match(prompt, /You are the assistant in pi-jobs' chat #\d+.* It is about job #\d+\./);
  assert.match(prompt, /- update_settings \{"changes"/);
  assert.match(prompt, /"name": "Nightly"/);
  assert.match(prompt, /"webhook": true/);
  assert.ok(!prompt.includes(app.store.getJob(job.id)!.webhookToken!), "the webhook token is never in a prompt");

  const url = (index: number) => `/api/chats/${created.json.id}/turns/${turn.id}/actions/${index}`;
  const applied = await app.call("POST", url(0), { decision: "apply" });
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  assert.equal(applied.json.action.status, "applied");
  assert.equal(applied.json.action.result, `Saved job #${job.id} "Nightly"`);
  assert.equal(app.store.getJob(job.id)!.schedule, "0 7 * * *");
  assert.notEqual(app.store.getJob(job.id)!.webhookToken, null, "the rest of the job is kept");

  const stale = await app.call("POST", url(1), { decision: "apply" });
  assert.equal(stale.json.action.status, "failed");
  assert.match(stale.json.action.error, /changed since this was proposed/);
  assert.equal(app.store.getJob(job.id)!.checkCommand, null);
  assert.equal((await app.call("POST", url(1), { decision: "dismiss" })).status, 409);
  assert.equal((await app.call("POST", url(2), { decision: "apply" })).status, 409, "invalid actions can't be applied");
  assert.equal((await app.call("POST", url(9), { decision: "apply" })).status, 404);
  assert.equal((await app.call("POST", url(0), { decision: "maybe" })).status, 400);

  // Without a session to continue, the next prompt replays the conversation and what became of its actions.
  const next = await app.call("POST", `/api/chats/${created.json.id}/messages`, { message: "What now?" });
  await app.replied(next.json.turns[1].id);
  const second = readFileSync(path.join(app.chats.chatDir(created.json.id), "prompt-2.txt"), "utf8");
  assert.match(second, /^What now\?/);
  assert.match(second, /The conversation so far/);
  assert.match(second, /applied: Saved job #\d+ "Nightly"/);
  assert.match(second, /failed: Its target changed since this was proposed/);
  assert.match(second, /"schedule": "0 7 \* \* \*"/, "the state is current");
});

test("a chat about the Inbox sees everything waiting and closes items in bulk with one card", async (t) => {
  const app = await startApp(t);
  const job = (await app.call("POST", "/api/jobs", { name: "Sync", kind: "command", command: "echo boom >&2; exit 3", repoPath: app.root, retries: 0 })).json;
  const failed: number[] = [];
  for (let i = 0; i < 3; i++) failed.push((await waitForFinish(app.runner, (await app.call("POST", `/api/jobs/${job.id}/run`, {})).json.id)).id);
  const fine = (await app.call("POST", "/api/jobs", { name: "Fine", kind: "command", command: "true", repoPath: app.root })).json;
  const ok = await waitForFinish(app.runner, (await app.call("POST", `/api/jobs/${fine.id}/run`, {})).json.id);

  const plain = (await app.call("POST", "/api/chats", { message: "Hello" })).json;
  await app.replied(plain.turns[0].id);
  assert.equal(plain.inbox, false);
  assert.doesNotMatch(readFileSync(path.join(app.chats.chatDir(plain.id), "prompt-1.txt"), "utf8"), /"inbox":/, "only a chat about the Inbox carries it");
  assert.equal((await app.call("POST", "/api/chats", { message: "Hello", inbox: "yes" })).status, 400);
  assert.equal((await app.call("POST", "/api/chats", { message: "Hello", inbox: true, jobId: job.id })).status, 400, "about the Inbox or a job, not both");

  const created = await app.call("POST", "/api/chats", {
    inbox: true,
    message: actions([
      { type: "close_items", runIds: [failed[0], failed[1], failed[0]] },
      { type: "close_items", runIds: [failed[2], 999] },
      { type: "close_items", runIds: [] },
      { type: "close_items", runIds: [failed[2]], closed: false },
    ]),
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.inbox, true);
  const turn = await app.replied(created.json.turns[0].id);
  const prompt = readFileSync(path.join(app.chats.chatDir(created.json.id), "prompt-1.txt"), "utf8");
  assert.match(prompt, /It is about the Inbox, open beside this chat: the items waiting for the owner are in "inbox" below \(the oldest 100 when more are waiting\)/);
  assert.match(prompt, /Propose one close_items action per group/);
  const state = JSON.parse(prompt.slice(prompt.indexOf("```json\n") + 8, prompt.lastIndexOf("\n```")));
  assert.deepEqual([state.inbox.waiting, state.inbox.byState], [3, { failed: 3 }]);
  assert.deepEqual(state.inbox.items.map((item: { runId: number }) => item.runId), failed, "oldest first, and not the run that succeeded");
  assert.deepEqual(state.inbox.items[0], {
    runId: failed[0],
    jobId: job.id,
    state: "failed",
    trigger: "manual",
    status: "failed",
    error: "The command exited with code 3: boom",
    report: "boom",
    createdAt: app.store.getRun(failed[0]!)!.createdAt,
  });

  assert.deepEqual(
    turn.actions.map((a) => [a.status, a.risky, a.error]),
    [
      ["proposed", false, null],
      ["invalid", false, "Run #999 doesn't exist"],
      ["invalid", false, "runIds must list the runs whose items to close"],
      ["invalid", false, "These items are already open"],
    ],
  );
  assert.equal(turn.actions[0]!.title, `Close 2 items: 2 of job #${job.id} "Sync"`);
  assert.equal(turn.actions[0]!.changes[0]!.after, [failed[0], failed[1]].map((id) => `run #${id} · Sync · failed: The command exited with code 3: boom`).join("\n"));

  const url = (turnId: number, index: number) => `/api/chats/${created.json.id}/turns/${turnId}/actions/${index}`;
  const applied = await app.call("POST", url(turn.id, 0), { decision: "apply" });
  assert.equal(applied.json.action.result, "Closed 2 items");
  assert.deepEqual((await app.call("GET", "/api/items?waiting=1")).json.map((item: { id: number }) => item.id), [failed[2]]);

  // An item that got a new run since the proposal isn't closed by a card written before it.
  const next = await app.call("POST", `/api/chats/${created.json.id}/messages`, {
    message: actions([{ type: "close_items", runIds: [failed[2], ok.id] }, { type: "close_items", runIds: [failed[0], failed[1]], closed: false }]),
  });
  const second = await app.replied(next.json.turns[1].id);
  assert.equal(second.actions[0]!.title, `Close 2 items: 1 of job #${job.id} "Sync", 1 of job #${fine.id} "Fine"`);
  assert.equal(second.actions[0]!.changes[0]!.after, `run #${failed[2]} · Sync · failed: The command exited with code 3: boom\nrun #${ok.id} · Fine · succeeded`);
  assert.deepEqual([turn.actions[0]!.risky, second.actions[0]!.risky, second.actions[1]!.risky], [false, true, false], "closing work that succeeded is read alone; failures and reopening aren't");
  assert.equal(second.actions[1]!.title, `Reopen 2 items: 2 of job #${job.id} "Sync"`);
  app.store.updateRun(app.store.createFollowUp(ok, "pi", "Why?", "ask").id, { status: "succeeded" });
  const stale = await app.call("POST", url(second.id, 0), { decision: "apply" });
  assert.equal(stale.json.action.status, "failed");
  assert.match(stale.json.action.error, /changed since this was proposed/);
  assert.equal(app.store.getRun(failed[2]!)!.closedAt, null, "none of the card's items were closed");
  assert.equal((await app.call("POST", url(second.id, 1), { decision: "apply" })).json.action.result, "Reopened 2 items");
  assert.equal((await app.call("GET", "/api/items?waiting=1")).json.length, 3);

  // A card changes only the items it listed: one that was closed then, and reopened since, isn't closed by it.
  await app.call("POST", `/api/runs/${failed[0]}/closed`, { value: true });
  const third = await app.replied(
    (await app.call("POST", `/api/chats/${created.json.id}/messages`, { message: actions([{ type: "close_items", runIds: [failed[0], failed[1]] }]) })).json.turns[2].id,
  );
  assert.equal(third.actions[0]!.changes[0]!.after, `run #${failed[1]} · Sync · failed: The command exited with code 3: boom`, "the closed one isn't listed");
  await app.call("POST", `/api/runs/${failed[0]}/closed`, { value: false });
  const unlisted = await app.call("POST", url(third.id, 0), { decision: "apply" });
  assert.match(unlisted.json.action.error, /changed since this was proposed/);
  assert.deepEqual([app.store.getRun(failed[0]!)!.closedAt, app.store.getRun(failed[1]!)!.closedAt], [null, null]);
});

test("a close_items card says what each item is, and refuses items still going or ended by a release", async (t) => {
  const app = await startApp(t);
  const job = (await app.call("POST", "/api/jobs", { name: "Triage", repoPath: app.repo, prompt: "P", releaseInstructions: "Release it" })).json;
  const finish = (fields: Parameters<typeof app.store.updateRun>[1]) => app.store.updateRun(app.store.createRun(job.id, "watch", "pi", '{"title": "Fix login"}').id, fields);
  const review = finish({ status: "succeeded", summary: "Fixed the login redirect.\nVerdict: fixed", commits: 3, headCommit: "a".repeat(40) });
  const proposal = finish({ status: "succeeded", summary: "Verdict: needs the owner's decision" });
  const timedOut = finish({ status: "timed_out" });
  const released = finish({ status: "succeeded", commits: 1, headCommit: "b".repeat(40) });
  app.store.updateRun(app.store.createRelease(released, "pi", "Release it").id, { status: "failed" });
  const going = app.store.createRun(job.id, "watch", "pi", null, "awaiting_approval");

  const chat = await app.call("POST", "/api/chats", {
    inbox: true,
    message: actions([
      { type: "close_items", runIds: [review.id, proposal.id, timedOut.id] },
      { type: "close_items", runIds: [timedOut.id] },
      { type: "close_items", runIds: [timedOut.id, released.id] },
      { type: "close_items", runIds: [going.id] },
      { type: "close_items", runIds: Array.from({ length: 201 }, (_, i) => i + 1) },
      { type: "close_items", runIds: [timedOut.id], closed: "yes" },
    ]),
  });
  const turn = await app.replied(chat.json.turns[0].id);
  assert.equal(
    turn.actions[0]!.changes[0]!.after,
    [
      `run #${review.id} · Fix login · succeeded · fixed · 3 commits on its branch`,
      `run #${proposal.id} · Fix login · succeeded · needs decision`,
      `run #${timedOut.id} · Fix login · timed out`,
    ].join("\n"),
  );
  assert.deepEqual(
    turn.actions.map((a) => [a.status, a.risky, a.error]),
    [
      ["proposed", true, null],
      ["proposed", false, null],
      ["invalid", false, `Run #${released.id}'s item can't be closed here: It ended with a release: open the item`],
      ["invalid", false, `Run #${going.id}'s item can't be closed here: It has a run in progress or waiting for approval`],
      ["invalid", false, "At most 200 items at once"],
      ["invalid", false, "closed must be true or false"],
    ],
  );
  const bulk = await app.call("POST", "/api/items/closed", { runIds: [released.id, timedOut.id], value: true });
  assert.deepEqual([bulk.json.changed, bulk.json.skipped], [[timedOut.id], [{ runId: released.id, reason: "It ended with a release: open the item" }]]);
});

test("an inbox chat's agent is given the oldest hundred waiting items, and told when there are more", () => {
  const waiting = (id: number) => ({ id, jobId: 1, state: "failed", verdict: "unknown", latestWorkId: id, runs: [{ id, itemId: id, trigger: "schedule", status: "failed", payload: null, error: "boom", createdAt: "2026-11-22T00:00:00Z" }] });
  // Newest first, as the server lists them.
  const items = Array.from({ length: MAX_INBOX_ITEMS + 5 }, (_, i) => waiting(MAX_INBOX_ITEMS + 5 - i)) as unknown as Parameters<typeof inboxState>[0];
  const state = inboxState(items);
  assert.deepEqual([state.waiting, state.byState, state.items.length, state.note], [105, { failed: 105 }, 100, "Only the oldest 100 are listed; ask again after closing some"]);
  assert.deepEqual([state.items[0]!.runId, state.items.at(-1)!.runId], [1, 100]);
  assert.equal(inboxState(items.slice(0, 3)).note, undefined);
});

test("secrets made by an action reach the owner's card only", async (t) => {
  const app = await startApp(t);
  const job = (await app.call("POST", "/api/jobs", { name: "Hooked", repoPath: app.repo, prompt: "P", webhookEnabled: true })).json;
  const before = app.store.getJob(job.id)!.webhookToken;
  const chat = (
    await app.call("POST", "/api/chats", {
      message: actions([
        { type: "create_token", name: "phone" },
        { type: "rotate_webhook_token", jobId: job.id },
        { type: "create_token", name: "mine", token: "hunter2-hunter2" },
        { type: "update_settings", changes: { agents: { claude: { command: "claude -p {prompt}" } }, maxConcurrent: 3 } },
        { type: "update_settings", changes: { agents: { "pi-claude": { command: "pi-claude -p {prompt}" } }, defaultAgent: "pi-claude" } },
        { type: "update_settings", changes: { agents: { pi: null } } },
      ]),
    })
  ).json;
  const turn = await app.replied(chat.turns[0].id);
  assert.deepEqual(
    turn.actions.map((a) => [a.status, a.risky]),
    [["proposed", true], ["proposed", true], ["invalid", false], ["proposed", true], ["proposed", true], ["invalid", false]],
  );
  assert.deepEqual(turn.actions[3]!.changes.map((c) => c.field), ["maxConcurrent", "agents.claude.command"]);
  assert.deepEqual(turn.actions[4]!.changes, [
    { field: "defaultAgent", before: "pi", after: "pi-claude" },
    { field: "agents.pi-claude.command", before: null, after: "pi-claude -p {prompt}" },
  ]);
  assert.equal(turn.actions[5]!.error, "The built-in agent pi can't be removed");

  const url = (index: number) => `/api/chats/${chat.id}/turns/${turn.id}/actions/${index}`;
  const token = await app.call("POST", url(0), { decision: "apply" });
  assert.ok(typeof token.json.secret === "string" && token.json.secret.length >= 20);
  assert.ok(app.store.authenticate(token.json.secret), "the new token works");
  const hook = await app.call("POST", url(1), { decision: "apply" });
  const rotated = app.store.getJob(job.id)!.webhookToken!;
  assert.notEqual(rotated, before);
  assert.equal(hook.json.secret, rotated);
  const settings = await app.call("POST", url(3), { decision: "apply" });
  assert.equal(settings.json.action.status, "applied", settings.json.action.error);
  assert.equal(app.store.getSettings().maxConcurrent, 3);
  const stale = await app.call("POST", url(4), { decision: "apply" });
  assert.match(stale.json.action.error, /target changed since this was proposed/, "the settings it was planned against changed");

  const stored = JSON.stringify((await app.call("GET", `/api/chats/${chat.id}`)).json);
  assert.ok(!stored.includes(token.json.secret) && !stored.includes(rotated), "secrets are never stored with the chat");
  await app.replied((await app.call("POST", `/api/chats/${chat.id}/messages`, { message: "Thanks" })).json.turns[1].id);
  const prompt = readFileSync(path.join(app.chats.chatDir(chat.id), "prompt-2.txt"), "utf8");
  assert.ok(!prompt.includes(token.json.secret) && !prompt.includes(rotated), "or shown to the agent");
  assert.match(prompt, /Created API token "phone" \(shown once on this card\)/);
});

test("one reply at a time per chat; replies can be stopped; failures and deletion are handled", async (t) => {
  const app = await startApp(t, "sleep");
  const chat = (await app.call("POST", "/api/chats", { message: "Think hard" })).json;
  assert.equal((await app.call("POST", `/api/chats/${chat.id}/messages`, { message: "Another" })).status, 409);
  assert.equal((await app.call("DELETE", `/api/chats/${chat.id}`)).status, 409);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await app.call("POST", `/api/chats/${chat.id}/cancel`, {})).status, 200);
  const stopped = await app.replied(chat.turns[0].id);
  assert.equal(stopped.status, "canceled");
  assert.equal((await app.call("POST", `/api/chats/${chat.id}/cancel`, {})).status, 409);

  const settings = app.store.getSettings();
  settings.agents.pi!.command = `${process.execPath} ${FAKE_CHAT} fail {prompt}`;
  app.store.saveSettings(settings);
  const next = await app.call("POST", `/api/chats/${chat.id}/messages`, { message: actions([{ type: "run_job", jobId: 1 }]) });
  const failed = await app.replied(next.json.turns[1].id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "The agent exited with code 2");
  assert.deepEqual(failed.actions, [], "a failed reply proposes nothing");
  const log = await app.call("GET", `/api/chats/${chat.id}/turns/${failed.id}/log`);
  assert.match(log.json.text, /stderr noise/);
  assert.equal(log.json.done, true);

  assert.equal((await app.call("POST", "/api/chats", { message: " " })).status, 400);
  assert.equal((await app.call("POST", "/api/chats", { message: "Hi", jobId: 99 })).status, 404);
  const list = await app.call("GET", "/api/chats");
  assert.equal(list.json[0].id, chat.id);
  assert.equal(list.json[0].lastTurn.status, "failed");
  assert.equal((await app.call("DELETE", `/api/chats/${chat.id}`)).status, 200);
  assert.equal(existsSync(app.chats.chatDir(chat.id)), false);
  assert.equal((await app.call("GET", `/api/chats/${chat.id}`)).status, 404);
});

test("with Pi, a chat's turns continue one session and are told what became of the last actions", async (t) => {
  const app = await startApp(t);
  const bin = path.join(app.root, "bin");
  const sessions = path.join(app.root, "sessions.txt");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "pi"),
    `#!/bin/sh\ncase "$1" in models|claude) exit 1;; esac\nmode=$1; shift\nif [ "$1" = "--session-id" ]; then echo "$2 $(pwd) $PI_JOBS_RUN_ID" >> '${sessions}'; shift 2; fi\nexec '${process.execPath}' '${FAKE_CHAT}' "$mode" "$@"\n`,
  );
  chmodSync(path.join(bin, "pi"), 0o755);
  const settings = app.store.getSettings();
  settings.agents.pi!.command = `${path.join(bin, "pi")} reply {prompt}`;
  app.store.saveSettings(settings);

  const job = (await app.call("POST", "/api/jobs", { name: "Paused soon", repoPath: app.repo, prompt: "P" })).json;
  const chat = (await app.call("POST", "/api/chats", { message: actions([{ type: "update_job", jobId: job.id, changes: { enabled: false } }]) })).json;
  const first = await app.replied(chat.turns[0].id);
  assert.equal(first.actions[0]!.title, `Pause job #${job.id} "Paused soon"`);
  await app.call("POST", `/api/chats/${chat.id}/turns/${first.id}/actions/0`, { decision: "dismiss" });
  await app.replied((await app.call("POST", `/api/chats/${chat.id}/messages`, { message: "Never mind" })).json.turns[1].id);

  const calls = readFileSync(sessions, "utf8").trim().split("\n").map((line) => line.split(" "));
  assert.equal(calls.length, 2);
  assert.equal(calls[0]![0], chat.sessionId);
  assert.equal(calls[1]![0], chat.sessionId, "the same session each turn");
  assert.equal(calls[0]![1], calls[1]![1], "in the chat's own directory");
  assert.match(calls[0]![2]!, /^chat-turn-\d+$/, "marked as inside pi-jobs, so Pi's jobs_* tools stay off");
  const second = readFileSync(path.join(app.chats.chatDir(chat.id), "prompt-2.txt"), "utf8");
  assert.match(second, /Continuing pi-jobs chat #\d+/);
  assert.doesNotMatch(second, /The conversation so far/);
  assert.match(second, /pi-jobs delta since last turn/);
  assert.doesNotMatch(second, /"agents":/, "resumed Pi turns send compact state delta instead of re-dumping full settings and jobs");
  assert.match(second, /What happened to the actions you proposed in your last reply:\n- Pause job #\d+ "Paused soon": dismissed by the owner/);
});

test("a directory session runs in the chosen cwd with web-UI awareness, ignores action fences, and never deletes cwd", async (t) => {
  const app = await startApp(t);
  const workDir = path.join(app.root, "my-project");
  mkdirSync(workDir, { recursive: true });
  const keepFile = path.join(workDir, "keep.txt");
  writeFileSync(keepFile, "precious user file\n");

  const job = (await app.call("POST", "/api/jobs", { name: "Build", repoPath: app.repo, prompt: "P" })).json;
  assert.equal((await app.call("POST", "/api/chats", { message: "Hi", cwd: 123 })).status, 400);
  assert.equal((await app.call("POST", "/api/chats", { message: "Hi", cwd: "relative/dir" })).status, 400);
  assert.equal((await app.call("POST", "/api/chats", { message: "Hi", cwd: path.join(app.root, "does-not-exist") })).status, 400);
  assert.equal((await app.call("POST", "/api/chats", { message: "Hi", cwd: keepFile })).status, 400);
  assert.equal((await app.call("POST", "/api/chats", { message: "Hi", cwd: workDir, mode: "directory", inbox: true })).status, 400);
  assert.equal((await app.call("POST", "/api/chats", { message: "Hi", cwd: workDir, mode: "directory", jobId: job.id })).status, 400);

  const created = await app.call("POST", "/api/chats", {
    cwd: `${workDir}/`,
    message: actions([{ type: "run_job", jobId: job.id }]),
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.cwd, workDir);
  assert.deepEqual(created.json.allowedDirs, [workDir]);
  assert.equal(created.json.mode, "directory");
  const first = await app.replied(created.json.turns[0].id);
  assert.equal(first.status, "succeeded", first.error ?? "");
  assert.deepEqual(first.actions, [], "directory sessions never parse pi-jobs-actions blocks");
  assert.match(first.reply ?? "", /```pi-jobs-actions/, "fenced blocks stay verbatim in the reply");

  const prompt1 = readFileSync(path.join(workDir, "prompt-1.txt"), "utf8");
  assert.match(prompt1, new RegExp(`You are running in ${workDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} as a normal session, accessed remotely through the pi-jobs web UI`));
  assert.match(prompt1, /non-interactive turn/);
  assert.doesNotMatch(prompt1, /Change nothing yourself|pi-jobs now/);

  // Non-session agent replays prior conversation on turn 2.
  const next = await app.call("POST", `/api/chats/${created.json.id}/messages`, { message: "Check keep.txt" });
  const second = await app.replied(next.json.turns[1].id);
  assert.equal(second.status, "succeeded", second.error ?? "");
  const prompt2 = readFileSync(path.join(workDir, "prompt-2.txt"), "utf8");
  assert.match(prompt2, /^Check keep\.txt/);
  assert.match(prompt2, /The conversation so far/);

  // Deleting a directory chat removes only pi-jobs' own logs, never the user's working directory.
  assert.equal((await app.call("DELETE", `/api/chats/${created.json.id}`)).status, 200);
  assert.equal(existsSync(workDir), true, "the user's directory is never deleted");
  assert.equal(readFileSync(keepFile, "utf8"), "precious user file\n");
  assert.equal(existsSync(app.chats.logPath(first.id)), false);
  assert.equal(existsSync(app.chats.logPath(second.id)), false);
});

test("with Pi, a directory session keeps one session in cwd, sets PI_JOBS_WEB_UI without PI_JOBS_RUN_ID, and fails cleanly if cwd disappears", async (t) => {
  const app = await startApp(t);
  const workDir = path.join(app.root, "pi-project");
  mkdirSync(workDir, { recursive: true });
  const bin = path.join(app.root, "bin");
  const callsLog = path.join(app.root, "dir-sessions.txt");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "pi"),
    `#!/bin/sh\ncase "$1" in models|claude) exit 1;; esac\nmode=$1; shift\nif [ "$1" = "--session-id" ]; then echo "$2|$(pwd)|$PI_JOBS_RUN_ID|$PI_JOBS_WEB_UI|$PI_JOBS_CHAT_ID" >> '${callsLog}'; shift 2; fi\nexec '${process.execPath}' '${FAKE_CHAT}' "$mode" "$@"\n`,
  );
  chmodSync(path.join(bin, "pi"), 0o755);
  const settings = app.store.getSettings();
  settings.agents.pi!.command = `${path.join(bin, "pi")} reply {prompt}`;
  app.store.saveSettings(settings);

  const chat = (await app.call("POST", "/api/chats", { cwd: workDir, message: "Explore the repo" })).json;
  await app.replied(chat.turns[0].id);
  const turn2 = await app.replied((await app.call("POST", `/api/chats/${chat.id}/messages`, { message: "Run the tests" })).json.turns[1].id);
  assert.equal(turn2.status, "succeeded", turn2.error ?? "");

  const calls = readFileSync(callsLog, "utf8").trim().split("\n").map((line) => line.split("|"));
  assert.equal(calls.length, 2);
  assert.equal(calls[0]![0], chat.sessionId);
  assert.equal(calls[1]![0], chat.sessionId, "same Pi session across turns");
  assert.equal(calls[0]![1], realpathSync(workDir));
  assert.equal(calls[1]![1], realpathSync(workDir));
  assert.equal(calls[0]![2], "", "PI_JOBS_RUN_ID is unset so Pi's normal jobs_* tools stay available");
  assert.equal(calls[0]![3], "1", "PI_JOBS_WEB_UI marks the web-UI directory session");
  assert.equal(calls[0]![4], String(chat.id));

  const prompt2 = readFileSync(path.join(workDir, "prompt-2.txt"), "utf8");
  assert.match(prompt2, /Continuing pi-jobs web UI chat #\d+/);
  assert.doesNotMatch(prompt2, /The conversation so far/);

  // If the target directory is removed later, the next turn fails cleanly without recreating it.
  rmSync(workDir, { recursive: true, force: true });
  const turn3 = await app.replied((await app.call("POST", `/api/chats/${chat.id}/messages`, { message: "Still there?" })).json.turns[2].id);
  assert.equal(turn3.status, "failed");
  assert.match(turn3.error ?? "", /Directory no longer exists/);
  assert.equal(existsSync(workDir), false);
});

test("chat action pre-validation catches field limits early and applied actions link runs, jobs and chats both ways", async (t) => {
  const app = await startApp(t);
  const job = (await app.call("POST", "/api/jobs", { name: "Build", kind: "command", command: "true", repoPath: app.root })).json;
  const agentJob = (await app.call("POST", "/api/jobs", { name: "Triage", repoPath: app.repo, prompt: "Check", approveRuns: true, proposeBeforeApproval: true })).json;
  const tooLong = "x".repeat(4001);

  const created = await app.call("POST", "/api/chats", {
    jobId: job.id,
    message: actions([
      { type: "update_job", jobId: agentJob.id, changes: { watchCommand: tooLong } },
      { type: "update_job", jobId: agentJob.id, changes: { autoRelease: true } },
      { type: "update_job", jobId: job.id, summary: "Run echo ok.", changes: { command: "echo ok" } },
      { type: "run_job", jobId: job.id, summary: "Run Build now." },
    ]),
  });
  const turn = await app.replied(created.json.turns[0].id);
  assert.equal(turn.actions[0]!.status, "invalid");
  assert.match(turn.actions[0]!.error ?? "", /watchCommand: Keep the watch command under 4,000 characters/);
  assert.equal(turn.actions[1]!.status, "invalid");
  assert.match(turn.actions[1]!.error ?? "", /autoRelease:/);
  assert.equal(turn.actions[2]!.status, "proposed");
  assert.equal(turn.actions[3]!.status, "proposed");

  // Enriched state snapshot includes proposeBeforeApproval and settings.notifyCommand / publicUrl.
  const prompt = readFileSync(path.join(app.chats.chatDir(created.json.id), "prompt-1.txt"), "utf8");
  const state = JSON.parse(prompt.slice(prompt.indexOf("```json\n") + 8, prompt.lastIndexOf("\n```")));
  assert.equal("notifyCommand" in state.settings, true);
  assert.equal("publicUrl" in state.settings, true);
  const triageState = state.jobs.find((j: { id: number }) => j.id === agentJob.id);
  assert.equal(triageState.proposeBeforeApproval, true);
  assert.equal("verifyCommand" in triageState, true);
  assert.equal("prompt" in triageState, false, "non-focused jobs omit full prompt text in turn-1 index");
  const focusedState = state.jobs.find((j: { id: number }) => j.id === job.id);
  assert.equal("command" in focusedState, true, "focused job retains full command/prompt details");

  // Applying update_job + run_job records structured IDs and links the job and run back to the chat.
  const url = (index: number) => `/api/chats/${created.json.id}/turns/${turn.id}/actions/${index}`;
  const updated = await app.call("POST", url(2), { decision: "apply" });
  assert.equal(updated.json.action.resultJobId, job.id);
  const started = await app.call("POST", url(3), { decision: "apply" });
  const startedRunId = started.json.action.resultRunId as number;
  assert.ok(Number.isInteger(startedRunId));
  await waitForFinish(app.runner, startedRunId);

  const jobDetail = (await app.call("GET", `/api/jobs/${job.id}`)).json;
  assert.equal(jobDetail.chats.length, 1);
  assert.equal(jobDetail.chats[0].id, created.json.id);
  assert.ok(jobDetail.chats[0].actions.some((a: string) => a.includes("command")));

  const itemDetail = (await app.call("GET", `/api/runs/${startedRunId}/item`)).json;
  assert.equal(itemDetail.runs[0].sourceChatId, created.json.id);
  assert.equal(itemDetail.chats.length, 1);
  assert.equal(itemDetail.chats[0].id, created.json.id);
});

test("folder access supports multiple folders, combines with job context, updates mid-chat with session rotation, and start_session launches a directory chat", async (t) => {
  const app = await startApp(t);
  const dirA = path.join(app.root, "repo-a");
  const dirB = path.join(app.root, "repo-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const bin = path.join(app.root, "bin");
  const callsLog = path.join(app.root, "multi-dir-calls.txt");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "pi"),
    `#!/bin/sh\ncase "$1" in models|claude) exit 1;; esac\nmode=$1; shift\nif [ "$1" = "--session-id" ]; then echo "$2|$(pwd)|$PI_JOBS_RUN_ID|$PI_JOBS_WEB_UI" >> '${callsLog}'; shift 2; fi\nexec '${process.execPath}' '${FAKE_CHAT}' "$mode" "$@"\n`,
  );
  chmodSync(path.join(bin, "pi"), 0o755);
  const settings = app.store.getSettings();
  settings.agents.pi!.command = `${path.join(bin, "pi")} reply {prompt}`;
  app.store.saveSettings(settings);

  const job = (await app.call("POST", "/api/jobs", { name: "Release", kind: "command", command: "true", repoPath: dirA })).json;

  // 1. Start a read-only management chat about the job; agent proposes a start_session card.
  const chat = (
    await app.call("POST", "/api/chats", {
      jobId: job.id,
      message: actions([
        {
          type: "start_session",
          allowedDirs: [dirA, dirB],
          summary: "Fix the script across both repos.",
          message: "Fix publish script in repo-a and verify repo-b.",
        },
        {
          type: "start_session",
          cwd: path.join(app.root, "missing-dir"),
          message: "Should be invalid.",
        },
        {
          type: "start_session",
          cwd: dirA,
          agent: "nonexistent-agent",
          message: "Should reject unknown agent.",
        },
      ]),
    })
  ).json;
  assert.equal(chat.mode, "manage");
  assert.deepEqual(chat.allowedDirs, []);
  const first = await app.replied(chat.turns[0].id);
  assert.equal(first.status, "succeeded", first.error ?? "");
  assert.equal(first.actions[0]!.status, "proposed");
  assert.equal(first.actions[0]!.risky, true);
  assert.equal(first.actions[0]!.title, "Start session in 2 folders");
  assert.equal(first.actions[1]!.status, "invalid");
  assert.match(first.actions[1]!.error ?? "", /Not an existing directory/);
  assert.equal(first.actions[2]!.status, "invalid");
  assert.match(first.actions[2]!.error ?? "", /Choose one of/);

  // Applying start_session creates a unified chat with both allowedDirs (compact pi-jobs state + action cards) and links its chat id.
  const applied = await app.call("POST", `/api/chats/${chat.id}/turns/${first.id}/actions/0`, { decision: "apply" });
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  assert.equal(applied.json.action.status, "applied");
  const startedChatId = applied.json.action.resultChatId as number;
  assert.ok(Number.isInteger(startedChatId));
  const startedChat = (await app.call("GET", `/api/chats/${startedChatId}`)).json;
  assert.equal(startedChat.mode, "manage");
  assert.deepEqual(startedChat.allowedDirs, [dirA, dirB]);
  await app.replied(startedChat.turns[0].id);
  const startedPrompt = readFileSync(path.join(dirA, "prompt-1.txt"), "utf8");
  assert.match(startedPrompt, new RegExp(`${dirA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, ${dirB.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(startedPrompt, /Compact snapshot for folder chat/, "unscoped folder chats receive lean pi-jobs snapshot");
  assert.doesNotMatch(startedPrompt, /"command": "true"/, "compact snapshot omits full job commands/prompts");

  // 2. Grant dirA mid-conversation to the management chat: cwd changes -> rotates Pi sessionId and replays context.
  const granted = await app.call("PATCH", `/api/chats/${chat.id}`, { allowedDirs: [dirA] });
  assert.equal(granted.status, 200, JSON.stringify(granted.json));
  assert.equal(granted.json.mode, "manage");
  assert.equal(granted.json.cwd, dirA);
  assert.deepEqual(granted.json.allowedDirs, [dirA]);
  assert.notEqual(granted.json.sessionId, chat.sessionId, "changing cwd rotates Pi session id");

  const turn2 = await app.replied(
    (await app.call("POST", `/api/chats/${chat.id}/messages`, { message: actions([{ type: "run_job", jobId: job.id }]) })).json.turns[1].id,
  );
  assert.equal(turn2.status, "succeeded", turn2.error ?? "");
  assert.equal(turn2.actions.length, 1, "management chat with folder access still parses pi-jobs action cards");
  const prompt2 = readFileSync(path.join(dirA, "prompt-2.txt"), "utf8");
  assert.match(prompt2, /the owner has granted you direct read\/write\/command access to/);
  assert.match(prompt2, /The conversation so far/, "replays prior conversation after cwd changed");

  // 3. Adding a second folder without changing primary cwd keeps the same Pi session and updates resumed prompt.
  const expanded = await app.call("PATCH", `/api/chats/${chat.id}`, { allowedDirs: [dirA, dirB] });
  assert.equal(expanded.status, 200);
  assert.equal(expanded.json.sessionId, granted.json.sessionId, "same primary cwd preserves Pi session");
  const turn3 = await app.replied((await app.call("POST", `/api/chats/${chat.id}/messages`, { message: "Check repo-b too" })).json.turns[2].id);
  assert.equal(turn3.status, "succeeded", turn3.error ?? "");
  const prompt3 = readFileSync(path.join(dirA, "prompt-3.txt"), "utf8");
  assert.match(prompt3, /Continuing pi-jobs chat #\d+/);
  assert.match(prompt3, new RegExp(`direct read/write/command access to ${dirA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, ${dirB.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.doesNotMatch(prompt3, /The conversation so far/);

  // 4. Management chat with folder access still appears in the job's related chats.
  const jobDetail = (await app.call("GET", `/api/jobs/${job.id}`)).json;
  assert.ok(jobDetail.chats.some((c: { id: number }) => c.id === chat.id));

  // 5. Revoking folder access returns to read-only mode in the chat's private directory.
  const revoked = await app.call("PATCH", `/api/chats/${chat.id}`, { allowedDirs: [] });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.cwd, null);
  assert.deepEqual(revoked.json.allowedDirs, []);
  assert.notEqual(revoked.json.sessionId, expanded.json.sessionId);

  const calls = readFileSync(callsLog, "utf8").trim().split("\n").map((line) => line.split("|"));
  // Calls: chat#1 turn1 (chatDir), startedChat turn1 (dirA, RUN_ID), chat#1 turn2 (dirA, RUN_ID), chat#1 turn3 (dirA, same session)
  assert.equal(calls.length, 4);
  assert.equal(calls[1]![1], realpathSync(dirA));
  assert.ok(calls[1]![2]!.startsWith("chat-turn-"));
  assert.equal(calls[2]![1], realpathSync(dirA));
  assert.ok(calls[2]![2]!.startsWith("chat-turn-"));
  assert.equal(calls[3]![0], calls[2]![0], "turn 3 reused turn 2's Pi session");

  // 6. Legacy directory mode via API still supports shrinking folders (with canonicalized/deduped paths) and switching to manage mode.
  const legacyDir = (
    await app.call("POST", "/api/chats", {
      allowedDirs: [dirA, dirB],
      mode: "directory",
      message: "Inspect both repos",
    })
  ).json;
  assert.equal(legacyDir.mode, "directory");
  await app.replied(legacyDir.turns[0].id);

  const shrunk = await app.call("PATCH", `/api/chats/${legacyDir.id}`, {
    allowedDirs: [dirA, path.join(dirA, "..", path.basename(dirA))],
  });
  assert.equal(shrunk.status, 200);
  assert.deepEqual(shrunk.json.allowedDirs, [dirA]);
  assert.equal(shrunk.json.sessionId, legacyDir.sessionId, "same primary cwd preserves session");
  const shrunkTurn = await app.replied(
    (await app.call("POST", `/api/chats/${legacyDir.id}/messages`, { message: "Check scope" })).json.turns[1].id,
  );
  assert.equal(shrunkTurn.status, "succeeded", shrunkTurn.error ?? "");
  const shrunkPrompt = readFileSync(path.join(dirA, "prompt-5.txt"), "utf8");
  assert.match(shrunkPrompt, new RegExp(`Granted directory: ${dirA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} only\\.`));

  // 7. Switching mode mid-chat keeps granted folders, rotates the Pi session, and replays context with the new mode's rules.
  const toManage = await app.call("PATCH", `/api/chats/${legacyDir.id}`, { mode: "manage" });
  assert.equal(toManage.status, 200, JSON.stringify(toManage.json));
  assert.equal(toManage.json.mode, "manage");
  assert.deepEqual(toManage.json.allowedDirs, [dirA]);
  assert.notEqual(toManage.json.sessionId, shrunk.json.sessionId, "changing mode rotates Pi session id");
  const switchedTurn = await app.replied(
    (await app.call("POST", `/api/chats/${legacyDir.id}/messages`, { message: actions([{ type: "run_job", jobId: job.id }]) })).json.turns[2].id,
  );
  assert.equal(switchedTurn.status, "succeeded", switchedTurn.error ?? "");
  assert.equal(switchedTurn.actions.length, 1, "switched chat now parses pi-jobs action cards");
  const switchedPrompt = readFileSync(path.join(dirA, "prompt-6.txt"), "utf8");
  assert.match(switchedPrompt, /The conversation so far/, "mode switch replays prior conversation instead of falsely resuming");
  assert.match(switchedPrompt, /Available actions:/, "mode switch gives full manage-mode instructions");

  // Scoped chats and folderless chats reject switching to directory mode.
  assert.equal((await app.call("PATCH", `/api/chats/${chat.id}`, { mode: "directory" })).status, 400);
  const emptyUnscoped = (await app.call("POST", "/api/chats", { message: "Hello" })).json;
  await app.replied(emptyUnscoped.turns[0].id);
  assert.equal((await app.call("PATCH", `/api/chats/${emptyUnscoped.id}`, { mode: "directory" })).status, 400);
});

test("chat_turns.session_id backfills once on migration and never overwrites legitimate null turns on later restarts", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { Store } = await import("../src/store.ts");
  const app = await startApp(t);
  const dirA = path.join(app.root, "migrated-repo");
  mkdirSync(dirA, { recursive: true });

  // Build a pre-migration database whose chat_turns table lacks the session_id column.
  const preDbPath = path.join(app.root, "pre-migration.db");
  const rawDb = new DatabaseSync(preDbPath);
  rawDb.exec(`
    CREATE TABLE settings (id INTEGER PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used_at TEXT);
    CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, repo_path TEXT NOT NULL, base_ref TEXT NOT NULL, prompt TEXT NOT NULL, agent TEXT, schedule TEXT, webhook_token TEXT, timeout_minutes INTEGER NOT NULL, retries INTEGER NOT NULL DEFAULT 2, check_command TEXT, enabled INTEGER NOT NULL DEFAULT 1, last_fired_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE runs (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL, agent TEXT NOT NULL, payload TEXT, attempt INTEGER NOT NULL DEFAULT 1, retry_of INTEGER, not_before TEXT, follow_up_of INTEGER, instructions TEXT, summary TEXT, replied_at TEXT, closed_at TEXT, branch TEXT, worktree TEXT, base_commit TEXT, head_commit TEXT, commits INTEGER, exit_code INTEGER, check_status TEXT, error TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
    CREATE TABLE watch_items (job_id INTEGER NOT NULL, item_id TEXT NOT NULL, first_seen_at TEXT NOT NULL, PRIMARY KEY (job_id, item_id));
    CREATE TABLE chats (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, job_id INTEGER, run_id INTEGER, inbox INTEGER NOT NULL DEFAULT 0, cwd TEXT, agent TEXT NOT NULL, session_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE chat_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, message TEXT NOT NULL, reply TEXT, actions_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, error TEXT, exit_code INTEGER, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
    INSERT INTO chats (id, title, agent, session_id, created_at, updated_at) VALUES (1, 'Old chat', 'pi', 'legacy-session-1', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO chat_turns (id, chat_id, message, reply, status, exit_code, created_at, started_at, finished_at) VALUES (1, 1, 'Before upgrade', 'Old reply', 'succeeded', 0, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '2026-12-01T00:01:00Z');
  `);
  rawDb.close();

  // First open adds chat_turns.session_id and backfills the pre-migration turn.
  const migrated = new Store(preDbPath);
  assert.equal(migrated.chatTurns(1)[0]!.sessionId, "legacy-session-1");

  // A new turn from a non-session agent finishes with session_id = NULL; a later restart must keep it NULL.
  const nonSessionTurn = migrated.createTurn(1, "Non-session turn");
  migrated.updateTurn(nonSessionTurn.id, { status: "succeeded", exitCode: 0, sessionId: null, finishedAt: "2026-12-01T00:02:00Z" });
  migrated.close();

  const restarted = new Store(preDbPath);
  assert.equal(restarted.chatTurns(1)[0]!.sessionId, "legacy-session-1");
  assert.equal(restarted.chatTurns(1)[1]!.sessionId, null, "later restarts must not backfill legitimate null session_id turns");
  restarted.close();

  // End-to-end check: a chat whose earlier turn has session_id = NULL (non-session agent) does not falsely resume on Pi.
  const bin = path.join(app.root, "bin-migrate");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "pi"),
    `#!/bin/sh\ncase "$1" in models|claude) exit 1;; esac\nmode=$1; shift\nif [ "$1" = "--session-id" ]; then shift 2; fi\nexec '${process.execPath}' '${FAKE_CHAT}' "$mode" "$@"\n`,
  );
  chmodSync(path.join(bin, "pi"), 0o755);
  const settings = app.store.getSettings();
  settings.agents.pi!.command = `${path.join(bin, "pi")} reply {prompt}`;
  app.store.saveSettings(settings);

  const chat = (await app.call("POST", "/api/chats", { message: "Original question before upgrade" })).json;
  const turn1 = await app.replied(chat.turns[0].id);
  assert.equal(turn1.status, "succeeded", turn1.error ?? "");
  const granted = await app.call("PATCH", `/api/chats/${chat.id}`, { allowedDirs: [dirA] });
  assert.equal(granted.status, 200);
  assert.notEqual(granted.json.sessionId, chat.sessionId);

  const turn2 = await app.replied((await app.call("POST", `/api/chats/${chat.id}/messages`, { message: "Now fix it in migrated-repo" })).json.turns[1].id);
  assert.equal(turn2.status, "succeeded", turn2.error ?? "");
  const prompt2 = readFileSync(path.join(dirA, "prompt-1.txt"), "utf8");
  assert.match(prompt2, /The conversation so far/, "must replay earlier transcript after session rotation");
  assert.match(prompt2, /Original question before upgrade/);
});

test("chat sees existing folders and can move, organize, rename, and remove job folders via action cards", async (t) => {
  const app = await startApp(t);
  const backup = (
    await app.call("POST", "/api/jobs", {
      name: "DB backup",
      folder: "Backups",
      kind: "command",
      repoPath: app.repo,
      command: "true",
    })
  ).json;
  const finance = (
    await app.call("POST", "/api/jobs", {
      name: "Finance sync",
      kind: "command",
      repoPath: app.repo,
      command: "true",
    })
  ).json;
  const triage = (
    await app.call("POST", "/api/jobs", {
      name: "Support triage",
      repoPath: app.repo,
      prompt: "Triage issues",
    })
  ).json;

  // Turn 1: propose single-job move via update_job, bulk organize_jobs, and rename_folder.
  const created = await app.call("POST", "/api/chats", {
    message: actions([
      {
        type: "organize_jobs",
        summary: "Group Finance and Support jobs into folders.",
        moves: [
          { jobId: finance.id, folder: "Finance" },
          { jobId: triage.id, folder: "Support" },
        ],
      },
      {
        type: "update_job",
        jobId: backup.id,
        summary: "Move DB backup into Ops.",
        changes: { folder: "Ops" },
      },
      {
        type: "update_job",
        jobId: backup.id,
        changes: { folder: "  Backups  " }, // no-op after normalization -> invalid
      },
    ]),
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const chatId = created.json.id as number;
  const turn1 = await app.replied(created.json.turns[0].id);
  assert.equal(turn1.status, "succeeded", turn1.error ?? "");

  // Verify prompt included existing folders and job folder fields.
  const prompt1 = readFileSync(path.join(app.chats.chatDir(chatId), "prompt-1.txt"), "utf8");
  assert.match(prompt1, /"folders": \[\s*"Backups"\s*\]/);
  assert.match(prompt1, /organize_jobs/);
  assert.match(prompt1, /rename_folder/);

  assert.deepEqual(
    turn1.actions.map((a) => [a.type, a.status, a.risky, a.title]),
    [
      ["organize_jobs", "proposed", false, "Organize 2 jobs into 2 folders"],
      ["update_job", "proposed", false, `Move job #${backup.id} "DB backup" to folder "Ops"`],
      ["update_job", "invalid", false, "update_job"],
    ],
  );

  // Apply organize_jobs and update_job.
  const appliedOrg = await app.call("POST", `/api/chats/${chatId}/turns/${turn1.id}/actions/0`, { decision: "apply" });
  assert.equal(appliedOrg.status, 200, JSON.stringify(appliedOrg.json));
  assert.equal(appliedOrg.json.action.status, "applied");
  assert.equal(appliedOrg.json.action.result, "Organized 2 jobs");
  assert.equal((await app.call("GET", `/api/jobs/${finance.id}`)).json.folder, "Finance");
  assert.equal((await app.call("GET", `/api/jobs/${triage.id}`)).json.folder, "Support");
  // Related chats on an organized job should include this chat.
  const triageView = (await app.call("GET", `/api/jobs/${triage.id}`)).json;
  assert.ok(triageView.chats.some((c: { id: number }) => c.id === chatId), "organize_jobs links chat to affected jobs");

  const appliedMove = await app.call("POST", `/api/chats/${chatId}/turns/${turn1.id}/actions/1`, { decision: "apply" });
  assert.equal(appliedMove.status, 200);
  assert.equal(appliedMove.json.action.status, "applied");
  assert.equal((await app.call("GET", `/api/jobs/${backup.id}`)).json.folder, "Ops");

  // Turn 2: rename_folder to merge Ops -> Finance, and verify stale basis refusal on organize_jobs.
  const sent2 = await app.call("POST", `/api/chats/${chatId}/messages`, {
    message: actions([
      { type: "rename_folder", from: "Ops", to: "Finance" },
      { type: "organize_jobs", moves: [{ jobId: triage.id, folder: "Archive" }] },
    ]),
  });
  const turn2 = await app.replied(sent2.json.turns[1].id);
  assert.equal(turn2.actions[0]!.title, 'Merge folder "Ops" into "Finance" (1 job)');
  assert.equal(turn2.actions[0]!.risky, false);

  const appliedRename = await app.call("POST", `/api/chats/${chatId}/turns/${turn2.id}/actions/0`, { decision: "apply" });
  assert.equal(appliedRename.status, 200);
  assert.equal(appliedRename.json.action.status, "applied");
  assert.equal((await app.call("GET", `/api/jobs/${backup.id}`)).json.folder, "Finance");

  // Mutate triage's folder externally before applying action 1 -> stale basis must refuse.
  await app.call("PATCH", `/api/jobs/${triage.id}`, { folder: "Other" });
  const stale = await app.call("POST", `/api/chats/${chatId}/turns/${turn2.id}/actions/1`, { decision: "apply" });
  assert.equal(stale.status, 200);
  assert.equal(stale.json.action.status, "failed");
  assert.match(stale.json.action.error ?? "", /changed since this was proposed/);
});

test("chat has full pi-jobs CLI access via ephemeral per-turn credentials while protecting tokens and tracking sourceChatId", async (t) => {
  const app = await startApp(t);
  const cliScript = path.join(app.root, "chat-cli-agent.mjs");
  writeFileSync(
    cliScript,
    [
      'import { execFileSync } from "node:child_process";',
      'const run = (args) => execFileSync("pi-jobs", args, { encoding: "utf8" });',
      'const jobsOut = JSON.parse(run(["jobs", "--json"]));',
      'const targetId = jobsOut[0].id;',
      'const docOut = JSON.parse(run(["doctor", "--json"]));',
      'const preOut = JSON.parse(run(["job", "preflight", String(targetId), "--no-watch", "--json"]));',
      'const updOut = JSON.parse(run(["job", "update", String(targetId), "--schedule", "0 8 * * *", "--json"]));',
      'const runOut = JSON.parse(run(["job", "run", String(targetId), "--wait", "--json"]));',
      "let tokenBlocked = false;",
      "try { run(['token', 'list']); } catch { tokenBlocked = true; }",
      'console.log(JSON.stringify({ jobsCount: jobsOut.length, hasWebhookTokenField: "webhookToken" in jobsOut[0], doctorOk: typeof docOut.ok === "boolean", preOk: preOut.ok, schedule: updOut.schedule, startedRunId: runOut.id, runStatus: runOut.status, tokenBlocked, configFile: process.env.PI_JOBS_CLIENT_CONFIG }));',
    ].join("\n"),
  );
  const settings = app.store.getSettings();
  settings.agents.pi!.command = `${process.execPath} ${cliScript} {prompt}`;
  app.store.saveSettings(settings);

  await app.call("POST", "/api/jobs", {
    name: "CLI Managed",
    kind: "command",
    command: "true",
    repoPath: app.repo,
    webhookEnabled: true,
  });

  const created = await app.call("POST", "/api/chats", { message: "Check preflight, update schedule, and run." });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const turn = await app.replied(created.json.turns[0].id);
  assert.equal(turn.status, "succeeded", turn.error ?? "");
  const report = JSON.parse(turn.reply ?? "{}") as {
    jobsCount: number;
    hasWebhookTokenField: boolean;
    doctorOk: boolean;
    preOk: boolean;
    schedule: string;
    startedRunId: number;
    runStatus: string;
    tokenBlocked: boolean;
    configFile: string;
  };
  assert.equal(report.jobsCount, 1);
  assert.equal(report.hasWebhookTokenField, false, "webhook secrets are never exposed in pi-jobs jobs --json");
  assert.equal(report.doctorOk, true);
  assert.equal(report.preOk, true);
  assert.equal(report.schedule, "0 8 * * *");
  assert.equal(report.runStatus, "succeeded");
  assert.equal(report.tokenBlocked, true, "token commands are blocked inside Chat");
  assert.equal(existsSync(report.configFile), false, "ephemeral per-turn client config is deleted when the turn ends");

  const itemDetail = (await app.call("GET", `/api/runs/${report.startedRunId}/item`)).json;
  assert.equal(itemDetail.runs[0].sourceChatId, created.json.id, "CLI-started runs link back to the chat");
  assert.equal(itemDetail.runs[0].requestedBy, `chat:#${created.json.id}`);
  assert.ok(itemDetail.chats.some((c: { id: number }) => c.id === created.json.id));
});

test("multi-item Inbox chat populates selectedItems context, grants existing item repos safely, links related chats, and allows switching agent", async (t) => {
  const app = await startApp(t);
  const repoB = path.join(app.root, "repo-b");
  mkdirSync(repoB, { recursive: true });
  const missingRepo = path.join(app.root, "missing-repo");
  mkdirSync(missingRepo, { recursive: true });

  const settings = app.store.getSettings();
  settings.agents["pi-agy"] = { command: `${process.execPath} ${FAKE_CHAT} reply {prompt}` };
  app.store.saveSettings(settings);

  const jobA = (await app.call("POST", "/api/jobs", { name: "Job A", kind: "command", command: "echo failA >&2; exit 2", repoPath: app.repo, retries: 0 })).json;
  const jobB = (await app.call("POST", "/api/jobs", { name: "Job B", kind: "command", command: "echo failB >&2; exit 3", repoPath: repoB, retries: 0 })).json;
  const jobMissing = (await app.call("POST", "/api/jobs", { name: "Job Missing", kind: "command", command: "exit 1", repoPath: missingRepo, retries: 0 })).json;

  const runA = await waitForFinish(app.runner, (await app.call("POST", `/api/jobs/${jobA.id}/run`, {})).json.id);
  const runB = await waitForFinish(app.runner, (await app.call("POST", `/api/jobs/${jobB.id}/run`, {})).json.id);
  const runMissing = await waitForFinish(app.runner, (await app.call("POST", `/api/jobs/${jobMissing.id}/run`, {})).json.id);
  rmSync(missingRepo, { recursive: true, force: true });

  const created = await app.call("POST", "/api/chats", {
    inbox: true,
    runIds: [runA.id, runB.id, runMissing.id],
    grantItemRepos: true,
    agent: "pi-agy",
    message: "Diagnose and fix these selected failures.",
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.agent, "pi-agy");
  assert.deepEqual(created.json.runIds, [runA.id, runB.id, runMissing.id]);
  assert.deepEqual(created.json.allowedDirs, [app.repo, repoB], "grants existing item repos while skipping missing directories");
  const turn1 = await app.replied(created.json.turns[0].id);
  assert.equal(turn1.status, "succeeded", turn1.error ?? "");

  const prompt1 = readFileSync(path.join(app.repo, "prompt-1.txt"), "utf8");
  assert.match(prompt1, /focused on 3 selected Inbox items/);
  const state = JSON.parse(prompt1.slice(prompt1.indexOf("```json\n") + 8, prompt1.lastIndexOf("\n```")));
  assert.equal(state.selectedItems.length, 3);
  assert.deepEqual(
    state.selectedItems.map((i: { latestRunId: number }) => i.latestRunId),
    [runA.id, runB.id, runMissing.id],
  );
  // Focused jobs of selected items include full command/prompt details.
  const jobBState = state.jobs.find((j: { id: number }) => j.id === jobB.id);
  assert.equal(jobBState.command, "echo failB >&2; exit 3");

  // Multi-item chat links back on both items and jobs.
  const itemB = (await app.call("GET", `/api/runs/${runB.id}/item`)).json;
  assert.ok(itemB.chats.some((c: { id: number }) => c.id === created.json.id));
  const jobBDetail = (await app.call("GET", `/api/jobs/${jobB.id}`)).json;
  assert.ok(jobBDetail.chats.some((c: { id: number }) => c.id === created.json.id));

  // Switching agent via PATCH rotates sessionId and updates chat.agent.
  const switched = await app.call("PATCH", `/api/chats/${created.json.id}`, { agent: "pi" });
  assert.equal(switched.status, 200, JSON.stringify(switched.json));
  assert.equal(switched.json.agent, "pi");
  assert.notEqual(switched.json.sessionId, created.json.sessionId);
});

test("multi-item triage enforces read-only CLI while proposing batch_items / propose_run cards, and same-repo batching settles bundled siblings into one run", async (t) => {
  const app = await startApp(t);
  const otherRoot = path.join(app.root, "other");
  mkdirSync(otherRoot, { recursive: true });
  const otherRepo = makeRepo(otherRoot);

  const triageJob = (
    await app.call("POST", "/api/jobs", {
      name: "Support triage (Myai)",
      repoPath: app.repo,
      baseRef: "main",
      prompt: "Handle report: {{payload}}",
      approveRuns: true,
      proposeBeforeApproval: false,
    })
  ).json;
  const otherJob = (
    await app.call("POST", "/api/jobs", {
      name: "Other repo triage",
      repoPath: otherRepo,
      baseRef: "main",
      prompt: "Other: {{payload}}",
      approveRuns: true,
    })
  ).json;

  const triggerWebhook = (jobId: number, payload: Record<string, unknown>) => {
    const res = app.runner.trigger(app.store.getJob(jobId)!, "webhook", JSON.stringify(payload));
    if (!("run" in res)) throw new Error("expected run");
    return res.run;
  };
  const hook1 = triggerWebhook(triageJob.id, { reference: "MY-101", description: "Fix Bonjour dns-sd buffering" });
  const hook2 = triggerWebhook(triageJob.id, { reference: "MY-102", description: "Keep Full control of this Mac Settings-only" });
  const hook3 = triggerWebhook(triageJob.id, { reference: "MY-103", description: "Clarify network toggle copy" });
  const otherHook = triggerWebhook(otherJob.id, { reference: "OT-1", description: "Different repository report" });

  // Cross-repo batching is refused cleanly with 409.
  const crossRepo = await app.call("POST", "/api/items/batch", { runIds: [hook1.id, otherHook.id] });
  assert.equal(crossRepo.status, 409);
  assert.match(crossRepo.json.error ?? "", /same repository/);

  // Agent script for read-only triage: verifies read-only CLI works, mutating CLI is blocked with 403, and proposes batch_items + propose_run cards.
  const triageAgent = path.join(app.root, "triage-agent.mjs");
  writeFileSync(
    triageAgent,
    [
      'import { execFileSync } from "node:child_process";',
      'const run = (args) => execFileSync("pi-jobs", args, { encoding: "utf8" });',
      'const waiting = JSON.parse(run(["items", "--waiting", "--json"]));',
      "let writeBlocked = false;",
      `try { run(["run", "cancel", "${hook3.id}"]); } catch { writeBlocked = true; }`,
      'console.log(`Waiting count=${waiting.length}, writeBlocked=${writeBlocked}`);',
      'console.log("```pi-jobs-actions");',
      `console.log(JSON.stringify([`,
      `  { type: "batch_items", runIds: [${hook1.id}, ${hook2.id}], instructions: "Keep Full control Settings-only and fix dns-sd buffering together", summary: "Combine MY-101 and MY-102 into one Myai worktree run." },`,
      `  { type: "propose_run", runId: ${hook3.id}, instructions: "Check whether Settings already explains the network toggle", summary: "Take a steered read-only first look at MY-103." }`,
      `]));`,
      'console.log("```");',
    ].join("\n"),
  );
  const settings = app.store.getSettings();
  settings.agents["triage-bot"] = { command: `${process.execPath} ${triageAgent} {prompt}` };
  app.store.saveSettings(settings);

  const created = await app.call("POST", "/api/chats", {
    inbox: true,
    intent: "triage",
    runIds: [hook1.id, hook2.id, hook3.id],
    grantItemRepos: true,
    agent: "triage-bot",
    message: "Combine 101 and 102 with Full control kept Settings-only; take a first look at 103.",
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const turn = await app.replied(created.json.turns[0].id);
  assert.equal(turn.status, "succeeded", turn.error ?? "");
  assert.match(turn.reply ?? "", /Waiting count=4, writeBlocked=true/);
  assert.equal(turn.actions.length, 2);
  assert.equal(turn.actions[0]!.type, "batch_items");
  assert.equal(turn.actions[0]!.status, "proposed");
  assert.equal(turn.actions[1]!.type, "propose_run");
  assert.equal(turn.actions[1]!.status, "proposed");

  // The batch has its own branch and item; originals remain available for a split.
  const appliedBatch = await app.call("POST", `/api/chats/${created.json.id}/turns/${turn.id}/actions/0`, { decision: "apply" });
  assert.equal(appliedBatch.status, 200, JSON.stringify(appliedBatch.json));
  assert.equal(appliedBatch.json.action.status, "applied");
  const id = appliedBatch.json.action.resultRunId;
  assert.ok(id > otherHook.id);
  const finishedBatch = await waitForFinish(app.runner, id);
  assert.equal(finishedBatch.status, "succeeded");
  assert.equal(finishedBatch.sourceChatId, created.json.id);
  assert.match(finishedBatch.instructions ?? "", /Keep Full control Settings-only and fix dns-sd buffering together/);
  assert.match(finishedBatch.instructions ?? "", /MY-102/);

  const bundledSibling = (await app.call("GET", `/api/runs/${hook2.id}/item`)).json;
  assert.equal(bundledSibling.batch.id, id);
  assert.equal(bundledSibling.batch.outcome, "active");
  assert.equal(bundledSibling.runs[0].status, "awaiting_approval");
  for (const action of ["approve", "cancel", "propose"]) {
    assert.equal((await app.call("POST", `/api/runs/${hook2.id}/${action}`, {})).status, 409);
  }
  assert.equal((await app.call("POST", "/api/items/batch", { runIds: [hook1.id, hook2.id] })).status, 409);
  assert.equal((await app.call("POST", `/api/items/${id}/batch/split`, { expectedRunId: hook1.id })).status, 409);
  assert.equal((await app.call("POST", `/api/items/${id}/batch/split`, { expectedRunId: id })).status, 200);
  assert.equal(app.store.getRun(id)!.headCommit, finishedBatch.headCommit);
  for (const original of [hook1, hook2]) {
    assert.equal((await app.call("GET", `/api/runs/${original.id}/item`)).json.state, "approval");
  }

  // Apply propose_run with owner note on hook3.
  const doneProposalPromise = new Promise<number>((resolve) => {
    const onDone = (r: { id: number; mode: string }) => {
      if (r.mode === "propose") {
        app.runner.off("finished", onDone);
        resolve(r.id);
      }
    };
    app.runner.on("finished", onDone);
  });
  const appliedPropose = await app.call("POST", `/api/chats/${created.json.id}/turns/${turn.id}/actions/1`, { decision: "apply" });
  assert.equal(appliedPropose.status, 200, JSON.stringify(appliedPropose.json));
  assert.equal(appliedPropose.json.action.status, "applied");
  const proposalRunId = await doneProposalPromise;
  const finishedProposal = app.store.getRun(proposalRunId)!;
  assert.equal(finishedProposal.mode, "propose");
  assert.equal(finishedProposal.instructions, "Check whether Settings already explains the network toggle");
});

test("multi-item action turn can run `pi-jobs item batch` directly via CLI with a natural-language note", async (t) => {
  const app = await startApp(t);
  const triageJob = (
    await app.call("POST", "/api/jobs", {
      name: "Home Server triage",
      repoPath: app.repo,
      baseRef: "main",
      prompt: "Handle: {{payload}}",
      approveRuns: true,
      proposeBeforeApproval: false,
    })
  ).json;
  const h1Res = app.runner.trigger(app.store.getJob(triageJob.id)!, "webhook", JSON.stringify({ reference: "HS-1", description: "Susan setup dead-end" }));
  const h2Res = app.runner.trigger(app.store.getJob(triageJob.id)!, "webhook", JSON.stringify({ reference: "HS-2", description: "Follow-up on Susan setup" }));
  if (!("run" in h1Res) || !("run" in h2Res)) throw new Error("expected runs");
  const h1 = h1Res.run;
  const h2 = h2Res.run;

  const actionAgent = path.join(app.root, "action-agent.mjs");
  writeFileSync(
    actionAgent,
    [
      'import { execFileSync } from "node:child_process";',
      `const out = JSON.parse(execFileSync("pi-jobs", ["item", "batch", "${h1.id}", "${h2.id}", "--note", "Fold HS-2 into HS-1 and fix Susan setup navigation", "--wait", "--json"], { encoding: "utf8" }));`,
      'console.log(JSON.stringify({ id: out.id, status: out.status }));',
    ].join("\n"),
  );
  const settings = app.store.getSettings();
  settings.agents["action-bot"] = { command: `${process.execPath} ${actionAgent} {prompt}` };
  app.store.saveSettings(settings);

  const created = await app.call("POST", "/api/chats", {
    inbox: true,
    intent: "action",
    runIds: [h1.id, h2.id],
    grantItemRepos: true,
    agent: "action-bot",
    message: "HS-2 is a duplicate follow-up of HS-1 — combine them and fix Susan setup.",
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const turn = await app.replied(created.json.turns[0].id);
  assert.equal(turn.status, "succeeded", turn.error ?? "");
  const parsed = JSON.parse(turn.reply ?? "{}") as { id: number; status: string };
  assert.ok(parsed.id > h2.id);
  assert.equal(parsed.status, "succeeded");

  const waiting = (await app.call("GET", "/api/items?waiting=1")).json;
  assert.equal(waiting.length, 1, "the two waiting approvals collapse into one combined item ready to review");
  assert.equal(waiting[0].id, parsed.id);
  assert.equal(waiting[0].state, "review");
  const accepted = await app.call("POST", `/api/items/${parsed.id}/batch/accept`, { expectedRunId: parsed.id });
  assert.equal(accepted.status, 200);
  assert.equal(app.store.batchFor(h2.id)?.outcome, "accepted");
  assert.equal((await app.call("GET", "/api/items?waiting=1")).json.length, 0);
});

test("unscoped read-only planning chat includes job descriptions and proposes organize_jobs cards", async (t) => {
  const app = await startApp(t);
  const backupJob = (
    await app.call("POST", "/api/jobs", {
      name: "Nightly DB snapshot",
      description: "Backs up Postgres to encrypted storage every night.",
      repoPath: app.repo,
      kind: "command",
      command: "echo ok",
    })
  ).json;

  const organizeAgent = path.join(app.root, "organize-agent.mjs");
  writeFileSync(
    organizeAgent,
    [
      'import { execFileSync } from "node:child_process";',
      "const prompt = process.argv[2] ?? '';",
      'if (!prompt.includes("Read-only planning")) throw new Error("expected read-only planning guidance");',
      'if (prompt.includes("assess the selected items")) throw new Error("should not mention selected Inbox items");',
      'if (!prompt.includes("Backs up Postgres to encrypted storage")) throw new Error("expected job description in state");',
      "let blocked = false;",
      "try {",
      `  execFileSync("pi-jobs", ["job", "update", "${backupJob.id}", "--folder", "Backups"], { stdio: "pipe" });`,
      "} catch {",
      "  blocked = true;",
      "}",
      'if (!blocked) throw new Error("expected read-only CLI token to block mutations");',
      'console.log("Grouped the database snapshot under Backups.\\n\\n```pi-jobs-actions\\n" + JSON.stringify([{ type: "organize_jobs", summary: "File database backup under Backups.", moves: [{ jobId: ' +
        backupJob.id +
        ', folder: "Backups" }] }]) + "\\n```");',
    ].join("\n"),
  );
  const settings = app.store.getSettings();
  settings.agents["org-bot"] = { command: `${process.execPath} ${organizeAgent} {prompt}` };
  app.store.saveSettings(settings);

  const created = await app.call("POST", "/api/chats", {
    intent: "triage",
    agent: "org-bot",
    message: "Organize my unfiled jobs into folders.",
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const turn = await app.replied(created.json.turns[0].id);
  assert.equal(turn.status, "succeeded", turn.error ?? "");
  assert.equal(turn.actions.length, 1);
  assert.equal(turn.actions[0]!.type, "organize_jobs");
  assert.equal(app.store.getJob(backupJob.id)!.folder, null, "read-only turn must not mutate folders directly");

  const applied = await app.call("POST", `/api/chats/${created.json.id}/turns/${turn.id}/actions/0`, { decision: "apply" });
  assert.equal(applied.status, 200, JSON.stringify(applied.json));
  assert.equal(applied.json.action.status, "applied");
  assert.equal(app.store.getJob(backupJob.id)!.folder, "Backups");
});
