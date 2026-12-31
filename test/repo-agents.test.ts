import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { TeamPreview } from "../shared/team.ts";
import { appendChannel, deliver, epoch } from "../src/agent-access.ts";
import { currentGrant, grantFollowUp } from "../src/manager-follow-up.ts";
import { JobManager } from "../src/manager.ts";
import type { Job } from "../src/store.ts";
import { parseTeam, registry, reviewTeam } from "../src/team.ts";
import { databaseBusy } from "../src/update.ts";
import { fixture, launcher, profile } from "./agent-fixture.ts";
import { git, makeRepo, waitForFinish } from "./helpers.ts";

test("a repository registration is enough for a real continuing Pi channel, with transcripts outside the checkout", async t => {
  const { repo, team, call, manager, owner, root, stateDir } = await fixture(t);
  const repoPath = realpathSync(repo);
  const add = { ...profile("orchard", "owner"), products: [], repoPath, wakeOnEvents: true, heartbeatMinutes: 60 };
  team.profiles.push(add);
  const review = await (await call("team", { config: team })).json() as TeamPreview;
  assert.ok(review.changes.some(line => line.includes(repoPath)));
  assert.ok(review.changes.some(line => line.includes("60 minutes")));
  assert.ok(review.changes.some(line => line.includes("unattended for new")));
  assert.equal((await call("team", { config: team, revision: review.revision })).status, 200);
  const channel = manager.channels.get("orchard");
  const ask = async () => {
    await channel.send("[agent-context]", undefined, owner.token.id);
    while (channel.busy) await once(channel, "change");
    return JSON.parse(channel.history().messages.at(-1)!.text);
  };
  const first = await ask();
  assert.equal(first.cwd, repoPath);
  assert.equal(first.sessions, path.join(stateDir, "channels", "orchard", "sessions"));
  assert.match(first.prompt, /Role: orchard/);
  assert.equal((await ask()).id, first.id);
  assert.equal(git(repoPath, "status", "--porcelain"), "");
  const moved = path.join(root, "moved");
  renameSync(repoPath, moved);
  await assert.rejects(ask, /unavailable/);
  assert.equal(existsSync(repoPath), false);
  symlinkSync(moved, repoPath);
  await assert.rejects(ask, /unavailable/);
  add.repoPath = realpathSync(moved);
  assert.equal((await call("team", { config: team })).status, 409);
});

test("a different checkout at the same path needs a fresh review; swapping again invalidates the preview", async t => {
  const { root, repo, call, team, save, manager, owner, store } = await fixture(t);
  const repoPath = realpathSync(repo);
  team.profiles.push({ ...profile("orchard", "owner"), products: [], repoPath });
  save();
  const channel = manager.channels.get("orchard");
  const chat = async () => {
    await channel.send("[agent-context]", undefined, owner.token.id);
    while (channel.busy) await once(channel, "change");
    return JSON.parse(channel.history().messages.at(-1)!.text).id as string;
  };
  const initial = await chat();
  renameSync(repo, path.join(root, "original"));
  makeRepo(root);
  await assert.rejects(chat, /replaced/);
  assert.deepEqual((await (await call("team")).json() as { unavailableHomes?: string[] }).unavailableHomes, ["orchard"]);
  const request = { config: team, reconnect: "orchard", base: String(registry(store.db).version) };
  const preview = await (await call("team", request)).json() as TeamPreview;
  assert.ok(preview.changes.some(line => line.includes("Trust the replacement")));
  renameSync(repo, path.join(root, "first-replacement"));
  makeRepo(root);
  assert.equal((await call("team", { ...request, revision: preview.revision })).status, 409);
  await assert.rejects(chat, /replaced/);
  const current = await (await call("team", request)).json() as TeamPreview;
  assert.equal((await call("team", { ...request, revision: current.revision })).status, 200);
  assert.notEqual(await chat(), initial);
});

test("repository, messaging and wake configuration are validated before activation", async t => {
  const { repo, team, call, root, store } = await fixture(t);
  const add = { ...profile("orchard", "owner"), repoPath: realpathSync(repo) };
  for (const bad of [{ repoPath: "relative" }, { repoPath: "" }, { repoPath: root }, { heartbeatMinutes: 0 },
    { heartbeatMinutes: 4 }, { heartbeatMinutes: 5.5 }, { heartbeatMinutes: 10081 }, { heartbeatMinutes: "30" },
    { wakeOnEvents: "yes" }, { wakeOnEvents: true, permissions: { messages: "agents" } }, { heartbeatMinutes: 5, permissions: {} }]) {
    const config = { ...team, profiles: [...team.profiles, { ...add, ...bad }] };
    assert.equal((await call("team", { config })).status, 400, JSON.stringify(bad));
  }
  assert.throws(() => parseTeam({ ...team, profiles: [add, { ...add, key: "second", repoPath: add.repoPath + "/" }] }), /Duplicate repository agent/);
  const config = parseTeam({ ...team, profiles: [...team.profiles, { ...add, repoPath: root }] });
  assert.throws(() => reviewTeam(store, config), /repository unavailable/);
});

test("creating a responsibility atomically checks owner, team, directory, job kind and grants", async t => {
  const { store, team, repo, call, save, jobInput, issue } = await fixture(t);
  const repoPath = realpathSync(repo);
  team.profiles.push({ ...profile("orchard", "owner"), products: [], repoPath });
  team.profiles.push(profile("deployer", "both", true, true));
  save();
  const revision = String(registry(store.db).version);
  const responsibility = { profile: "orchard", revision };
  const draft = { ...jobInput({ repoPath }), responsibility };
  const assigned = await call("jobs", draft);
  assert.equal(assigned.status, 201);
  const saved = await assigned.json() as Job;
  assert.equal(saved.profile?.profile, "orchard");
  assert.equal(saved.profile.repoPath, repoPath);
  assert.equal(saved.enabled, true);
  assert.equal(registry(store.db).config.jobs[0]?.jobId, saved.id);
  assert.equal((await call("jobs", draft)).status, 409, "stale team");
  responsibility.revision = String(registry(store.db).version);
  assert.equal((await call("jobs", { ...draft, kind: "command", command: "true", prompt: "" })).status, 400);
  assert.equal((await call("jobs", { ...draft, responsibility: { ...responsibility, profile: "deployer" } })).status, 409);
  assert.equal((await call("jobs", { ...draft, responsibility: { ...responsibility, product: "studio" } })).status, 400);
  assert.equal((await issue("orchard").api("jobs", draft)).status, 403);
  assert.equal(store.listJobs().length, 1, "failed assignments left no scheduled or unassigned jobs");
  const second = store.createJob(jobInput({ enabled: false, repoPath: path.join(repoPath, "other") }), null);
  const config = registry(store.db).config;
  config.jobs.push({ profile: "orchard", product: null, jobId: second.id });
  assert.throws(() => reviewTeam(store, config), /outside/);
  assert.deepEqual((await issue("orchard").cli("status")).targets.map((j: { jobId: number }) => j.jobId), [saved.id]);
  const independent = await (await call("jobs", jobInput({ repoPath }))).json() as Job;
  assert.equal(independent.profile, undefined);
});

async function active(t: TestContext, heartbeatMinutes?: number) {
  let now = Date.parse("2026-12-05T00:00:00Z");
  const ctx = await fixture(t, () => now);
  const { root, team, save, store, jobInput, manager, repo, options } = ctx;
  const pathLog = path.join(root, "check-ins.jsonl");
  const env: NodeJS.ProcessEnv = options.env;
  env.FIXTURE_CHECKIN_LOG = pathLog;
  const repoPath = realpathSync(repo);
  const agent = { ...profile("orchard", "both", true, true), products: [], repoPath, wakeOnEvents: true, heartbeatMinutes };
  const job = store.createJob(jobInput({ name: "Orchard tickets", repoPath, enabled: false }), null);
  team.profiles.push(agent);
  team.jobs.push({ profile: agent.key, product: null, jobId: job.id });
  save();
  store.updateJob(job.id, { ...job, enabled: true }, null);
  type Row = { id: string; cwd: string; dir: string; prompt: string; profile: string; jobs: { jobId: number }[]; work: unknown[] };
  const turns = (): Row[] => existsSync(pathLog) ? readFileSync(pathLog, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const status = (key = agent.key) => manager.channels.list().find(p => p.key === key)?.background;
  const wait = async () => {
    while (manager.busyForUpdate()) await once(manager, "change", { signal: AbortSignal.timeout(15_000) });
  };
  const tick = async () => { await manager.check(); await wait(); };
  const post = () => store.createRun(job.id, "watch", "pi", "untrusted private payload", "awaiting_approval");
  return { ...ctx, agent, job, env, post, turns, status, wait, tick, now: () => now, advance: (minutes: number) => { now += minutes * 60_000; } };
}

test("a webhook runs as the repository agent once in an isolated worktree, then the same role reviews the checked result", async t => {
  const { root, job, agent, store, runner, manager, tick, status, turns } = await active(t);
  const worker = path.join(root, "pi-orchard");
  const record = path.join(root, "attempts");
  writeFileSync(worker, [
    "#!/bin/sh", "set -eu",
    `case \"$*\" in *'--mode rpc'*) exec '${launcher}' \"$@\" ;; esac`,
    "case \"$*\" in *'Role: orchard'*'Synthetic ticket'*) ;; *) exit 42 ;; esac",
    `pwd -P >> '${record}'`,
    "pi-jobs agent send @owner 'The ticket was reproduced.' >/dev/null",
    "echo solved > result.txt",
    "echo 'Verdict: implemented on this branch'",
  ].join("\n") + "\n", { mode: 0o755 });
  const settings = store.getSettings();
  settings.agents.pi!.command = `'${worker}' -p {prompt}`;
  store.saveSettings(settings);
  manager.channels.reconcile();
  const linked = store.updateJob(job.id, { ...job, enabled: true, prompt: "Resolve {{payload}}", checkCommand: "test -s result.txt" }, null)!;
  const started = runner.trigger(linked, "webhook", "Synthetic ticket");
  assert.ok("run" in started);
  const finished = await waitForFinish(runner, started.run.id);
  assert.equal(finished.status, "succeeded", finished.error ?? "");
  assert.equal(finished.profileSnapshot?.profile, agent.key);
  assert.equal(finished.checkStatus, "passed");
  assert.ok(finished.commits);
  assert.equal(git(agent.repoPath, "status", "--porcelain"), "");
  assert.equal(existsSync(path.join(agent.repoPath, "result.txt")), false);
  assert.equal(status()?.pending, 1);
  manager.channels.report(finished);
  await tick();
  await tick();
  assert.equal(turns().length, 1);
  assert.equal(turns()[0]!.cwd, agent.repoPath);
  assert.match(turns()[0]!.prompt, /"checks":"passed"/);
  assert.equal(manager.channels.get(agent.key).history().messages.length, 1, "the worker already notified the owner");
  assert.equal(manager.channels.mail().messages[0]?.relatedRun, finished.id);
  assert.equal(store.listRuns({ jobId: job.id }).length, 1);
  assert.equal(readFileSync(record, "utf8").trim().split("\n").length, 1);
  assert.match(readFileSync(record, "utf8"), /worktrees/);
});

test("repo messages coalesce with a due heartbeat, sharing responsibility status but no private transcript, report or grants", async t => {
  const { manager, store, owner, env, repo, stateDir, post, job, tick, now, advance, status, turns, issue } = await active(t, 60);
  const ch = manager.channels.get("orchard");
  assert.equal(manager.state().heartbeat, false);
  assert.equal(status()?.nextAt, now() + 3_600_000);
  await ch.send("[agent-context] private owner discussion", undefined, owner.token.id);
  while (ch.busy) await once(ch, "change");
  const response = ch.history().messages.at(-1)!;
  manager.channels.readMail([{ key: "orchard", id: response.id }]);
  const first = JSON.parse(response.text);
  assert.match(first.prompt, /Orchard tickets/);
  await tick();
  assert.deepEqual(turns(), []);
  const one = post();
  const failed = store.createRun(job.id, "webhook", "pi", "untrusted private payload");
  store.updateRun(failed.id, { status: "failed", error: "private error", summary: "private report", failureKind: "check" });
  const routine = store.createRun(job.id, "schedule", "pi", null);
  store.updateRun(routine.id, { status: "succeeded", summary: "private report" });
  assert.equal(status()?.pending, 2);
  advance(65);
  await tick();
  assert.equal(turns().length, 1);
  const firstCheck = turns()[0]!;
  assert.equal(firstCheck.cwd, realpathSync(repo));
  assert.equal(firstCheck.dir, path.join(stateDir, "channels", "orchard", "check-ins"));
  assert.notEqual(firstCheck.id, first.id);
  assert.match(firstCheck.prompt, /Heartbeat: review/);
  assert.ok(firstCheck.prompt.includes(`"item":${one.id}`));
  assert.match(firstCheck.prompt, /"failure":"check"/);
  assert.doesNotMatch(firstCheck.prompt, /private owner|private report|private error|untrusted private payload/);
  assert.deepEqual(firstCheck.work, []);
  assert.deepEqual(firstCheck.jobs.map(j => j.jobId), [job.id]);
  const responsibility = (await issue("orchard").cli("status")).responsibilities[0];
  assert.equal(responsibility.waiting, 1);
  assert.equal(responsibility.lastRun, routine.id);
  assert.ok(responsibility.recent.some((item: { run: number }) => item.run === failed.id), "a newer success doesn't hide an unrelated failed item");
  assert.equal(store.getRun(one.id)?.status, "awaiting_approval");
  assert.equal(status()?.pending, 0);
  assert.equal(status()?.lastAt, now());
  assert.equal(status()?.nextAt, now() + 3_600_000);
  assert.equal(ch.history().messages.length, 2, "routine check-in stayed quiet");
  await tick();
  assert.equal(turns().length, 1);
  advance(180);
  env.FIXTURE_CHECKIN_REPLY = "Review complete.\nOWNER: Should I include mobile in the fix?";
  await tick();
  await tick();
  assert.equal(turns().length, 2, "only one catch-up after a long sleep");
  assert.equal(turns()[1]?.id, firstCheck.id);
  assert.equal(ch.history().messages.at(-1)?.text, "Should I include mobile in the fix?");
  assert.equal(ch.history().messages.at(-1)?.role, "notification");
  assert.equal(manager.channels.list().find(c => c.key === "orchard")?.unread, 1);
});

test("specialist heartbeats work with no jobs, persist across restart and can be turned off", async t => {
  const { manager, team, save, advance, tick, status, options, root, stateDir, now, turns } = await active(t);
  const lee = team.profiles.find(p => p.key === "lee")!;
  lee.heartbeatMinutes = 5;
  save();
  advance(4);
  await tick();
  assert.equal(turns().length, 0);
  assert.equal(status("lee")?.nextAt, now() + 60_000);
  advance(1);
  await tick();
  const first = turns()[0]!;
  assert.equal(first.cwd, realpathSync(path.join(stateDir, "channels", "lee")));
  assert.ok(first.cwd.startsWith(realpathSync(root)));
  assert.equal(first.profile, "lee");
  assert.deepEqual(first.jobs, []);
  assert.equal(manager.channels.get("lee").history().messages.length, 0);
  const restored = new JobManager(options);
  assert.equal(restored.channels.list().find(p => p.key === "lee")?.background?.nextAt, now() + 300_000);
  await restored.shutdown();
  delete lee.heartbeatMinutes;
  save();
  assert.equal(status("lee"), undefined);
  advance(120);
  await tick();
  assert.equal(turns().length, 1);
});

test("only a single run event anchors a check-in to current work, without claiming worker delivery or marking read", async t => {
  const { env, manager, store, post, tick } = await active(t);
  env.FIXTURE_CHECKIN_REPLY = "OWNER: Please check the new report.";
  const first = post();
  await tick();
  const mail = manager.channels.mail().messages[0]!;
  assert.equal(mail.relatedRun, first.id);
  assert.equal(mail.read, false);
  const row = store.db.prepare("SELECT source_run FROM agent_messages WHERE profile=? AND id=?").get(mail.key, mail.id);
  assert.equal(row?.source_run, null, "not a worker receipt");
  assert.equal(manager.channels.get(mail.key).history().messages.at(-1)?.relatedRun, first.id);
  post();
  post();
  await tick();
  assert.equal(manager.channels.mail().messages[0]?.relatedRun, undefined, "ambiguous check-in");
});

test("unassigned jobs in the same checkout send only status alerts, never mandates, private input or command events", async t => {
  const { store, jobInput, agent, status, tick, turns, save, team } = await active(t);
  const repoPath = agent.repoPath;
  const unassigned = store.createJob(jobInput({ repoPath, name: "Support", agent: "pi" }), null);
  const elsewhere = store.createJob(jobInput({ repoPath: repoPath + "/other", name: "Different" }), null);
  const command = store.createJob(jobInput({ repoPath, kind: "command", command: "true", name: "Shell" }), null);
  const specialist = store.createJob(jobInput({ repoPath, enabled: false, name: "Private review" }), null);
  team.jobs.push({ jobId: specialist.id, profile: "lee", product: null });
  save();
  store.updateJob(specialist.id, { ...specialist, enabled: true }, null);
  for (const j of [unassigned, elsewhere, command, specialist]) {
    store.createRun(j.id, "watch", "pi", "not for the repo alert", "awaiting_approval", j.kind === "command" ? "command" : "change");
    store.setWatchResult(j.id, "watch credential");
  }
  assert.equal(status()?.pending, 2);
  await tick();
  assert.equal(turns().length, 1);
  assert.match(turns()[0]!.prompt, /"name":"Support","alertOnly":true/);
  assert.doesNotMatch(turns()[0]!.prompt, /Private review|not for the repo alert|watch credential|Different|Shell/);
  assert.equal(store.getJob(unassigned.id)?.profile, undefined);
  assert.equal(store.getJob(unassigned.id)?.agent, "pi");
  assert.equal(store.getJob(specialist.id)?.profile?.profile, "lee");
});

test("a scoped peer message wakes its recipient without Main Chat; its response does not start a reply loop", async t => {
  const { issue, tick, env, turns, team, save, status } = await active(t);
  team.profiles[0]!.wakeOnEvents = true;
  save();
  env.FIXTURE_CHECKIN = "peer";
  const sender = issue("ellis");
  const { id } = await sender.cli("send", "orchard", "Is this the same issue?");
  assert.equal(status()?.pending, 1);
  await tick();
  await tick();
  assert.equal(turns().length, 1);
  assert.ok(turns()[0]?.prompt.includes(`"message":${id}`));
  assert.ok((await issue("orchard").cli("inbox"))[0].readAt);
  assert.equal((await sender.cli("inbox"))[0].text, "Verified, not approved.");
  assert.equal(status("ellis")?.pending, 0);
  const another = await sender.cli("send", "orchard", "Read this in Pi instead.");
  await issue("orchard").cli("read", String(another.id));
  await tick();
  assert.equal(turns().length, 1, "read messages no longer need a wake-up");
});

test("a quiet process exit without handling peer mail escalates once and cannot forge a receipt", async t => {
  const { issue, tick, turns, status, manager } = await active(t);
  await issue("ellis").cli("send", "orchard", "Can you verify recovery?");
  await tick();
  await tick();
  assert.equal(turns().length, 1);
  assert.match(status()?.error ?? "", /still unread/);
  assert.equal((await issue("orchard").cli("inbox"))[0].readAt, null);
  const messages = manager.channels.get("orchard").history().messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.role, "notice");
  assert.doesNotMatch(messages[0]?.text ?? "", /Can you verify/);
});

test("dispatch waits for the owner, never steers, and preserves new events arriving mid-check-in", async t => {
  const { post, manager, owner, env, stateDir, status, turns, wait, tick } = await active(t);
  const ch = manager.channels.get("orchard");
  await ch.send("[agent-context]", undefined, owner.token.id);
  post();
  await manager.check();
  assert.equal(status()?.running, false);
  assert.equal(status()?.pending, 1);
  while (ch.busy) await once(ch, "change");
  env.FIXTURE_CHECKIN = "slow";
  await manager.check();
  assert.equal(status()?.running, true);
  assert.equal(databaseBusy(stateDir), true);
  const later = post();
  assert.equal(status()?.pending, 1);
  await manager.check();
  await wait();
  assert.equal(turns().length, 1);
  assert.equal(status()?.pending, 1);
  assert.equal(databaseBusy(stateDir), false);
  await tick();
  assert.equal(turns().length, 2);
  assert.ok(turns()[1]?.prompt.includes(`"item":${later.id}`));
  assert.equal(status()?.pending, 0);
});

test("rolled-back, closed, superseded, self-filed and paused events do not launch work; a failing watch wakes once", async t => {
  const { post, store, job, tick, status, turns, issue } = await active(t);
  assert.throws(() => store.transaction(() => { post(); throw Error("rollback"); }), /rollback/);
  assert.equal(status()?.pending, 0);
  store.updateRun(post().id, { closedAt: new Date().toISOString() });
  store.updateRun(post().id, { status: "running" });
  await issue("orchard").cli("file", String(job.id), "Observed bug");
  await tick();
  assert.equal(turns().length, 0);
  store.setWatchResult(job.id, "private inclusion");
  assert.equal(status()?.pending, 1);
  await tick();
  store.setWatchResult(job.id, "still failing");
  await tick();
  assert.equal(turns().length, 1);
  assert.match(turns()[0]!.prompt, /watchFailed/);
  assert.doesNotMatch(turns()[0]!.prompt, /private inclusion/);
  post();
  store.updateJob(job.id, { ...job, enabled: false }, null);
  await tick();
  assert.equal(turns().length, 1);
});

test("revocation stops an unattended Pi, clears its pending deliveries and cannot inherit a former inbox", async t => {
  const { env, post, agent, save, status, manager, tick, turns, wait } = await active(t);
  env.FIXTURE_CHECKIN = "busy";
  post();
  await manager.check();
  assert.equal(status()?.running, true);
  post();
  agent.wakeOnEvents = false;
  save();
  await wait();
  assert.equal(status(), undefined);
  agent.wakeOnEvents = true;
  save();
  await tick();
  assert.equal(status()?.pending, 0);
  assert.equal(turns().length, 0);
  assert.equal(manager.channels.get("orchard").history().messages.length, 0);
});

test("editing the heartbeat preserves queued deliveries, terminal leases and Main Chat follow-up", async t => {
  const { team, save, issue, manager, store, agent, post, status, now, tick, turns } = await active(t, 20);
  team.managerPeers = true;
  save();
  const grant = grantFollowUp(store, agent.key);
  const terminal = issue(agent.key);
  const original = epoch(store, agent.key);
  post();
  agent.heartbeatMinutes = 30;
  save();
  assert.equal(epoch(store, agent.key), original);
  assert.equal(currentGrant(store, grant), true);
  assert.equal((await terminal.api("agent")).status, 200);
  assert.equal(status()?.pending, 1);
  assert.equal(status()?.nextAt, now() + 30 * 60_000);
  await tick();
  assert.equal(turns().length, 1);
  assert.equal(manager.channels.get(agent.key).history().messages.length, 0);
});

test("a new responsibility cannot stop an interactive or background turn, revoke follow-up or replay claimed work", async t => {
  const { team, save, issue, manager, store, agent, post, status, tick, turns, call, env, jobInput, owner, wait } = await active(t);
  team.managerPeers = true;
  agent.permissions.approve = agent.permissions.release = false;
  save();
  const grant = grantFollowUp(store, agent.key);
  const terminal = issue(agent.key);
  const create = async () => {
    const response = await call("jobs", { ...jobInput({ repoPath: agent.repoPath }), responsibility: { profile: agent.key, revision: String(registry(store.db).version) } });
    assert.equal(response.status, 201);
    assert.equal(currentGrant(store, grant), true);
    assert.equal((await terminal.api("agent")).status, 200);
  };
  const ch = manager.channels.get(agent.key);
  await ch.send("[confirm]", undefined, owner.token.id);
  while (ch.busy && !ch.waiting) await once(ch, "change");
  const pending = ch.state().live!;
  await create();
  assert.equal(ch.state().live?.id, pending.id);
  ch.answer(pending.id, pending.question!.id, { confirmed: false });
  while (ch.busy) await once(ch, "change");
  env.FIXTURE_CHECKIN = "slow";
  post();
  await manager.check();
  assert.ok(status()?.running);
  await create();
  await wait();
  await tick();
  assert.equal(turns().length, 1);
  assert.equal(status()?.pending, 0);
});

test("explicit event opt-out prevents legacy manager wake-ups; peer mail itself is not lost", async t => {
  const { agent, store, team, save, manager, turns, issue, tick } = await active(t);
  team.managerPeers = true;
  agent.wakeOnEvents = false;
  save();
  assert.equal(registry(store.db).config.profiles.find(p => p.key === agent.key)?.wakeOnEvents, false);
  const sent = deliver(store, { source: "manager", profile: "@manager", epoch: epoch(store, "@manager"), session: "peer", product: null }, agent.key, "Check this.");
  assert.equal(manager.channels.wakeNextPeer(() => true), false);
  await tick();
  assert.equal(turns().length, 0);
  assert.equal((await issue(agent.key).cli("inbox"))[0].id, sent.id);
});

test("a heartbeat retries a missed start and uses the restored checkout without waiting a day", async t => {
  const { root, repo, now, advance, tick, status, turns } = await active(t, 1440);
  advance(1440);
  const moved = path.join(root, "moved");
  renameSync(repo, moved);
  await tick();
  assert.match(status()?.error ?? "", /repository unavailable/);
  assert.equal(status()?.nextAt, now() + 300_000);
  renameSync(moved, repo);
  advance(4);
  await tick();
  assert.equal(turns().length, 0);
  advance(1);
  await tick();
  assert.equal(turns().length, 1);
  assert.equal(status()?.nextAt, now() + 1440 * 60_000);
  assert.equal(status()?.error, undefined);
});

test("only relevant, current results wake the profile, including plain-text decision verdicts", async t => {
  const { post, store, job, tick, turns, status } = await active(t);
  store.updateRun(post().id, { status: "succeeded", commits: 0, summary: "Routine check passed." });
  await tick();
  assert.equal(turns().length, 0);
  const ongoing = store.createRun(job.id, "schedule", "pi", null);
  store.updateRun(ongoing.id, { status: "succeeded", summary: "Diagnostics complete.\nVerdict: Needs decision" });
  assert.equal(status()?.pending, 1);
  await tick();
  assert.match(turns()[0]!.prompt, /"needsDecision":true/);
});

test("pending approvals wait for proposal settlement without holding back other deliveries", async t => {
  const { store, status, tick, post, turns } = await active(t);
  const pending = post();
  const proposal = store.createProposal(pending, "pi");
  await tick();
  assert.equal(turns().length, 0);
  assert.equal(status()?.pending, 1);
  store.updateRun(proposal.id, { status: "running" });
  const other = post();
  await tick();
  assert.equal(turns().length, 1);
  assert.ok(turns()[0]?.prompt.includes(`"item":${other.id}`));
  assert.equal(status()?.pending, 1);
  store.updateRun(proposal.id, { status: "succeeded", summary: "Proposed a change." });
  await tick();
  assert.equal(turns().length, 2);
  assert.ok(turns()[1]?.prompt.includes(`"item":${pending.id}`));
  assert.equal(status()?.pending, 0);
});

test("a scheduled recovery supersedes a queued failure but not a separate support report", async t => {
  const { store, job, status, tick, turns } = await active(t);
  const failed = store.createRun(job.id, "schedule", "pi", null);
  store.updateRun(failed.id, { status: "failed" });
  assert.equal(status()?.pending, 1);
  store.updateRun(store.createRun(job.id, "schedule", "pi", null).id, { status: "succeeded" });
  await tick();
  assert.equal(turns().length, 0);
  assert.equal(status()?.pending, 0);
  const item = store.createRun(job.id, "watch", "pi", "separate");
  store.updateRun(item.id, { status: "failed" });
  store.updateRun(store.createRun(job.id, "schedule", "pi", null).id, { status: "succeeded" });
  await tick();
  assert.equal(turns().length, 1);
});

test("an imported repo is never enrolled in Full Auto peer wakes by omission", async t => {
  const { store, repo, team, save, manager } = await fixture(t);
  team.managerPeers = true;
  team.profiles.push({ ...profile("orchard", "agents"), repoPath: realpathSync(repo) });
  save();
  const sender = { profile: "@manager", product: null, epoch: epoch(store, "@manager"), source: "manager" as const, session: "test" };
  deliver(store, sender, "orchard", "Verify a report.");
  assert.equal(manager.channels.wakeNextPeer(() => true), false);
  assert.equal(registry(store.db).config.profiles.at(-1)?.wakeOnEvents, false);
});

test("a replaced checkout cannot supply preflight, watch or background verification scripts", async t => {
  const { store, job, runner, root, repo } = await active(t);
  const flag = path.join(root, "unauthorized");
  const probe = `touch '${flag}'`;
  const current = store.updateJob(job.id, { ...job, enabled: true, checkCommand: probe, verifyCommand: probe, watchCommand: probe }, null)!;
  const pending = store.updateRun(store.createRun(job.id, "manual", "pi", null).id, {
    status: "succeeded", stillToShip: "Awaiting verification.", mode: "release",
  });
  renameSync(repo, path.join(root, "prior"));
  makeRepo(root);
  await assert.rejects(runner.preflightJob(current, { checkWatch: true, runCheck: true }), /replaced/);
  await assert.rejects(runner.reverify(pending, { background: true }), /replaced/);
  assert.match((await runner.watch(current)).error ?? "", /replaced/);
  assert.equal(existsSync(flag), false);
});

test("only a worker's own notification suppresses its report, not a heartbeat or another worker", async t => {
  const { agent, store, manager, job, issue } = await active(t);
  const j = store.getJob(job.id)!;
  const finishRun = () => store.updateRun(store.createRun(j.id, "watch", "pi", null).id, {
    status: "failed", startedAt: new Date(Date.now() - 120_000).toISOString(), finishedAt: new Date().toISOString(),
    profileSnapshot: { ...j.profile!, jobUpdatedAt: j.updatedAt, runtime: "fixture" }, error: "Check failed",
  });
  const actor = issue(agent.key, "run").actor;
  appendChannel(store, agent.key, "notification", "An unrelated check-in", Date.now() - 60_000);
  const other = finishRun();
  deliver(store, { ...actor, runId: other.id }, "@owner", "This worker has a blocker.");
  const mine = finishRun();
  manager.channels.report(mine);
  manager.channels.report(mine);
  manager.channels.report(other);
  const reports = manager.channels.get(agent.key).history().messages.filter(m => m.role === "report");
  assert.equal(reports.length, 1);
  assert.match(reports[0]!.text, new RegExp(`Run #${mine.id} ·`));
});

test("a check-in failure is visible, and work with unknown effects is not replayed after restart", async t => {
  const { stateDir, options, manager, post, tick, env, store, status } = await active(t);
  env.FIXTURE_CHECKIN = "error";
  post();
  await tick();
  await tick();
  assert.ok(status()?.error);
  assert.equal(manager.channels.get("orchard").history().messages.length, 1);
  assert.equal(status()?.pending, 0);
  post();
  store.db.exec(`UPDATE settings SET value=json_set(value, '$.interrupted', json('true'), '$.claimed', json((SELECT json_group_array(id) FROM agent_events)))
    WHERE key='agentCheckIn:orchard'`);
  post();
  assert.equal(databaseBusy(stateDir), true);
  const restored = new JobManager(options);
  assert.equal(databaseBusy(stateDir), false);
  const orchard = restored.channels.list().find(p => p.key === "orchard")!;
  assert.equal(orchard.background?.pending, 1);
  assert.match(orchard.background?.error ?? "", /interrupted/);
  const channel = restored.channels.get("orchard");
  assert.equal(channel.history().messages.length, 2);
  restored.channels.reconcile();
  assert.equal(channel.history().messages.length, 2);
  await restored.shutdown();
});
