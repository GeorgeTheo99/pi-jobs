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
import { setup, waitForFinish } from "./helpers.ts";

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
  app.store.updateRun(app.store.createRelease(released, "pi", "Release it", "release").id, { status: "failed" });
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
  assert.equal((await app.call("POST", "/api/chats", { message: "Hi", cwd: workDir, inbox: true })).status, 400);
  assert.equal((await app.call("POST", "/api/chats", { message: "Hi", cwd: workDir, jobId: job.id })).status, 400);

  const created = await app.call("POST", "/api/chats", {
    cwd: `${workDir}/`,
    message: actions([{ type: "run_job", jobId: job.id }]),
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.cwd, workDir);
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
