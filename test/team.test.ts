import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { launcherFor, parseTeam, profileBrief, registry, reviewTeam } from "../src/team.ts";
import { Store } from "../src/store.ts";
import { fakePiLauncher, setup, waitForFinish } from "./helpers.ts";

function team(jobId: number, profile = "lead", product = "alpha") {
  return parseTeam({ schemaVersion: 1,
    products: [{ key: "alpha", name: "Alpha", brief: "Build a kite" }, { key: "beta", name: "Beta" }],
    profiles: ["lead", "designer"].map(key => ({ key, name: key, launcher: "pi-work", remit: `Responsibilities of ${key}`, products: ["alpha", "beta"] })),
    jobs: [{ jobId, profile, product }],
  });
}

function assign(store: Store, config: ReturnType<typeof team>) {
  const { revision } = reviewTeam(store, config);
  store.transaction(() => reviewTeam(store, config, revision));
}

test("team changes require reviewed, paused and idle jobs; preserve legacy and command behavior", async t => {
  const ctx = setup();
  t.after(ctx.cleanup);
  const { store, jobInput } = ctx;
  const initial = store.createJob(jobInput(), null);
  const command = store.createJob(jobInput({ kind: "command", command: "true", enabled: false }), null);
  const config = team(initial.id);
  const settings = store.getSettings();
  assert.throws(() => assign(store, config), /Pi session launcher/);
  settings.agents["pi-work"] = { command: "pi-work -p {prompt}" };
  store.saveSettings(settings);
  assert.throws(() => assign(store, config), /Pause/);
  assert.throws(() => assign(store, team(command.id)), /existing agent job/);
  assert.throws(() => parseTeam({ ...config, autoRelease: true }), /Expected only/);
  for (const managerName of [null, true, " ", "two\nlines", "a".repeat(81)]) {
    assert.throws(() => parseTeam({ ...config, managerName }), /Chief of Staff name/);
  }
  assert.throws(() => parseTeam({ ...config, profiles: [...config.profiles, ...config.profiles] }), /Duplicate/);
  assert.throws(() => team(initial.id, "missing"), /not assigned/);
  const paused = store.updateJob(initial.id, { ...initial, enabled: false }, null)!;
  const preview = reviewTeam(store, config);
  assert.throws(() => reviewTeam(store, team(initial.id, "designer"), preview.revision), /Preview again/);
  const waiting = store.createRun(initial.id, "schedule", "pi", null, "awaiting_approval", "change");
  assert.throws(() => assign(store, config), /pending runs/);
  store.updateRun(waiting.id, { status: "canceled" });
  assign(store, config);
  assign(store, config);
  assert.equal(registry(store.db).version, 1);
  assert.equal(store.getJob(command.id)?.profile, undefined);
  const profiled = store.getJob(initial.id)!;
  assert.equal(profiled.agent, null);
  assert.equal(launcherFor(profiled, settings), "pi-work");
  assert.equal(launcherFor({ ...profiled, agent: "pi" }, settings), "pi");
  assert.throws(() => store.deleteJob(initial.id), /Unassign/);
  assert.throws(() => store.updateJob(initial.id, { ...paused, kind: "command" }, null), /Unassign/);
  const reopened = new Store(path.join(ctx.root, "state", "pi-jobs.db"));
  try { assert.deepEqual(reopened.getJob(initial.id)?.profile, profiled.profile); }
  finally { reopened.close(); }
  assign(store, { ...config, jobs: [] });
  assert.deepEqual(store.getJob(initial.id), paused);
});

test("an assignment can exist without any project; adding a project explicitly changes its scope", t => {
  const ctx = setup();
  t.after(ctx.cleanup);
  const { store } = ctx;
  const { id } = store.createJob(ctx.jobInput({ enabled: false }), null);
  const agent = { key: "lead", name: "Lead", remit: "Investigate failures.", launcher: "pi" };
  const bare = { schemaVersion: 1, profiles: [agent], jobs: [{ jobId: id, profile: "lead" }] };
  const config = parseTeam(bare);
  assert.equal(config.jobs[0]?.product, null);
  assign(store, config);
  const general = store.getJob(id)!.profile!;
  assert.equal(general.product, null);
  assert.match(profileBrief(store.db, general), /Investigate failures/);
  assert.throws(() => parseTeam({ ...bare, jobs: [{ jobId: id, profile: "lead", product: "" }] }), /lowercase/);
  const member = { ...bare, products: [{ key: "demo", name: "Demo", brief: "Only for Demo" }], profiles: [{ ...agent, products: ["demo"] }] };
  assign(store, parseTeam(member));
  assert.equal(store.getJob(id)?.profile?.scope, general.scope);
  assert.doesNotMatch(profileBrief(store.db, general), /Only for Demo/);
  assign(store, parseTeam({ ...member, jobs: [{ jobId: id, profile: "lead", product: "demo" }] }));
  const scoped = store.getJob(id)!.profile!;
  assert.notEqual(scoped.scope, general.scope);
  assert.match(profileBrief(store.db, scoped), /Only for Demo/);
  assign(store, parseTeam({ ...member, jobs: [] }));
  assert.equal(store.getJob(id)?.profile, undefined);
});

test("worker sessions survive follow-ups but not profile, product, launcher command or assignment changes", async t => {
  const ctx = setup();
  t.after(ctx.cleanup);
  const { store, runner, root } = ctx;
  const { pi } = fakePiLauncher(root);
  const prompts = path.join(root, "prompts");
  writeFileSync(pi, readFileSync(pi, "utf8").replace("exec '", `echo "$1" >> '${prompts}'\nexec '`));
  const settings = store.getSettings();
  settings.agents["pi-work"] = { command: `${pi} fast -p {prompt}` };
  store.saveSettings(settings);
  const { id } = store.createJob(ctx.jobInput({ enabled: false }), null);
  assign(store, team(id));
  const started = runner.trigger(store.getJob(id)!, "manual");
  assert.ok("run" in started);
  const first = await waitForFinish(runner, started.run.id);
  assert.equal(first.status, "succeeded", first.error ?? "");
  assert.equal(first.agent, "pi-work");
  assert.equal(first.profileSnapshot?.profile, "lead");
  assert.match(readFileSync(prompts, "utf8"), /Build a kite[\s\S]+Responsibilities of lead/);
  assert.ok(first.sessionId);
  const follow = (run: typeof first, agent?: string) => waitForFinish(runner, runner.followUp(run, "Continue", "change", agent).id);
  const next = await follow(first);
  assert.equal(next.sessionId, first.sessionId);
  assign(store, team(id, "designer"));
  const other = await follow(next);
  assert.ok(other.sessionId);
  assert.notEqual(other.sessionId, first.sessionId);
  assign(store, team(id, "designer", "beta"));
  const beta = await follow(other);
  assert.ok(beta.sessionId);
  assert.notEqual(beta.sessionId, other.sessionId);
  settings.agents["pi-work"] = { command: `${pi} other -p {prompt}` };
  store.saveSettings(settings);
  const changed = await follow(beta);
  assert.ok(changed.sessionId);
  assert.notEqual(changed.sessionId, beta.sessionId);
  assign(store, { ...team(id), jobs: [] });
  const legacy = await follow(changed, "pi-work");
  assert.ok(legacy.sessionId);
  assert.equal(legacy.profileSnapshot, undefined);
  assert.notEqual(legacy.sessionId, changed.sessionId);
  assert.equal(store.getRun(first.id)?.profileSnapshot?.profile, "lead");
});
