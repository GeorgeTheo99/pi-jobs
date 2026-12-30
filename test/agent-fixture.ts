import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Communication, TeamConfig } from "../shared/team.ts";
import { actorFor, type AgentActor } from "../src/agent-access.ts";
import { createApp } from "../src/app.ts";
import { ChatRunner } from "../src/chat.ts";
import { loadConfig } from "../src/config.ts";
import { JobManager } from "../src/manager.ts";
import { Scheduler } from "../src/scheduler.ts";
import { parseTeam, profileRef, registry, reviewTeam } from "../src/team.ts";
import { setup } from "./helpers.ts";

export const launcher = fileURLToPath(new URL("fixtures/pi-manager.mjs", import.meta.url));
export const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
export const profile = (key: string, messages: Communication, approve = false, release = false) =>
  ({ key, name: key.toUpperCase(), launcher: "pi", remit: `Role: ${key}`, products: ["studio"], permissions: { messages, approve, release } });

export async function fixture(t: TestContext, now?: () => number) {
  const ctx = setup();
  const { runner, store, root } = ctx;
  const settings = store.getSettings();
  settings.agents.pi!.command = `'${launcher}' -p {prompt}`;
  store.saveSettings(settings);
  const stateDir = path.join(root, "state");
  const config = { ...loadConfig({}), stateDir, repoRoots: [root] };
  const calls = path.join(root, "calls");
  const options = { stateDir, store, now, serverOrigin: "", env: { PATH: process.env.PATH, FIXTURE_CALLS: calls } };
  const manager = new JobManager(options);
  const scheduler = new Scheduler(() => {});
  const chats = new ChatRunner({ store, stateDir, repos: runner.repos });
  const server = createServer(createApp({ config, store, runner, manager, scheduler, chats }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = options.serverOrigin = runner.agentSessions.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const owner = store.createToken("owner");
  const call = (url: string, body?: unknown, key = owner.secret) => fetch(`${base}/api/${url}`, {
    method: body === undefined ? "GET" : "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
  });
  function issue(key: string, source: Exclude<AgentActor["source"], "manager"> = "topic", product: string | null = null) {
    const actor = actorFor(store, profileRef(registry(store.db), { profile: key, product }), source);
    const lease = runner.agentSessions.issue(actor, () => true);
    return { ...lease, actor, api: (url: string, body?: unknown) => call(url, body, lease.env.PI_JOBS_TOKEN),
      cli: async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, [cli, "agent", ...args], {
        env: { ...lease.env, PATH: process.env.PATH, PI_JOBS_RUN_ID: "agent-topic" }, timeout: 10_000,
      })).stdout) };
  }
  const team: TeamConfig = { schemaVersion: 1, products: [{ key: "studio", name: "Studio", brief: "Private project" }],
    profiles: [profile("ellis", "both"), profile("sam", "agents"), profile("lee", "owner"), profile("older", "none")], jobs: [] };
  const save = () => {
    const config = parseTeam(team);
    const preview = reviewTeam(store, config);
    store.transaction(() => reviewTeam(store, config, preview.revision));
    manager.channels.reconcile();
    return preview;
  };
  save();
  t.after(async () => {
    server.close(); server.closeAllConnections(); scheduler.stop();
    await Promise.all([manager.shutdown(), chats.shutdown()]);
    await ctx.cleanup();
  });
  return { ...ctx, team, save, manager, options, calls, issue, call, owner, stateDir, base };
}
