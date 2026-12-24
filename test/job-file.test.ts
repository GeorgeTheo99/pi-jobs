import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createApp } from "../src/app.ts";
import { ChatRunner } from "../src/chat.ts";
import { loadConfig } from "../src/config.ts";
import { readJobFile } from "../src/job-file.ts";
import { Scheduler } from "../src/scheduler.ts";
import { setup } from "./helpers.ts";

test("JSON and YAML job files cannot silently authorize changes, aliases or duplicate keys", async () => {
  const jobs = [{ name: "Task", prompt: "Find work" }];
  for (const source of [JSON.stringify(jobs), "jobs:\n - name: Task\n   prompt: Find work", JSON.stringify({ schemaVersion: 1, jobs, updateExisting: true })]) {
    assert.deepEqual(await readJobFile(source), { action: "import", updateExisting: false, jobs });
  }
  for (const source of [
    "jobs: []", "jobs: [&job {name: Task}, *job]", "jobs: [{name: One, name: Two}]",
    "revision: yes\njobs: [{name: Task}]", "schemaVersion: 2\njobs: [{name: Task}]", "action: delete\njobIds: [1]",
  ]) await assert.rejects(readJobFile(source));
});

test("CLI and UI use the same preview, revision checks, export and session listing", async (t) => {
  const ctx = setup();
  const stateDir = join(ctx.root, "state");
  const scheduler = new Scheduler(() => {});
  const chats = new ChatRunner({ store: ctx.store, stateDir, repos: ctx.runner.repos });
  const server = createServer(createApp({ config: { ...loadConfig({}), stateDir, repoRoots: [ctx.root] },
    store: ctx.store, runner: ctx.runner, scheduler, chats }));
  t.after(async () => {
    server.close();
    scheduler.stop();
    await chats.shutdown();
    await ctx.cleanup();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PI_JOBS_")));
  const config = join(ctx.root, "client.json");
  writeFileSync(config, JSON.stringify({ url: `http://127.0.0.1:${address.port}`, token: ctx.store.createToken("cli").secret }), { mode: 0o600 });
  const run = async (args: string[], extra: Record<string, string> = {}) => (await promisify(execFile)(process.execPath,
    ["src/cli.ts", ...args], { env: { ...env, HOME: ctx.root, PI_JOBS_CLIENT_CONFIG: config, PI_JOBS_STATE_DIR: stateDir, ...extra } })).stdout;
  const file = join(ctx.root, "jobs.yml");
  writeFileSync(file, `jobs:\n  - name: Imported\n    repoPath: ${ctx.repo}\n    prompt: Review\n    enabled: true\n`);
  const args = ["jobs", "bulk", "--file", file];
  const preview = JSON.parse(await run(args));
  assert.equal(preview.rows[0].status, "create");
  assert.equal(ctx.store.listJobs().length, 0);
  const apply = [...args, "--revision", preview.revision];
  await assert.rejects(run(apply, { PI_JOBS_RUN_ID: "1" }), /read-only/);
  await assert.rejects(run(apply, { PI_JOBS_CHAT_ID: "1" }), /interactive/);
  assert.equal(ctx.store.listJobs().length, 0);
  assert.equal(JSON.parse(await run(apply)).applied, true);
  assert.equal(ctx.store.listJobs()[0]?.enabled, false);
  await assert.rejects(run(apply), /Preview again/);
  const destination = join(ctx.root, "export.json");
  const download = ["jobs", "export", "--file", destination];
  await assert.rejects(run(download, { PI_JOBS_RUN_ID: "1" }), /read-only/);
  assert.equal(existsSync(destination), false);
  await run(download);
  assert.equal(statSync(destination).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(destination, "utf8")).jobs.length, 1);
  await assert.rejects(run(download), /EEXIST/);
  assert.deepEqual(JSON.parse(await run(["sessions"])), []);
  assert.equal(typeof JSON.parse(await run(["settings"])).defaultAgent, "string");
  const workspace = ["workspace", "get", "1"];
  await assert.rejects(run(workspace, { PI_JOBS_RUN_ID: "3" }), /read-only/);
  await assert.rejects(run(workspace, { PI_JOBS_CHAT_ID: "1" }), /interactive/);
  const initial = JSON.parse(await run(workspace));
  assert.equal("notepad" in initial || "memoryText" in initial, false);
  const changes = join(ctx.root, "workspace.json");
  writeFileSync(changes, JSON.stringify({ specification: "Review weekly", enabled: true }));
  const save = ["workspace", "update", "1", "--revision", initial.revision, "--file", changes];
  const updated = JSON.parse(await run(save));
  assert.equal(updated.specification, "Review weekly");
  assert.equal("notepad" in updated || "memoryText" in updated, false);
  await assert.rejects(run(save), /Workspace changed/);
  writeFileSync(changes, JSON.stringify({ notepad: "restricted" }));
  await assert.rejects(run(save), /Allowed fields/);
  const clone = JSON.parse(await run(["workspace", "clone", "1", "--revision", updated.revision, "--name", "New copy"]));
  assert.equal(ctx.store.getJob(clone.id)?.enabled, false);
});
