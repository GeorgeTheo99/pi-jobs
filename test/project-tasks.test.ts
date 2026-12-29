import assert from "node:assert/strict";
import { test } from "node:test";
import { Store, type JobInput } from "../src/store.ts";
import { parseTeam, profileBrief, registry, resolveManualTaskJobId, reviewTeam } from "../src/team.ts";

function task(repo: string): JobInput {
  return {
    name: "Coding task", repoPath: `/projects/${repo}`, baseRef: "main", kind: "agent", agent: null,
    prompt: "Implement {{payload}}", checkCommand: `check-${repo}`, command: null, timeoutMinutes: 10,
    schedule: null, watchCommand: null, catchUp: false, retries: 0, approveRuns: true, proposeBeforeApproval: false,
    releaseInstructions: null, verifyCommand: null, autoRelease: false, pushBranch: false, enabled: false,
  };
}

function assign(store: Store, links: [number, string | null, string?][]) {
  const config = parseTeam({
    schemaVersion: 1,
    products: [{ key: "a", name: "Alpha", brief: "Alpha context" }, { key: "b", name: "Beta", brief: "Beta context" }],
    profiles: ["coder", "other"].map(key => ({ key, name: "Coder", launcher: "pi", remit: "Code", products: ["a", "b"] })),
    jobs: links.map(([jobId, product, profile = "coder"]) => ({ jobId, product, profile })),
  });
  const preview = reviewTeam(store, config);
  store.transaction(() => reviewTeam(store, config, preview.revision));
}

test("one specialist resolves by exact project and profile, preserving job settings, scopes and history", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const a = store.createJob(task("a"), null);
  const b = store.createJob(task("b"), null);
  const general = store.createJob(task("general"), null);
  const other = store.createJob(task("other"), null);
  const prior = store.createRun(a.id, "manual", "pi", null);
  store.updateRun(prior.id, { status: "succeeded" });
  assign(store, [[a.id, "a"], [b.id, "b"], [general.id, null], [other.id, "a", "other"]]);
  for (const job of [a, b, general, other]) store.updateJob(job.id, { ...job, enabled: true }, null);
  const jobs = store.listJobs();
  assert.equal(resolveManualTaskJobId(store, "coder", "a"), a.id);
  assert.equal(resolveManualTaskJobId(store, "coder", "b"), b.id);
  assert.equal(resolveManualTaskJobId(store, "other", "a"), other.id);
  assert.throws(() => resolveManualTaskJobId(store, "other", "b"), /found 0/);
  assert.equal(resolveManualTaskJobId(store, "coder", `repo:${general.id}`), general.id);
  assert.throws(() => resolveManualTaskJobId(store, "other", `repo:${general.id}`), /found 0/);
  assert.throws(() => resolveManualTaskJobId(store, "coder", `repo:${a.id}`), /found 0/);
  assert.throws(() => resolveManualTaskJobId(store, "coder", "missing"), /not assigned/);
  assert.throws(() => resolveManualTaskJobId(store, "coder", null as unknown as string), /lowercase key/);
  assert.throws(() => resolveManualTaskJobId(store, "Coder", "a"), /lowercase key/);
  const alpha = store.getJob(a.id)!;
  const beta = store.getJob(b.id)!;
  assert.notEqual(alpha.profile!.scope, beta.profile!.scope);
  assert.doesNotMatch(profileBrief(store.db, alpha.profile), /Beta context/);
  assert.equal(alpha.checkCommand, a.checkCommand);
  assert.equal(beta.repoPath, b.repoPath);
  assert.equal(registry(store.db).config.profiles[0]?.permissions, undefined);
  assert.deepEqual(store.listJobs(), jobs);
  assert.equal(store.getRun(prior.id)?.status, "succeeded");
  assert.equal(store.latestRuns().size, 1);
  assert.equal(store.latestRuns().get(a.id)?.id, prior.id);
});

test("manual task lookup fails closed on ambiguity, pause, archive and other triggers", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const a = store.createJob(task("a"), null);
  const second = store.createJob(task("another"), null);
  const feedback = store.feedbackJob(task("feedback"));
  assign(store, [[a.id, "a"], [second.id, "a"], [feedback.id, "a"]]);
  const resolve = () => resolveManualTaskJobId(store, "coder", "a");
  store.updateJob(feedback.id, { ...feedback, enabled: true }, null);
  store.updateJob(a.id, { ...a, enabled: true }, null);
  assert.throws(resolve, /found 2/);
  store.db.prepare("INSERT INTO workspaces(job_id, settings, archived) VALUES (?, '{}', 1)").run(second.id);
  assert.equal(resolve(), a.id);
  store.updateJob(a.id, a, null);
  assert.throws(resolve, /paused/);
  for (const change of [{ schedule: "0 * * * *" }, { watchCommand: "items" }, { webhook: true }]) {
    store.updateJob(a.id, { ...a, ...change, enabled: true }, change.webhook ? "fixture" : null);
    assert.throws(resolve, /found 0/);
  }
  assert.equal(store.latestRuns().size, 0);
});
