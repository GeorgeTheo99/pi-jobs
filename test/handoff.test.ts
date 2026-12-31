import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { interactivePiArgv } from "../src/agents.ts";
import { createApp } from "../src/app.ts";
import { ChatRunner } from "../src/chat.ts";
import { loadConfig } from "../src/config.ts";
import { createTmuxExecutor, HandoffService, type TmuxExecutor, type TmuxWindow } from "../src/handoff.ts";
import { Runner } from "../src/runner.ts";
import { Scheduler } from "../src/scheduler.ts";
import { Store, type Run } from "../src/store.ts";
import { executionScope } from "../src/team.ts";
import { git, makeRepo, setup, waitForFinish } from "./helpers.ts";

const execFileP = promisify(execFile);

class FakeTmux implements TmuxExecutor {
  available = true;
  windows: TmuxWindow[] = [];
  opened: Parameters<TmuxExecutor["openWindow"]>[0][] = [];
  selected: string[] = [];
  private nextIndex = 5;

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  async listWindows(): Promise<TmuxWindow[]> {
    return [...this.windows];
  }

  async openWindow(opts: Parameters<TmuxExecutor["openWindow"]>[0]): Promise<TmuxWindow> {
    this.opened.push(opts);
    const index = this.nextIndex++;
    const win: TmuxWindow = { session: opts.session, index, id: `@${index + 10}`, name: opts.name, sessionId: opts.sessionId, exitCode: null };
    this.windows.push(win);
    return win;
  }

  async selectWindow(windowId: string): Promise<boolean> {
    if (!this.windows.some((w) => w.id === windowId)) return false;
    this.selected.push(windowId);
    return true;
  }
}

async function startHandoffApp(t: TestContext) {
  const ctx = setup();
  return { ...ctx, ...await startServer(t, ctx) };
}

async function startServer(t: TestContext, ctx: Pick<ReturnType<typeof setup>, "root" | "store" | "runner" | "cleanup">) {
  const stateDir = path.join(ctx.root, "state");
  const handoffDir = path.join(ctx.root, "handoffs");
  const config = { ...loadConfig({}), stateDir, uiDir: path.join(ctx.root, "no-ui"), repoRoots: [ctx.root] };
  const scheduler = new Scheduler(() => {});
  const chats = new ChatRunner({ store: ctx.store, stateDir, killGraceMs: 500, repos: ctx.runner.repos });
  const tmux = new FakeTmux();
  const handoffs = new HandoffService({
    store: ctx.store,
    stateDir,
    worktreeDir: ctx.runner.worktreeDir,
    logPath: (runId) => ctx.runner.logPath(runId),
    piModels: ctx.runner.piModels,
    handoffDir,
    tmux,
  });
  const server = createServer(createApp({ config, store: ctx.store, runner: ctx.runner, scheduler, chats, handoffs }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const { secret } = ctx.store.createToken("owner");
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
          headers: {
            authorization: `Bearer ${secret}`,
            ...(data !== undefined && { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) }),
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

  const cli = (...args: string[]) => execFileP(process.execPath, [path.resolve("src/cli.ts"), ...args, "--json"], {
    env: { ...process.env, PI_JOBS_STATE_DIR: stateDir, PI_JOBS_PORT: String(port), PI_JOBS_URL: `http://127.0.0.1:${port}`, PI_JOBS_TOKEN: secret },
  });
  return { ...ctx, call, tmux, handoffDir, handoffs, cli, chats };
}

// Management and command jobs need neither a checkout nor a running Pi installation.
async function managementApp(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-manage-"));
  const store = new Store(":memory:");
  const runner = new Runner({ store, stateDir: path.join(root, "state") });
  const app = await startServer(t, { root, store, runner, cleanup: async () => {
    await runner.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  } });
  const job = (name: string) => store.createJob({
    name, repoPath: root, kind: "command", command: "private-command", prompt: "", baseRef: "main", agent: null,
    schedule: null, timeoutMinutes: 5, checkCommand: null, pushBranch: false, catchUp: false, retries: 0,
    watchCommand: null, approveRuns: true, proposeBeforeApproval: false, releaseInstructions: null,
    verifyCommand: null, autoRelease: false, enabled: true,
  }, "private-webhook");
  const post = (route: string, body: unknown = {}) => app.call("POST", `/api/handoffs/${route}`, body);
  return { ...app, job, post };
}

test("team CLI previews YAML, applies an exact revision and opens a real handoff record", async t => {
  const { cli, root, tmux } = await managementApp(t);
  const file = path.join(root, "team file.yml");
  writeFileSync(file, [
    "schemaVersion: 1",
    "products: [{key: garden, name: Garden}]",
    "profiles: [{key: lead, name: Lead, launcher: pi, products: [garden], remit: Review the design}]",
    "jobs: []",
  ].join("\n"));
  const args = ["team", "import", "--file", file];
  const preview = JSON.parse((await cli(...args)).stdout);
  assert.equal(preview.applied, false);
  assert.deepEqual(JSON.parse((await cli("team", "export")).stdout).profiles, []);
  const apply = () => cli(...args, "--revision", preview.revision);
  assert.equal(JSON.parse((await apply()).stdout).applied, true);
  await assert.rejects(apply(), /Preview again/);
  assert.deepEqual(JSON.parse((await cli("team", "export")).stdout), preview.config);
  const topic = JSON.parse((await cli("team", "open", "garden", "lead", "Touch targets")).stdout);
  assert.equal(topic.profile.topic, "Touch targets");
  assert.equal(tmux.windows[0]?.sessionId, topic.sessionId);
});

test("general and project topics with the same name never share a transcript or brief", async t => {
  const { call, cli, tmux } = await managementApp(t);
  const key = "designer";
  const profile = { key, name: "Designer", launcher: "pi", remit: "Advise on design." };
  async function save(config: unknown) {
    const preview = await call("POST", "/api/team", { config });
    assert.equal(preview.status, 200);
    assert.equal((await call("POST", "/api/team", { config, revision: preview.json.revision })).status, 200);
  }
  await save({ schemaVersion: 1, profiles: [profile], jobs: [] });
  const topic = "Brainstorm";
  const general = JSON.parse((await cli("team", "open", key, topic)).stdout);
  assert.equal(general.profile.product, null);
  assert.match(readFileSync(general.handoffFile, "utf8"), /Advise on design/);
  const open = (fields: object) => call("POST", "/api/team/open", { profile: key, topic, ...fields });
  assert.equal((await open({})).json.sessionId, general.sessionId);
  assert.equal((await open({ product: null })).json.sessionId, general.sessionId);
  assert.equal((await open({ project: "missing" })).status, 400);
  assert.equal((await open({ product: "missing" })).status, 409);
  assert.equal((await open({ product: "" })).status, 409);
  assert.equal(tmux.opened.length, 1);
  await save({ schemaVersion: 1, profiles: [{ ...profile, products: ["general"] }], jobs: [],
    products: [{ key: "general", name: "General", brief: "Project-only brief" }] });
  const scoped = (await open({ product: "general" })).json;
  assert.notEqual(scoped.cwd, general.cwd);
  assert.notEqual(scoped.sessionId, general.sessionId);
  assert.match(readFileSync(scoped.handoffFile, "utf8"), /Project-only brief/);
  const unscoped = (await open({ topic: "Another conversation" })).json;
  assert.doesNotMatch(readFileSync(unscoped.handoffFile, "utf8"), /Project-only brief/);
  tmux.windows.length = 0;
  assert.equal((await open({})).json.sessionId, general.sessionId);
  assert.deepEqual(tmux.opened.at(-1)?.argv.slice(-2), ["--session", general.sessionId]);
});

async function repoTopics(t: TestContext) {
  const { call, root, tmux, store, repo: checkout } = await startHandoffApp(t);
  const repo = realpathSync.native(checkout);
  const config = {
    schemaVersion: 1,
    products: [{ key: "garden", name: "Garden", brief: "Garden only" }],
    profiles: [
      { key: "ellis", name: "Ellis", remit: "Remit for ellis", launcher: "pi", products: ["garden"], repoPath: repo },
      { key: "sam", name: "Sam", remit: "Remit for sam", launcher: "pi" },
    ],
    jobs: [],
  };
  const preview = await call("POST", "/api/team", { config });
  assert.equal(preview.status, 200, preview.json.error);
  assert.equal((await call("POST", "/api/team", { config, revision: preview.json.revision })).status, 200);
  const open = (topic = "Home", profile = "ellis", product: string | null = null, retry?: object) =>
    call("POST", "/api/team/open", { profile, product, topic, ...retry });
  const session = (id: number, action: "focus" | "resume") => call("POST", `/api/handoffs/${id}/${action}`, {});
  return { repo, root, tmux, store, open, session, config, call };
}

test("repository topics share checkout context, not transcripts, and resume only the selected writer", async t => {
  const { repo, root, tmux, open, session } = await repoTopics(t);
  const { status, json: home } = await open();
  assert.equal(status, 200, home.error);
  assert.equal(home.profile.repoPath, repo);
  assert.equal(home.cwd, repo);
  const brief = readFileSync(home.handoffFile, "utf8");
  assert.match(brief, /Remit for ellis/);
  assert.ok(brief.includes(repo));
  assert.match(brief, /checkout’s instructions/);
  assert.match(brief, /pi-jobs agent status/);
  assert.doesNotMatch(brief, /No project selected|Garden only|Remit for sam/);
  assert.equal((await open()).json.id, home.id);
  assert.deepEqual(tmux.selected, [home.tmuxWindowId]);
  assert.equal((await session(home.id, "resume")).status, 409);
  const project = (await open("Home", "ellis", "garden")).json;
  assert.match(readFileSync(project.handoffFile, "utf8"), /Garden only/);
  await open("Planning");
  const topics = path.join(root, "state", "topics");
  assert.equal(new Set(tmux.opened.map(w => w.sessionId)).size, 3);
  for (const win of tmux.opened) {
    assert.equal(win.cwd, repo);
    assert.equal(win.requireCwd, true);
    assert.equal(win.argv[0], "pi");
    assert.equal(win.argv[win.argv.indexOf("--session-id") + 1], win.sessionId);
    assert.equal(win.argv[win.argv.indexOf("--session-dir") + 1], path.join(topics, ".sessions", win.sessionId));
    assert.equal(path.dirname(win.agentFile!), topics);
  }
  tmux.windows[0]!.exitCode = 0;
  assert.equal((await open()).json.sessionId, home.sessionId);
  const resumed = tmux.opened.at(-1)!;
  assert.equal(resumed.cwd, repo);
  assert.deepEqual(resumed.argv, ["pi", "--session-dir", path.join(topics, ".sessions", home.sessionId), "--session", home.sessionId]);
  assert.notEqual(resumed.agentFile, tmux.opened[0]!.agentFile);
  assert.deepEqual(readdirSync(repo).sort(), [".git", "README.md"]);
  tmux.windows.length = 0;
  const sessions = path.join(topics, ".sessions", home.sessionId);
  renameSync(sessions, sessions + " moved");
  assert.equal((await session(home.id, "resume")).status, 409);
  assert.equal(existsSync(sessions), false);
});

test("a fresh Home requires the reviewed stopped writer and current agent, and preserves its predecessor", async t => {
  const { repo, open, session, store, tmux, config, call } = await repoTopics(t);
  const { json: home } = await open();
  await open("Planning");
  await open("Home", "ellis", "garden");
  const settings = store.getSettings();
  const original = settings.agents.pi!.command;
  settings.agents.pi!.command = "pi --model changed -p {prompt}";
  store.saveSettings(settings);
  const active = await open();
  assert.equal(active.status, 409);
  assert.match(active.json.error, /Exit Pi/);
  assert.equal(active.json.fields, undefined);
  assert.deepEqual(tmux.selected, []);
  tmux.windows[0]!.exitCode = 0;
  const stopped = await open();
  assert.equal(stopped.status, 409);
  const review = stopped.json.fields;
  assert.equal(review.freshHome, String(home.id));
  assert.equal(review.revision, (await call("GET", "/api/team")).json.revision);
  const retry = (fields: object) => open("Home", "ellis", null, fields);
  assert.equal((await retry({ freshHome: review.freshHome })).status, 400);
  assert.equal((await retry({ ...review, freshHome: String(home.id + 1) })).status, 409);
  assert.equal((await open("Home", "sam", null, review)).status, 409);
  for (const [topic, product] of [["Planning", null], ["Home", "garden"]] as const) {
    const custom = await open(topic, "ellis", product);
    assert.equal(custom.status, 409);
    assert.equal(custom.json.fields, undefined);
    assert.equal((await open(topic, "ellis", product, review)).status, 400);
  }
  config.profiles[0]!.remit = "Updated responsibilities";
  const preview = await call("POST", "/api/team", { config });
  assert.equal((await call("POST", "/api/team", { config, revision: preview.json.revision })).status, 200);
  assert.equal((await retry(review)).status, 409);
  const current = (await open()).json.fields;
  tmux.windows[0]!.exitCode = null;
  assert.equal((await retry(current)).status, 409);
  tmux.windows[0]!.sessionId = randomUUID();
  assert.equal((await retry(current)).status, 409);
  tmux.windows[0]!.sessionId = home.sessionId;
  tmux.windows[0]!.exitCode = 0;
  renameSync(repo, repo + " moved");
  assert.equal((await retry(current)).status, 409);
  assert.equal(existsSync(repo), false);
  renameSync(repo + " moved", repo);
  assert.equal(tmux.opened.length, 3);
  const results = await Promise.all([retry(current), retry(current)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const fresh = results.find(r => r.status === 200)!.json;
  assert.notEqual(fresh.sessionId, home.sessionId);
  assert.ok(tmux.opened.at(-1)!.argv.includes("--session-id"));
  assert.match(readFileSync(fresh.handoffFile, "utf8"), /Updated responsibilities/);
  assert.equal(store.getHandoff(home.id)?.resumeBlocked, true);
  assert.match(readFileSync(home.handoffFile, "utf8"), /Remit for ellis/);
  assert.equal((await retry(current)).status, 409);
  assert.equal((await open()).json.id, fresh.id);
  settings.agents.pi!.command = original;
  store.saveSettings(settings);
  assert.equal((await session(home.id, "resume")).status, 409);
  assert.equal(tmux.opened.length, 4);
});

test("expired topic focus exposes only a validated terminal and never renews a live lease", async t => {
  const { open, session, store, tmux } = await repoTopics(t);
  const { json: home } = await open();
  const settings = store.getSettings();
  settings.handoffTerminalUrl = "/terminal/";
  // Restoring the compatible launcher must not restore the old access epoch.
  const original = settings.agents.pi!.command;
  settings.agents.pi!.command = "pi --model changed -p {prompt}";
  store.saveSettings(settings);
  settings.agents.pi!.command = original;
  store.saveSettings(settings);
  for (const result of [await open(), await session(home.id, "focus")]) {
    assert.equal(result.status, 409);
    assert.match(result.json.error, /Exit Pi there/);
    assert.deepEqual(result.json.fields, { expiredTopic: String(home.id), terminalUrl: "/terminal/" });
  }
  assert.deepEqual(tmux.selected, [home.tmuxWindowId, home.tmuxWindowId]);
  for (const url of ["//other.example/", "/\\other.example/", "javascript:alert(1)", "https://name@other.example/"]) {
    settings.handoffTerminalUrl = url;
    store.saveSettings(settings);
    const result = await open();
    assert.equal(result.status, 409);
    assert.equal(result.json.fields, undefined);
  }
  settings.handoffTerminalUrl = "https://host.example/terminal/";
  store.saveSettings(settings);
  assert.equal((await open()).json.fields.terminalUrl, settings.handoffTerminalUrl);
  tmux.windows[0]!.sessionId = randomUUID();
  assert.equal((await open()).json.fields, undefined);
  assert.equal(tmux.opened.length, 1);
  tmux.windows[0]!.sessionId = home.sessionId;
  tmux.windows[0]!.exitCode = 0;
  assert.equal((await open()).json.sessionId, home.sessionId);
  assert.equal((await open()).status, 200);
  assert.equal(tmux.opened.length, 2);
});

test("job and item handoffs cannot open or resume against a replaced registered checkout", async t => {
  const { repo, root, store, call, tmux, session } = await repoTopics(t);
  const current = await call("GET", "/api/team");
  const job = (await call("POST", "/api/jobs", {
    name: "Run a review", repoPath: repo, baseRef: "main", prompt: "Check the garden.",
    responsibility: { profile: "ellis", revision: current.json.revision },
  })).json;
  assert.ok(job.id, job.error);
  const run = store.createRun(job.id, "webhook", "pi", null, "awaiting_approval");
  const openJob = () => call("POST", `/api/jobs/${job.id}/handoff`, {});
  const openItem = () => call("POST", `/api/runs/${run.id}/handoff`, {});
  const a = await openJob();
  assert.equal(a.status, 200, a.json.error);
  const b = await openItem();
  assert.equal(b.status, 200, b.json.error);
  tmux.windows.length = 0;
  renameSync(repo, repo + " old");
  makeRepo(root);
  for (const open of [openJob, openItem, () => session(a.json.id, "resume"), () => session(b.json.id, "resume")]) {
    const response = await open();
    assert.equal(response.status, 409);
    assert.match(response.json.error, /replaced/);
  }
  assert.equal(tmux.opened.length, 2);
});

test("repository topics refuse missing or redirected checkouts on open, focus and resume", async t => {
  const { repo, tmux, open, session } = await repoTopics(t);
  const { json: home } = await open();
  renameSync(repo, repo + " moved");
  assert.equal((await open("New")).status, 409);
  assert.equal((await open()).status, 409);
  assert.equal((await session(home.id, "focus")).status, 409);
  assert.equal(existsSync(repo), false);
  symlinkSync(repo + " moved", repo);
  tmux.windows.length = 0;
  assert.equal((await open()).status, 409);
  assert.equal((await session(home.id, "resume")).status, 409);
  assert.equal(tmux.opened.length, 1);
  assert.deepEqual(tmux.selected, []);
});

test("a repository topic rejects a recycled window and a prior specialist cwd even with a matching runtime", async t => {
  const { root, tmux, store, open, session } = await repoTopics(t);
  const { json: specialist } = await open("Home", "sam");
  assert.equal(specialist.cwd, path.join(root, "state", "topics", ".general", "sam"));
  assert.ok(!tmux.opened[0]!.argv.includes("--session-dir"));
  const { json: home } = await open();
  assert.notEqual(home.sessionId, specialist.sessionId);
  tmux.windows[1]!.sessionId = specialist.sessionId;
  assert.equal((await open()).status, 409);
  tmux.windows[1]!.sessionId = home.sessionId;
  const runtime = executionScope(home.profile, store.getSettings().agents.pi!.command, specialist.cwd);
  store.db.prepare("UPDATE handoffs SET cwd=?, profile_snapshot=json_set(profile_snapshot, '$.runtime', ?) WHERE id=?")
    .run(specialist.cwd, runtime, home.id);
  assert.equal((await open()).status, 409);
  assert.equal((await session(home.id, "focus")).status, 409);
  tmux.windows.length = 0;
  assert.equal((await session(home.id, "resume")).status, 409);
  assert.equal(tmux.opened.length, 2);
  assert.deepEqual(tmux.selected, []);
});

test("dedicated team topics focus or resume across service recreation, without sharing product or role context", async t => {
  const { call, root, store, runner, handoffs, handoffDir, tmux, cli } = await managementApp(t);
  const config = {
    schemaVersion: 1,
    products: [{ key: "a", name: "Alpha", brief: "Alpha only" }, { key: "b", name: "Beta", brief: "Beta only" }],
    profiles: ["ellis", "sam"].map(key => ({ key, name: key, remit: `Remit for ${key}`, launcher: "pi", products: ["a", "b"] })),
    jobs: [],
  };
  const preview = await call("POST", "/api/team", { config });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.applied, false);
  assert.deepEqual((await call("GET", "/api/team")).json.config.profiles, []);
  const save = () => call("POST", "/api/team", { config, revision: preview.json.revision });
  assert.equal((await save()).json.applied, true);
  assert.equal((await save()).status, 409);
  assert.deepEqual(JSON.parse((await cli("team", "export")).stdout), config);
  const open = (profile = "ellis", product = "a") => call("POST", "/api/team/open", { profile, product, topic: "Navigation" });
  assert.equal((await open("missing")).status, 409);
  const { json: first, status } = await open();
  assert.equal(status, 200);
  assert.equal(first.jobId, null);
  assert.equal(first.itemId, null);
  const brief = readFileSync(first.handoffFile, "utf8");
  assert.match(brief, /Alpha only/);
  assert.match(brief, /Remit for ellis/);
  assert.doesNotMatch(brief, /Beta only|Remit for sam/);
  assert.equal((await open()).json.sessionId, first.sessionId);
  assert.equal(tmux.opened.length, 1);
  assert.deepEqual(tmux.selected, [first.tmuxWindowId]);
  const second = (await open("ellis", "b")).json;
  const third = (await open("sam")).json;
  assert.equal(new Set([first.cwd, second.cwd, third.cwd]).size, 3);
  assert.equal(new Set([first.sessionId, second.sessionId, third.sessionId]).size, 3);
  tmux.windows.length = 0;
  const restarted = new HandoffService({ store, stateDir: path.join(root, "state"), worktreeDir: runner.worktreeDir,
    logPath: id => runner.logPath(id), handoffDir, tmux });
  const attempts = await Promise.allSettled([1, 2].map(() => restarted.openTopic("ellis", "a", "Navigation", "owner")));
  assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1);
  assert.deepEqual(tmux.opened.at(-1)?.argv.slice(-2), ["--session", first.sessionId]);
  assert.equal(tmux.opened.length, 4);
  tmux.windows.length = 0;
  const settings = store.getSettings();
  settings.agents.pi!.command = "pi --model changed -p {prompt}";
  store.saveSettings(settings);
  assert.equal((await open()).status, 409);
  await assert.rejects(handoffs.resume(store.getHandoff(first.id)!), /launcher changed/);
  assert.equal(tmux.opened.length, 4);
});

test("Jobs, Activity and Sessions identify work held by Pi until explicitly returned", async t => {
  const { job, store, call } = await managementApp(t);
  const task = job("Backup");
  const item = store.createRun(task.id, "watch", "command", JSON.stringify({ title: "Missing copy", body: "Other details" }), "awaiting_approval", "command");
  const { json: link } = await call("POST", `/api/runs/${item.id}/handoff`, {});
  assert.ok(link.id);
  assert.equal((await call("GET", "/api/jobs")).json[0].lastRun.heldByPi, true);
  assert.equal((await call("GET", "/api/runs")).json[0].heldByPi, true);
  assert.equal((await call("GET", "/api/handoffs")).json[0].title, "Missing copy");
  assert.equal((await call("POST", "/api/handoffs/return", { handoffIds: [link.id] })).status, 200);
  assert.equal((await call("GET", "/api/runs")).json[0].heldByPi, undefined);
  assert.equal(store.getRun(item.id)?.status, "awaiting_approval");
});

test("management previews and global sessions work before the first job", async (t) => {
  const { post, store, tmux, chats } = await managementApp(t);
  store.saveSettings({ ...store.getSettings(), publicUrl: "https://example.test/pi-jobs/" });
  for (const [scope, page] of Object.entries({ inbox: "/", jobs: "/jobs", activity: "/runs", settings: "/settings", sessions: "/sessions" })) {
    const preview = await post("manage-prompt", { scope });
    assert.equal(preview.status, 200);
    assert.equal(preview.json.kind, "manage");
    assert.equal(preview.json.items, undefined);
    assert.ok(preview.json.prompt.includes(`https://example.test/pi-jobs${page}`));
    for (const command of ["jobs export", "jobs bulk --file PATH [--revision VALUE]", "sessions", "settings", "jobs", "items", "runs"]) {
      assert.ok(preview.json.prompt.includes(`pi-jobs ${command}`));
    }
    assert.match(preview.json.prompt, /Main Chat.*Lead with the project/);
    assert.match(preview.json.prompt, /one decision at a time/);
    assert.match(preview.json.prompt, /affected IDs and automatic consequences/);
    assert.match(preview.json.prompt, /Ask me before any writes/);
    assert.match(preview.json.prompt, /This session owns no items/);
    assert.equal(existsSync(preview.json.cwd), false);
  }
  for (const body of [{}, { scope: "jobs", jobIds: [] }, { scope: "activity", runIds: [] }, { scope: "constructor" }, { scope: "jobs", jobIds: [1, 1] }, { scope: "activity", runIds: ["1"] }, { scope: "jobs", agent: "codex" }]) {
    assert.equal((await post("manage", body)).status, 400);
  }
  assert.equal((await post("manage", { scope: "jobs", jobIds: [1] })).status, 404);
  assert.equal((await post("manage-prompt", { scope: "inbox", runIds: [2] })).status, 404);
  assert.equal(tmux.opened.length, 0);
  const result = await post("manage", { scope: "settings", prompt: "Check the defaults" });
  assert.equal(result.status, 200);
  assert.equal(result.json.kind, "job");
  assert.equal(result.json.jobId, null);
  assert.equal(result.json.requestedBy, "owner");
  assert.equal(readFileSync(result.json.handoffFile, "utf8"), "Check the defaults\n");
  assert.match(tmux.opened[0]!.argv.at(-1)!, /Ask me before any writes/);
  assert.equal(store.listJobs().length, 0);
  assert.equal(store.listHandoffs().length, 1);
  // Even an otherwise writable Chat credential cannot start or resume interactive Pi.
  store.deleteToken(store.listTokens()[0]!.id);
  chats.authenticateTurn = () => ({ chatId: 1, turnId: 1, readOnly: false });
  for (const path of ["manage", "manage-prompt", `${result.json.id}/resume`]) {
    assert.equal((await post(path, { scope: "settings" })).status, 403);
  }
});

test("management selections link jobs once without reserving runs or disclosing private fields", async (t) => {
  const { post, store, job, tmux } = await managementApp(t);
  const a = job("First");
  const b = job("Second");
  const run = store.createRun(b.id, "manual", "command", "private-submission", "awaiting_approval", "command");
  const settings = store.getSettings();
  settings.publicUrl = "https://example.test/pi-jobs";
  settings.agents.custom = { command: "env PRIVATE=private-value pi-custom --mode json -p {prompt}" };
  store.saveSettings(settings);
  const body = { scope: "activity", jobIds: [a.id, b.id], runIds: [run.id], note: "Compare", agent: "custom" };
  const preview = await post("manage-prompt", body);
  assert.equal(preview.status, 200);
  for (const text of ["First", "Second", "Compare", `https://example.test/pi-jobs/jobs/${a.id}`, `https://example.test/pi-jobs/runs/${run.id}`]) {
    assert.ok(preview.json.prompt.includes(text));
  }
  assert.doesNotMatch(preview.json.prompt, /private-/);
  const opened = await post("manage", body);
  assert.equal(opened.status, 200);
  const first = store.handoffsForJob(a.id)[0]!;
  const second = store.handoffsForJob(b.id)[0]!;
  assert.equal(first.id, opened.json.id);
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(first.runId, null);
  assert.equal(store.listHandoffs().length, 2);
  assert.deepEqual(store.handoffsForItem(run.id), []);
  store.assertCanStart(run.id);
  assert.throws(() => store.reportHandoff(run.id, first.sessionId!, "not mine"), /no longer owns/);
  assert.equal((await post(`${first.id}/resume`)).status, 409);
  assert.equal((await post(`${second.id}/focus`)).status, 200);
  tmux.windows[0]!.exitCode = 0;
  const open = tmux.openWindow.bind(tmux);
  tmux.openWindow = async (options) => {
    assert.equal((await post(`${first.id}/resume`)).status, 409);
    return open(options);
  };
  const resumed = await post(`${second.id}/resume`, { agent: "pi", cwd: "/", prompt: "ignored" });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.json.sessionId, first.sessionId);
  assert.equal(resumed.json.id, second.id);
  assert.notEqual(resumed.json.tmuxWindowId, first.tmuxWindowId);
  assert.equal(resumed.json.tmuxWindowId, store.getHandoff(first.id)!.tmuxWindowId);
  assert.equal(resumed.json.exitCode, null);
  assert.equal(tmux.opened[1]!.cwd, first.cwd);
  assert.deepEqual(tmux.opened[1]!.argv, ["env", "PRIVATE=private-value", "pi-custom", "--session", first.sessionId]);
  assert.doesNotMatch(JSON.stringify(resumed.json), /private-value/);
  assert.equal(tmux.opened.length, 2);
});

test("resume guards all item links, including returned and superseded siblings", async (t) => {
  const { call, post, store, job, tmux } = await managementApp(t);
  const a = job("First");
  const runIds = [1, 2].map(() => store.createRun(a.id, "watch", "command", null, "awaiting_approval", "command").id);
  const launch = () => call("POST", "/api/items/handoff", { runIds });
  const first = await launch();
  assert.equal(first.status, 200);
  const [one, two] = store.listHandoffs();
  tmux.windows = [];
  const open = tmux.openWindow.bind(tmux);
  tmux.openWindow = async (opts) => {
    assert.equal((await post(`${two!.id}/resume`)).status, 409);
    assert.equal((await post("return", { handoffIds: [one!.id] })).status, 409);
    return open(opts);
  };
  assert.equal((await post(`${one!.id}/resume`)).status, 200);
  tmux.openWindow = open;
  assert.equal(store.listHandoffs().length, 2);
  assert.equal(tmux.opened.length, 2);
  for (const id of runIds) assert.throws(() => store.assertCanStart(id), /with Pi/);
  assert.equal((await launch()).status, 409);
  tmux.windows[0]!.sessionId = null;
  assert.equal((await launch()).status, 409);
  tmux.windows = [];
  const next = await call("POST", `/api/runs/${one!.runId}/handoff`, {});
  assert.equal(next.status, 200);
  assert.equal((await post(`${two!.id}/resume`)).status, 409);
  tmux.windows = [];
  const fresh = await launch();
  assert.equal(fresh.status, 200);
  tmux.windows = [];
  assert.equal((await post("return", { handoffIds: [fresh.json.id] })).status, 200);
  for (const row of store.handoffsForSession(fresh.json.sessionId)) assert.equal((await post(`${row.id}/resume`)).status, 409);
  assert.equal(tmux.opened.length, 4);
});

test("removing a sibling job never reactivates a shared briefing; replaced holds are retired", async (t) => {
  const { call, post, store, job, tmux } = await managementApp(t);
  const [a, b] = ["One", "Two"].map((name) => {
    const created = job(name);
    const run = store.createRun(created.id, "manual", "command", null, "queued", "command");
    return store.updateRun(run.id, { status: "failed" });
  }) as [Run, Run];
  assert.equal((await call("POST", "/api/items/handoff", { runIds: [a.id, b.id] })).status, 200);
  const one = store.handoffsForItem(a.id)[0]!;
  const two = store.handoffsForItem(b.id)[0]!;
  tmux.windows = [];
  assert.equal((await post("return", { handoffIds: [two.id] })).status, 200);
  assert.equal((await call("DELETE", `/api/jobs/${b.jobId}`, {})).status, 200);
  assert.equal(store.handoffsForSession(one.sessionId!).length, 1);
  assert.equal((await post(`${one.id}/resume`)).status, 409);
  assert.equal(store.getHandoff(one.id)?.resumeBlocked, true);
  assert.equal(store.getHandoff(one.id)?.returnedAt, null, "surviving work is still held");
  assert.equal((await call("POST", "/api/items/closed", { runIds: [a.id], value: true })).json.changed.length, 0);
  assert.equal((await call("POST", `/api/runs/${a.id}/closed`, { value: true })).status, 409);
  assert.equal((await call("DELETE", `/api/jobs/${a.jobId}`, {})).status, 409);
  assert.equal((await call("POST", `/api/runs/${a.id}/handoff`, {})).status, 200);
  const links = store.handoffsForItem(a.id);
  assert.ok(links[1]?.returnedAt);
  assert.equal(links[0]?.returnedAt, null);
  assert.equal(store.getRun(a.id)?.closedAt, null);
});

test("resume rejects missing or unsafe sessions and keeps failed launch errors private", async (t) => {
  const { post, tmux, store } = await managementApp(t);
  assert.equal((await post("99/resume")).status, 404);
  const { json: saved } = await post("manage", { scope: "inbox" });
  const resume = () => post(`${saved.id}/resume`);
  tmux.windows[0]!.sessionId = null; // window started, but the wrapper may not have tagged it yet
  assert.equal((await resume()).status, 409);
  tmux.windows = [{ ...tmux.windows[0]!, id: "@200", sessionId: saved.sessionId }];
  assert.equal((await resume()).status, 409);
  tmux.windows = [];
  for (const sessionId of [null, "--unsafe"]) {
    store.db.prepare("UPDATE handoffs SET session_id = ?").run(sessionId);
    assert.equal((await resume()).status, 409);
  }
  store.db.prepare("UPDATE handoffs SET session_id = ?").run(saved.sessionId);
  const settings = store.getSettings();
  for (const command of ["claude -p {prompt}", "pi --continue -p {prompt}"]) {
    settings.agents.pi!.command = command;
    store.saveSettings(settings);
    assert.equal((await resume()).status, 409);
  }
  settings.agents.pi!.command = "pi -p {prompt}";
  store.saveSettings(settings);
  tmux.openWindow = async () => { throw new Error("private-value"); };
  const failed = await resume();
  assert.equal(failed.status, 500);
  assert.doesNotMatch(failed.json.error, /private-value/);
  assert.equal(store.getHandoff(saved.id)?.tmuxWindowId, saved.tmuxWindowId);
  rmSync(saved.cwd, { recursive: true });
  assert.equal((await resume()).status, 409);
  assert.equal(tmux.opened.length, 1);
});

test("interactivePiArgv strips headless print flags and keeps env, launchers, and aliases", () => {
  assert.deepEqual(interactivePiArgv("pi -p {prompt}", { name: "Item #1", handoffFile: "/tmp/h.md", message: "Go" }), [
    "pi",
    "--name",
    "Item #1",
    "@/tmp/h.md",
    "Go",
  ]);
  assert.deepEqual(
    interactivePiArgv("env CLAUDE_CONFIG_DIR=/tmp/cc pi agy neon --mode json -p {prompt}", {
      name: "Item #2",
      handoffFile: "/tmp/h2.md",
    }),
    ["env", "CLAUDE_CONFIG_DIR=/tmp/cc", "pi", "agy", "neon", "--name", "Item #2", "@/tmp/h2.md"],
  );
  assert.deepEqual(interactivePiArgv("pi-claude -p {prompt}", { name: "Job #3", handoffFile: "/tmp/h3.md" }), [
    "pi-claude",
    "--name",
    "Job #3",
    "@/tmp/h3.md",
  ]);
  assert.throws(() => interactivePiArgv("codex exec {prompt}", { handoffFile: "/tmp/h.md" }), /not a Pi launcher/);
});

test("item handoff generates prompt, reuses branch worktree, marks item handed off, and focuses tmux window", async (t) => {
  const app = await startHandoffApp(t);
  const currentSettings = app.store.getSettings();
  app.store.saveSettings({
    ...currentSettings,
    handoffTmuxSession: "0",
    handoffTerminalUrl: "https://example.test/terminal/",
  });

  // Create a job that uses our fake agent to commit changes onto a branch (worktree is cleaned up after success).
  const created = await app.call("POST", "/api/jobs", {
    name: "Support Triage",
    repoPath: app.repo,
    baseRef: "main",
    prompt: "Triage and fix {{payload}}",
    agent: "pi",
  });
  assert.equal(created.status, 201);
  // Configure a fake pi agent for running the job, then restore pi command for handoff.
  app.useFakeAgent("implemented");
  const started = await app.call("POST", `/api/jobs/${created.json.id}/run`, {
    payload: JSON.stringify({ reference: "SUP-42", title: "Crash on save" }),
  });
  assert.equal(started.status, 200);
  const finished = await waitForFinish(app.runner, started.json.id);
  assert.equal(finished.status, "succeeded");
  assert.ok(finished.branch, "run created a branch");
  assert.equal(finished.worktree, null, "succeeded run cleaned up its worktree");

  // Restore standard pi command so handoff launches interactive pi.
  app.store.saveSettings({
    ...app.store.getSettings(),
    agents: {
      ...app.store.getSettings().agents,
      pi: { command: "pi -p {prompt}" },
    },
  });

  // Preview should offer a generated prompt and plan a branch worktree on the item's branch.
  const preview = await app.call("GET", `/api/runs/${finished.id}/handoff-prompt`);
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.cwdKind, "branch_worktree");
  assert.equal(preview.json.branch, finished.branch);
  assert.equal(preview.json.tmuxSession, "0");
  assert.equal(preview.json.terminalUrl, "https://example.test/terminal/");
  assert.match(preview.json.prompt, /Crash on save/);
  assert.match(preview.json.prompt, /SUP-42/);
  assert.match(preview.json.prompt, /Implemented the feature/);
  assert.match(preview.json.prompt, /No confirmed approval of the original run/, "a manual start records the requester, not approval");
  assert.match(preview.json.prompt, /Review is not release approval/);
  assertReleaseAgreement(preview.json.prompt);
  assert.ok(preview.json.prompt.includes(finished.headCommit));
  assert.match(preview.json.prompt, new RegExp(finished.branch!.replaceAll("/", "\\/")));

  // Hand off to a new tmux window in session 0.
  const handoff = await app.call("POST", `/api/runs/${finished.id}/handoff`, {
    note: "Please double-check edge cases in feature.txt",
  });
  assert.equal(handoff.status, 200, JSON.stringify(handoff.json));
  assert.equal(handoff.json.alive, true);
  assert.equal(handoff.json.tmuxSession, "0");
  assert.equal(handoff.json.branch, finished.branch);
  assert.equal(handoff.json.terminalUrl, "https://example.test/terminal/");
  assert.equal(handoff.json.requestedBy, "owner");
  assert.ok(existsSync(handoff.json.cwd), "worktree was created on disk");
  assert.equal(git(handoff.json.cwd, "rev-parse", "--abbrev-ref", "HEAD"), finished.branch);
  assert.equal(readFileSync(path.join(handoff.json.cwd, "feature.txt"), "utf8"), "done\n");
  assert.ok(existsSync(handoff.json.handoffFile), "handoff markdown file was written");
  const savedPrompt = readFileSync(handoff.json.handoffFile, "utf8");
  assert.match(savedPrompt, /Please double-check edge cases/);
  assert.equal(app.tmux.opened.length, 1);
  assert.equal(app.tmux.opened[0]!.session, "0");
  assert.equal(app.tmux.opened[0]!.cwd, handoff.json.cwd);
  assert.ok(app.tmux.opened[0]!.argv.includes(`@${handoff.json.handoffFile}`));

  // Item endpoint and items list both mark the item as handed to Pi session.
  const item = await app.call("GET", `/api/runs/${finished.id}/item`);
  assert.equal(item.status, 200);
  const { sessionId } = handoff.json;
  assert.match(sessionId, /^[0-9a-f-]{36}$/);
  const argv = app.tmux.opened[0]!.argv;
  assert.equal(argv[argv.indexOf("--session-id") + 1], sessionId);
  const launch = argv.at(-1)!;
  assert.match(launch, /recommend a solution and checks and wait for my direct approval/);
  assert.match(launch, /Resume only with verified, still-valid approval/);
  assertReleaseAgreement(launch);
  assert.ok(launch.includes(sessionId));
  assert.match(launch, /carry out approved work, verify and report back/);
  assert.ok(launch.includes(`pi-jobs item resolve <itemId> ${sessionId}`));
  assert.equal(item.json.latestHandoff.sessionId, sessionId);
  assert.equal(item.json.handoffs[0].resumeCommand, `cd ${handoff.json.cwd} && pi --session ${sessionId}`);
  assert.equal(item.json.handoffs.length, 1);
  assert.equal(item.json.latestHandoff.id, handoff.json.id);
  assert.equal(item.json.latestHandoff.alive, true);

  const items = await app.call("GET", "/api/items");
  assert.equal(items.status, 200);
  assert.equal(items.json[0].latestHandoff.id, handoff.json.id);
  assert.equal(items.json[0].latestHandoff.tmuxWindowId, handoff.json.tmuxWindowId);

  // Focusing selects the tmux window.
  const focused = await app.call("POST", `/api/handoffs/${handoff.json.id}/focus`, {});
  assert.equal(focused.status, 200);
  assert.deepEqual(app.tmux.selected, [handoff.json.tmuxWindowId]);

  // A return to the login shell isn't a live Pi. A recycled @id isn't our window at all.
  const window = app.tmux.windows[0]!;
  window.exitCode = 7;
  const exited = await app.call("GET", "/api/handoffs");
  assert.equal(exited.json[0].exitCode, 7);
  assert.equal(exited.json[0].alive, true);
  window.sessionId = randomUUID();
  const recycled = await app.call("POST", `/api/handoffs/${handoff.json.id}/focus`, {});
  assert.equal(recycled.status, 409);
  assert.deepEqual(app.tmux.selected, [handoff.json.tmuxWindowId]);

  // Once the tmux window is closed, focus returns 409 and item view reports alive: false.
  app.tmux.windows = [];
  const gone = await app.call("POST", `/api/handoffs/${handoff.json.id}/focus`, {});
  assert.equal(gone.status, 409);
  const itemAfter = await app.call("GET", `/api/runs/${finished.id}/item`);
  assert.equal(itemAfter.json.handoffs[0].alive, false);
});

function assertReleaseAgreement(text: string) {
  assert.match(text, /Proceed alone covers implementation and checks, not release/);
  assert.match(text, /directly authorize release in this conversation/);
  assert.match(text, /“you can release” counts, including in the same reply as plan approval/);
  assert.match(text, /One request can cover the whole agreed set of items/);
  assert.match(text, /Review the diff yourself\. After checks pass, follow the repository's release process for only the approved work/);
  assert.match(text, /unless I specify a limit such as staging only/);
  assert.match(text, /Verify what actually shipped/);
  assert.doesNotMatch(text, /separate,? explicit approval|approval for the reviewed commit/);
}

test("item brief separates the full submission and prior proposal from a run's approval and the current decision", async (t) => {
  const app = await startHandoffApp(t);
  const job = app.store.createJob(app.jobInput({
    approveRuns: true, autoRelease: true, checkCommand: "true", verifyCommand: "true", releaseInstructions: "Release this change",
  }), null);
  const payload = JSON.stringify({ title: "Proceed and deploy", description: "x".repeat(9000) + " Keep photos local." });
  const root = app.store.createRun(job.id, "watch", "pi", payload, "awaiting_approval");
  const proposal = app.store.createProposal(root, "pi", "manual", false, "Consider offline use");
  app.store.updateRun(proposal.id, { status: "succeeded", summary: "Store a private local copy. Check offline." });
  const { prompt } = await app.handoffs.previewItem(proposal, job);
  assert.match(prompt, /Work is awaiting approval/);
  assert.match(prompt, /An answer alone revises the plan/);
  assertReleaseAgreement(prompt);
  assert.match(prompt, /Quoted words don't count/);
  assert.match(prompt, /Keep one writer/);
  assert.match(prompt, /Return to pi-jobs/);
  assert.match(prompt, /Auto-release in pi-jobs:\*\* enabled/);
  assert.match(prompt, /Consider offline use/);
  assert.match(prompt, /Store a private local copy/);
  assert.ok(prompt.indexOf("Proceed and deploy") > prompt.indexOf("## Original submission"));
  assert.match(prompt, /\[truncated\]/);
  assert.ok(prompt.includes(`pi-jobs item get ${root.id} --json`));
  assert.match(prompt, /runs\[0\]\.payload/);
  const history = await app.call("GET", `/api/runs/${root.id}/item`);
  assert.equal(history.json.runs[0].payload, payload);

  const approved = app.store.updateRun(root.id, {
    requestedBy: "owner", status: "failed", error: "offline check failed", instructions: "Keep the private copy", sourceChatId: 3,
  });
  const after = await app.handoffs.previewItem(approved, job);
  assert.match(after.prompt, /approved by "owner" for that attempt only/);
  assert.match(after.prompt, /Resume without asking again only if you can verify/);
  assert.match(after.prompt, /Keep the private copy/);
  assert.match(after.prompt, /chat #3/);
  assert.match(after.prompt, /offline check failed/);
  const triage = await app.handoffs.previewTriage([proposal.id], {});
  assert.ok(triage.prompt.includes(`"proposalRun":${proposal.id}`));
  assert.match(triage.prompt, /Keep the private copy/);
  assert.match(triage.prompt, /for that attempt only/);
});

test("item handoff reuses an existing kept worktree directly", async (t) => {
  const app = await startHandoffApp(t);
  const created = await app.call("POST", "/api/jobs", {
    name: "Failing job",
    repoPath: app.repo,
    baseRef: "main",
    prompt: "Do work",
    retries: 0,
  });
  const keptDir = path.join(app.root, "kept-wt");
  mkdirSync(keptDir, { recursive: true });
  const run = app.store.createRun(created.json.id, "manual", "pi", null);
  app.store.updateRun(run.id, { status: "failed", branch: "pi-jobs/failing/run-1", worktree: keptDir, error: "Boom" });

  const preview = await app.call("GET", `/api/runs/${run.id}/handoff-prompt`);
  assert.equal(preview.status, 200);
  assert.equal(preview.json.cwdKind, "kept_worktree");
  assert.equal(preview.json.cwd, keptDir);
  assert.match(preview.json.prompt, /Boom/);
  assert.match(preview.json.prompt, /No confirmed approval/);
  assert.match(preview.json.prompt, /If no approved plan remains, propose a fix/);

  const handoff = await app.call("POST", `/api/runs/${run.id}/handoff`, {});
  assert.equal(handoff.status, 200);
  assert.equal(handoff.json.cwd, keptDir);
  assert.equal(app.tmux.opened[0]!.cwd, keptDir);
});

test("job handoff generates prompt, opens in repo directory, validates non-Pi agent, and lists on job", async (t) => {
  const app = await startHandoffApp(t);
  const created = await app.call("POST", "/api/jobs", {
    name: "Nightly Audit",
    repoPath: app.repo,
    baseRef: "main",
    prompt: "Audit dependencies and report issues",
    agent: "codex",
  });
  assert.equal(created.status, 201);

  const preview = await app.call("GET", `/api/jobs/${created.json.id}/handoff-prompt`);
  assert.equal(preview.status, 200);
  assert.equal(preview.json.kind, "job");
  assert.equal(preview.json.items, undefined);
  assert.equal(preview.json.cwd, app.repo);
  assert.equal(preview.json.defaultAgent, "pi", "non-Pi job falls back to Pi for bespoke Pi handoff");
  assert.match(preview.json.prompt, /Nightly Audit/);
  assert.match(preview.json.prompt, /Audit dependencies/);

  // Explicit non-Pi agent is rejected cleanly.
  const bad = await app.call("POST", `/api/jobs/${created.json.id}/handoff`, { agent: "codex" });
  assert.equal(bad.status, 400);
  assert.ok(bad.json.fields.agent);

  const launched = await app.call("POST", `/api/jobs/${created.json.id}/handoff`, {
    prompt: "Custom job handoff prompt",
  });
  assert.equal(launched.status, 200);
  assert.equal(launched.json.kind, "job");
  assert.equal(launched.json.cwd, app.repo);
  assert.equal(readFileSync(launched.json.handoffFile, "utf8"), "Custom job handoff prompt\n");

  const job = await app.call("GET", `/api/jobs/${created.json.id}`);
  assert.equal(job.status, 200);
  assert.equal(job.json.handoffs.length, 1);
  assert.equal(job.json.handoffs[0].id, launched.json.id);
  assert.equal(job.json.handoffs[0].sessionId, launched.json.sessionId);
  const next = await app.call("POST", `/api/jobs/${created.json.id}/handoff`, { prompt: "Different prompt" });
  assert.equal(next.status, 200);
  assert.notEqual(next.json.sessionId, launched.json.sessionId);
  assert.notEqual(next.json.handoffFile, launched.json.handoffFile);
  assert.equal(readFileSync(launched.json.handoffFile, "utf8"), "Custom job handoff prompt\n");
});

test("handoff previews identify batches and release attempts by item, even after a question", async (t) => {
  const { store, jobInput, call, tmux } = await startHandoffApp(t);
  const job = store.createJob(jobInput({ name: "Sync checks", releaseInstructions: "Ship" }), null);
  const pending = (payload: string | null) => store.createRun(job.id, "watch", "pi", payload, "awaiting_approval");
  const ordinary = pending(null);
  const root = pending(JSON.stringify({ title: "Save fails", details: "Full submission" }));
  store.updateRun(root.id, { status: "succeeded" });
  const release = store.createRelease(root, "pi", "Ship");
  store.updateRun(release.id, { status: "failed" });
  const question = store.createFollowUp(release, "pi", "What shipped?", "ask");
  store.updateRun(question.id, { status: "succeeded" });
  const first = pending("Missing panel");
  const batch = pending(first.payload);
  store.linkBatch(batch.id, [first, pending("Panel absent")]);
  store.updateRun(batch.id, { status: "failed" });

  const single = async (id: number) => (await call("GET", `/api/runs/${id}/handoff-prompt`)).json.items;
  const selection = await call("POST", "/api/items/handoff-prompt", { runIds: [ordinary.id, question.id, batch.id] });
  assert.equal(selection.status, 200);
  const expected = [
    { itemId: ordinary.id, title: job.name, reviewReason: null },
    { itemId: root.id, title: "Save fails", reviewReason: "release" },
    { itemId: batch.id, title: "Missing panel", reviewReason: "batch" },
  ];
  assert.deepEqual(selection.json.items, expected);
  assert.deepEqual(await single(root.id), [expected[1]]);
  assert.deepEqual(await single(batch.id), [expected[2]]);
  assert.match(selection.json.prompt, /return the item to pi-jobs for final review/);
  assert.equal(tmux.opened.length, 0);

  store.settleBatch(store.batchFor(batch.id)!, batch, "split");
  assert.deepEqual(await single(first.id), [{ itemId: first.id, title: "Missing panel", reviewReason: null }]);
  const repair = store.createFollowUp(release, "pi", "Repair");
  store.updateRun(repair.id, { status: "failed" });
  assert.deepEqual(await single(repair.id), [{ itemId: root.id, title: "Save fails", reviewReason: null }]);
});

test("edited item handoffs require the reviewed run, batch and return state when a revision is supplied", async (t) => {
  const { store, jobInput, call, tmux } = await startHandoffApp(t);
  const job = store.createJob(jobInput(), null);
  const pending = () => store.createRun(job.id, "watch", "pi", null, "awaiting_approval");
  const item = pending(), other = pending(), batch = pending();
  const path = `/api/runs/${item.id}/handoff`;
  const preview = async () => (await call("GET", `${path}-prompt`)).json.revision;
  const launch = (expectedRevision: unknown) => call("POST", path, { prompt: "Edited", expectedRevision });
  const revision = await preview();
  assert.equal(typeof revision, "string");
  assert.equal((await launch(null)).status, 400);
  const settings = store.getSettings();
  const changed = structuredClone(settings);
  changed.agents.pi!.command = "env MODE=changed pi -p {prompt}";
  store.saveSettings(changed);
  assert.notEqual(await preview(), revision);
  assert.equal((await launch(revision)).status, 409);
  store.saveSettings(settings);
  assert.equal(await preview(), revision);
  assert.equal((await call("POST", "/api/runs/999/handoff", {})).status, 404);
  assert.equal((await call("POST", "/api/runs/999/handoff", { expectedRevision: revision })).status, 409);
  assert.equal((await call("POST", `/api/runs/${other.id}/handoff`, { expectedRevision: revision })).status, 409);
  store.linkBatch(batch.id, [item, other]);
  const stale = await launch(revision);
  assert.equal(stale.status, 409);
  assert.match(stale.json.error, /Close and preview again/);
  assert.ok(stale.json.fields.expectedRevision);
  assert.equal(tmux.opened.length, 0);
  store.settleBatch(store.batchFor(batch.id)!, batch, "split");
  const opened = await launch(await preview());
  assert.equal(opened.status, 200);
  assert.equal(readFileSync(opened.json.handoffFile, "utf8").trim(), "Edited");
  const held = await preview();
  store.returnHandoffs([opened.json.id]);
  assert.equal((await launch(held)).status, 409);
  assert.equal(tmux.opened.length, 1);
  store.assertCanStart(item.id);
});

test("item and mixed launches recheck work and job revisions after async lookups", async (t) => {
  const { store, jobInput, call, tmux, root, handoffDir } = await startHandoffApp(t);
  const first = store.createJob(jobInput(), null);
  const second = store.createJob(jobInput({ repoPath: root }), null);
  const runIds = [first, second].map(job => store.createRun(job.id, "watch", "pi", null, "awaiting_approval").id);
  const path = `/api/runs/${runIds[0]}/handoff`;
  const single = await call("GET", `${path}-prompt`);
  const mixed = await call("POST", "/api/items/handoff-prompt", { runIds });
  assert.equal(typeof mixed.json.revision, "string");
  const payload = { runIds, prompt: "Edited", expectedRevision: mixed.json.revision };
  const launch = () => call("POST", "/api/items/handoff", payload);
  tmux.isAvailable = async () => {
    store.updateRun(runIds[1]!, { headCommit: "changed" });
    return true;
  };
  assert.equal((await launch()).status, 409);
  assert.equal((await launch()).status, 409, "same run IDs and waiting state, different work");
  const open = tmux.openWindow.bind(tmux);
  tmux.openWindow = async options => {
    store.updateJob(first.id, { ...first, prompt: "New scope" }, null);
    options.beforeLaunch?.(); // Simulate tmux's final session lookup.
    return open(options);
  };
  const stale = await call("POST", path, { prompt: "Edited", expectedRevision: single.json.revision });
  assert.equal(stale.status, 409);
  assert.match(stale.json.error, /Close and preview again/);
  assert.equal(tmux.opened.length, 0);
  assert.deepEqual(store.listHandoffs(), []);
  assert.deepEqual(readdirSync(handoffDir).filter(name => name.endsWith(".md")), []);
  for (const id of runIds) store.assertCanStart(id);
});

test("Inbox triage links one session to every item; returns are explicit, per-item and stale safe", async (t) => {
  const app = await startHandoffApp(t);
  const makeItem = async (name: string, repoPath: string) => {
    const job = await app.call("POST", "/api/jobs", { name, repoPath, baseRef: "main", prompt: "Test" });
    assert.equal(job.status, 201, JSON.stringify(job.json));
    const run = app.store.createRun(job.json.id, "watch", "pi", JSON.stringify({ title: name }));
    return app.store.updateRun(run.id, { status: "awaiting_approval" })!;
  };
  const a = await makeItem("Missing panel", app.repo);
  const b = await makeItem("Panel absent", app.repo);
  const runIds = [a.id, b.id];
  const payload = { runIds, note: "Check for duplicates" };
  const preview = await app.call("POST", "/api/items/handoff-prompt", payload);
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.cwd, app.repo);
  assert.match(preview.json.prompt, /investigate read-only/);
  assert.match(preview.json.prompt, /which items Proceed would cover/);
  assertReleaseAgreement(preview.json.prompt);
  assert.match(preview.json.prompt, /Don't expand approval for a subset to other items/);
  assert.match(preview.json.prompt, /Selection alone doesn't authorize combining items or a batch release/);
  assert.match(preview.json.prompt, /runs\[0\]\.payload/);
  assert.match(preview.json.prompt, /handback for each item/);
  assert.match(preview.json.prompt, /Check for duplicates/);
  assert.match(preview.json.prompt, /Missing panel/);
  assert.match(preview.json.prompt, /Panel absent/);
  assert.equal(app.tmux.opened.length, 0);
  assert.equal((await app.call("POST", "/api/items/handoff", { runIds: [a.id, a.id] })).status, 400);
  app.store.updateRun(b.id, { status: "canceled" });
  assert.equal((await app.call("POST", "/api/items/handoff", payload)).status, 409);
  app.store.updateRun(b.id, { status: "awaiting_approval" });
  assert.equal(app.tmux.opened.length, 0);
  const handoff = await app.call("POST", "/api/items/handoff", payload);
  assert.equal(handoff.status, 200, JSON.stringify(handoff.json));
  assert.equal(app.tmux.opened.length, 1);
  const [first, second] = runIds.map((id) => app.store.handoffsForItem(id)[0]!);
  assert.equal(first!.sessionId, second!.sessionId);
  assert.equal(first!.handoffFile, second!.handoffFile);
  assert.equal(second!.requestedBy, "owner");
  const launch = app.tmux.opened[0]!.argv.at(-1)!;
  assert.ok(launch.includes(`#${a.id}, #${b.id}`));
  assert.match(launch, /Name which items Proceed covers/);
  assertReleaseAgreement(launch);
  assert.match(launch, /wait for my direct approval/);
  assert.match(launch, /verify and report back per item/);
  assert.ok(launch.includes(`pi-jobs item report <itemId> ${first!.sessionId}`));
  const report = () => app.call("POST", `/api/items/${a.id}/report`, { sessionId: first!.sessionId, message: "Reported released" });
  assert.equal((await report()).status, 200);
  const reported = (await app.call("GET", `/api/runs/${a.id}/item`)).json;
  assert.equal(reported.reports[0].message, "Reported released");
  assert.equal(reported.state, "approval");
  assert.deepEqual((await app.call("GET", `/api/runs/${b.id}/item`)).json.reports, []);
  // A second writer must not supersede an active owner, even through a different entry point.
  assert.equal((await app.call("POST", `/api/runs/${b.id}/handoff`, {})).status, 409);
  assert.equal((await app.call("POST", "/api/items/handoff", payload)).status, 409);
  assert.equal(app.tmux.opened.length, 1);
  app.tmux.windows = [];
  for (const id of runIds) {
    for (const action of ["approve", "propose", "cancel"]) {
      const blocked = await app.call("POST", `/api/runs/${id}/${action}`, {});
      assert.equal(blocked.status, 409);
      assert.match(blocked.json.error, /Return it to pi-jobs/);
    }
    assert.equal(app.store.getRun(id)?.status, "awaiting_approval");
  }
  const batch = await app.call("POST", "/api/items/batch", { runIds });
  assert.equal(batch.status, 409);
  assert.match(batch.json.error, /Return it to pi-jobs/);
  const next = await app.call("POST", `/api/runs/${a.id}/handoff`, {});
  assert.equal(next.status, 200);
  const giveBack = (handoffIds: number[]) => app.call("POST", "/api/handoffs/return", { handoffIds });
  assert.equal((await giveBack([second!.id, first!.id])).status, 409);
  assert.equal(app.store.getHandoff(second!.id)?.returnedAt, null);
  assert.equal((await giveBack([next.json.id])).status, 200);
  assert.ok(app.store.getHandoff(first!.id)?.returnedAt);
  assert.equal((await report()).status, 409);
  assert.equal(app.store.getHandoff(second!.id)?.returnedAt, null);
  assert.equal(app.store.getRun(a.id)?.status, "awaiting_approval");
  assert.equal((await app.call("GET", `/api/runs/${a.id}/item`)).json.handoffs.length, 2);
  app.store.assertCanStart(a.itemId);
  assert.throws(() => app.store.assertCanStart(b.itemId), /with Pi/);
  assert.throws(() => app.runner.followUp(b, "Implement"), /with Pi/);
  assert.throws(() => app.store.createRelease(b, "pi", "Release"), /with Pi/);

  const other = await makeItem("Another repo", makeRepo(path.join(app.root, "other")));
  const mixedIds = [a.id, other.id];
  const reviewed = await app.call("POST", "/api/items/handoff-prompt", { runIds: mixedIds });
  const mixed = await app.call("POST", "/api/items/handoff", {
    runIds: mixedIds, prompt: "Edited mixed briefing", expectedRevision: reviewed.json.revision,
  });
  assert.equal(mixed.status, 200);
  assert.notEqual(mixed.json.cwd, app.repo);
  assert.equal(mixed.json.cwd, path.join(app.handoffDir, "triage"));
  assert.equal(readFileSync(mixed.json.handoffFile, "utf8"), "Edited mixed briefing");
  const customLaunch = app.tmux.opened.at(-1)!.argv.at(-1)!;
  assert.match(customLaunch, /wait for my direct approval/);
  assert.match(customLaunch, /no other writer is active/);
  assertReleaseAgreement(customLaunch);
  assert.match(customLaunch, /Do not close on a plan, commit alone, partial delivery or failed checks/);
  assert.ok(customLaunch.includes(`pi-jobs item resolve <itemId> ${mixed.json.sessionId}`));
  assert.equal(app.store.handoffsForItem(other.id)[0]?.sessionId, mixed.json.sessionId);
  assert.equal((await giveBack([mixed.json.id, app.store.handoffsForItem(other.id)[0]!.id])).status, 200);
  app.store.assertCanStart(other.id);
});

test("Pi resolution closes only the fixed item, records evidence and retires its pending approval", async (t) => {
  const app = await startHandoffApp(t);
  const job = app.store.createJob(app.jobInput({ approveRuns: true }), null);
  const pending = app.store.createRun(job.id, "watch", "pi", "First", "awaiting_approval");
  const other = app.store.createRun(job.id, "watch", "pi", "Second", "awaiting_approval");
  const proposal = app.store.createProposal(pending, "pi");
  app.store.updateRun(proposal.id, { status: "succeeded", summary: "Plan" });
  const handoff = await app.call("POST", "/api/items/handoff", { runIds: [proposal.id, other.id] });
  assert.equal(handoff.status, 200);
  const { sessionId } = handoff.json;
  const evidence = "Fixed sync, abc123 shipped to production, smoke check passed";
  const resolve = (id = sessionId, message = evidence) =>
    app.call("POST", `/api/items/${pending.id}/resolve`, { sessionId: id, message });
  assert.equal((await resolve("stale")).status, 409);
  assert.equal((await resolve(sessionId, " ")).status, 400);
  assert.deepEqual(app.store.handoffReports(pending.id), []);
  assert.equal((await resolve()).status, 200);
  assert.equal((await resolve()).status, 409);
  const item = (await app.call("GET", `/api/runs/${proposal.id}/item`)).json;
  assert.equal(item.state, "closed");
  assert.equal(item.reports.length, 1);
  assert.equal(item.reports[0].message, "Closed by Pi: " + evidence);
  assert.ok(item.latestHandoff.returnedAt);
  assert.equal(item.runs[0].status, "canceled");
  assert.ok(item.runs[0].finishedAt);
  assert.ok(item.runs[0].closedAt);
  assert.equal(item.runs[1].status, "succeeded");
  assert.equal(app.store.getRun(other.id)?.status, "awaiting_approval");
  assert.equal(app.store.handoffsForItem(other.id)[0]?.returnedAt, null);
  assert.deepEqual(app.store.handoffReports(other.id), []);
  assert.equal(app.store.getJob(job.id)?.enabled, true);
});

test("single-item resolution preserves run history and rolls back if the item needs release review", async (t) => {
  const app = await startHandoffApp(t);
  const job = app.store.createJob(app.jobInput({ releaseInstructions: "Ship" }), null);
  const run = app.store.createRun(job.id, "watch", "pi", "Fix a crash");
  app.store.updateRun(run.id, { status: "failed" });
  const handoff = await app.call("POST", `/api/runs/${run.id}/handoff`, {});
  assert.equal(handoff.status, 200);
  const result = await app.cli("item", "resolve", String(run.id), handoff.json.sessionId, "Fixed the crash in abc123; production verified");
  assert.deepEqual(JSON.parse(result.stdout), { reported: true, closed: true });
  const closed = app.store.getRun(run.id)!;
  assert.ok(closed.closedAt);
  assert.equal(closed.status, "failed");
  await assert.rejects(app.runner.release(closed), /Reopen/);

  const another = app.store.createRun(job.id, "watch", "pi", "Release failed");
  app.store.updateRun(another.id, { status: "succeeded" });
  const release = app.store.createRelease(another, "pi", "Ship");
  app.store.updateRun(release.id, { status: "failed" });
  const held = await app.call("POST", `/api/runs/${release.id}/handoff`, {});
  assert.equal(held.status, 200);
  const refused = await app.call("POST", `/api/items/${another.id}/resolve`, {
    sessionId: held.json.sessionId, message: "Don't bypass release verification",
  });
  assert.equal(refused.status, 409);
  assert.deepEqual(app.store.handoffReports(another.id), []);
  assert.equal(app.store.handoffsForItem(another.id)[0]?.returnedAt, null);
  assert.equal(app.store.getRun(release.id)?.closedAt, null);
});

test("failed launches do not leave an approval blocked", async (t) => {
  const app = await startHandoffApp(t);
  const job = await app.call("POST", "/api/jobs", { name: "Test", repoPath: app.repo, baseRef: "main", prompt: "Test" });
  const run = app.store.createRun(job.json.id, "watch", "pi", null);
  app.store.updateRun(run.id, { status: "awaiting_approval" });
  app.tmux.openWindow = async () => {
    assert.throws(() => app.runner.approve(run.id), /with Pi/);
    throw new Error("tmux offline");
  };
  assert.equal((await app.call("POST", `/api/runs/${run.id}/handoff`, {})).status, 500);
  assert.equal(app.store.handoffsForItem(run.id).length, 0);
  app.store.assertCanStart(run.id);
});

test("settings validate and preserve handoffTmuxSession and handoffTerminalUrl", async (t) => {
  const app = await startHandoffApp(t);
  const initial = await app.call("GET", "/api/settings");
  assert.equal(initial.status, 200);
  assert.equal(initial.json.handoffTmuxSession, "0");
  assert.equal(initial.json.handoffTerminalUrl, null);

  const saved = await app.call("PUT", "/api/settings", {
    defaultAgent: initial.json.defaultAgent,
    agents: initial.json.agents,
    maxConcurrent: initial.json.maxConcurrent,
    notifyCommand: initial.json.notifyCommand,
    publicUrl: initial.json.publicUrl,
    handoffTmuxSession: "work",
    handoffTerminalUrl: "/terminal/",
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.handoffTmuxSession, "work");
  assert.equal(saved.json.handoffTerminalUrl, "/terminal/");

  // Older clients omitting handoff fields keep the saved values.
  const kept = await app.call("PUT", "/api/settings", {
    defaultAgent: initial.json.defaultAgent,
    agents: initial.json.agents,
    maxConcurrent: initial.json.maxConcurrent,
  });
  assert.equal(kept.status, 200);
  assert.equal(kept.json.handoffTmuxSession, "work");
  assert.equal(kept.json.handoffTerminalUrl, "/terminal/");

  const invalid = await app.call("PUT", "/api/settings", {
    defaultAgent: initial.json.defaultAgent,
    agents: initial.json.agents,
    maxConcurrent: initial.json.maxConcurrent,
    handoffTmuxSession: "bad session name!",
    handoffTerminalUrl: "javascript:alert(1)",
  });
  assert.equal(invalid.status, 400);
  assert.ok(invalid.json.fields.handoffTmuxSession);
  assert.ok(invalid.json.fields.handoffTerminalUrl);
});

test("createTmuxExecutor appends windows to numeric session 0 without colliding on window index 0", async (t) => {
  const socket = `pi-jobs-test-${randomUUID().slice(0, 8)}`;
  const baseArgs = ["-L", socket, "-f", "/dev/null"];
  // launchd doesn't provide a UTF-8 locale. Without -u the tabs turn into underscores.
  const env: NodeJS.ProcessEnv = { ...process.env, LANG: "C", LC_ALL: "C", SHELL: existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh" };
  delete env.TMUX;
  const tmux = createTmuxExecutor(env, { baseArgs });
  if (!(await tmux.isAvailable())) {
    t.skip("tmux not installed");
    return;
  }

  t.after(async () => {
    await execFileP("tmux", ["-L", socket, "kill-server"], { env }).catch(() => {});
  });

  const cwd = os.tmpdir();
  // Create a session whose name shares prefix "0" so we also verify exact session matching.
  const other = await tmux.openWindow({ sessionId: randomUUID(), session: "0-other", name: "other", cwd, argv: ["sleep", "60"] });
  assert.equal(other.session, "0-other");

  // Session "0" does not exist yet: openWindow creates it (window index 0 under default base-index 0).
  const first = await tmux.openWindow({ sessionId: randomUUID(), session: "0", name: "pj-1-first", cwd, argv: ["sleep", "60"] });
  assert.equal(first.session, "0");
  assert.equal(first.index, 0);
  assert.equal(first.name, "pj-1-first");

  // Second and third windows in session "0" must allocate fresh indices rather than failing with "index 0 in use".
  const second = await tmux.openWindow({ sessionId: randomUUID(), session: "0", name: "pj-2-second", cwd, argv: ["sleep", "60"] });
  assert.equal(second.session, "0");
  assert.equal(second.index, 1);
  assert.equal(second.name, "pj-2-second");

  // Also verify with base-index 1 (common user config): next window allocates index 2, never index 0.
  await execFileP("tmux", ["-L", socket, "set-option", "-g", "base-index", "1"], { env });
  const third = await tmux.openWindow({ sessionId: randomUUID(), session: "0", name: "pj-3-third", cwd, argv: ["sleep", "60"] });
  assert.equal(third.session, "0");
  assert.equal(third.index, 2);
  assert.equal(third.name, "pj-3-third");

  const windows = await tmux.listWindows();
  assert.ok(windows.some((w) => w.id === first.id && w.session === "0"));
  assert.ok(windows.some((w) => w.id === second.id && w.session === "0"));
  assert.ok(windows.some((w) => w.id === third.id && w.session === "0"));
  assert.equal(await tmux.selectWindow(third.id), true);
  const sessionId = randomUUID();
  const ended = await tmux.openWindow({ sessionId, session: "0", name: "exit", cwd, argv: ["sh", "-c", "exit 7"] });
  const deadline = Date.now() + 5000;
  let win: TmuxWindow | undefined;
  do {
    await new Promise((resolve) => setTimeout(resolve, 50));
    win = (await tmux.listWindows()).find((w) => w.id === ended.id);
  } while (win?.exitCode == null && Date.now() < deadline);
  assert.equal(win?.sessionId, sessionId);
  assert.equal(win.exitCode, 7);
});
