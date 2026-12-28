import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { candidate } from "../src/manager-work.ts";
import { deployFix, fixReview } from "../src/fix-releases.ts";
import { Runner } from "../src/runner.ts";
import { FAKE_AGENT, git, setup, waitForFinish } from "./helpers.ts";

async function fixture(t: TestContext, failAt = "") {
  const ctx = setup();
  const { repo, root, store } = ctx;
  const stateDir = path.join(root, "state");
  const remote = path.join(realpathSync(root), "production.git");
  mkdirSync(path.join(repo, "ui/src"), { recursive: true });
  writeFileSync(path.join(repo, "ui/src/Search.css"), ".search { min-width: 400px; }\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "Search");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "branch", "staging");
  git(repo, "clone", "--bare", "-q", repo, remote);
  git(repo, "remote", "add", "origin", remote);
  const branch = (name: string) => git(remote, "rev-parse", `refs/heads/${name}`);
  const script = "#!/bin/sh\nexit 0\n";
  const hash = createHash("sha256").update(script).digest("hex");
  const hook = path.join(remote, "hooks/post-receive");
  writeFileSync(hook, script, { mode: 0o700 });
  git(remote, "config", "server.ciRunner", hook);
  async function health(name: string) {
    const server = createServer((_, res) => {
      const revision = branch(name);
      res.end(JSON.stringify({ revision, ok: failAt !== name || revision === base }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); server.closeAllConnections(); });
    return (server.address() as AddressInfo).port;
  }
  const settings = store.getSettings();
  settings.agents.claude!.command = `${process.execPath} ${FAKE_AGENT} ui-fix {prompt}`;
  store.saveSettings(settings);
  const job = store.createJob(ctx.jobInput({ agent: "claude", approveRuns: true, checkCommand: "true",
    releaseInstructions: "Never invoke a release agent for these fixes", verifyCommand: failAt === "verify" ? "false" : "test -n \"$PI_JOBS_RELEASE_COMMIT\"" }), null);
  const target = { jobId: job.id, updatedAt: job.updatedAt, after: "2000-01-01", reviewer: "pi:fast", source: "ui/src/", repo, remote,
    runner: hook, runnerSha256: hash, hookSha256: hash, stagingPort: await health("staging"), productionPort: await health("main") };
  const file = path.join(stateDir, "fix-releases.json");
  writeFileSync(file, JSON.stringify([target]), { mode: 0o600 });
  const runner = new Runner({ store, stateDir });
  t.after(async () => { await runner.shutdown(); await ctx.cleanup(); });
  store.db.prepare("INSERT INTO settings (key, value) VALUES ('jobManager', ?)").run(JSON.stringify({ heartbeat: true, autonomous: true, generation: 1 }));
  const work = store.createRun(job.id, "webhook", "claude", "Search overflows on mobile", "awaiting_approval");
  const plan = store.createProposal(work, "claude");
  store.updateRun(plan.id, { status: "succeeded", structuredResult: { plan: "ready" }, summary: "Shrink the search field" });
  const task = candidate(store, work.id, 1);
  assert.ok(task?.decision);
  const start = () => runner.approve(work.id, "Chief of Staff", null, undefined, task.decision);
  return { runner, job, store, target, base, work, branch, hook, file, start };
}

for (const failAt of ["", "staging", "main", "verify"]) {
  test(`reviewed UI fix: ${failAt ? `fails at ${failAt} without retry` : "deploys only the exact checked commit"}`, async t => {
    const { runner, store, branch, base, work, start } = await fixture(t, failAt);
    let reviewed = "";
    runner.reviewFix = async prompt => {
      assert.match(prompt, /min-width: 0/);
      reviewed = store.getRun(work.id)!.headCommit!;
      return `FIX ${reviewed}`;
    };
    const release = waitForFinish(runner, work.id + 2);
    start();
    const done = await waitForFinish(runner, work.id);
    assert.equal(done.status, "succeeded", done.error ?? undefined);
    const result = await release;
    assert.equal(result.mode, "release");
    assert.equal(reviewed, done.headCommit);
    assert.equal(result.decision?.head, reviewed);
    assert.equal(result.status, failAt ? "failed" : "succeeded", result.error ?? undefined);
    assert.equal(branch("staging"), reviewed);
    assert.equal(branch("main"), failAt === "staging" ? base : reviewed);
    assert.equal(store.itemRuns(work.id).length, 3);
    if (failAt === "verify") assert.match(result.error!, /verify/i);
  });
}

test("review is bound to the policy, checked base, verdict, patch and fresh work", async t => {
  const { runner, store, branch, job, target, base, work, start, file, hook } = await fixture(t);
  let reviewed!: () => void;
  const review = new Promise<void>(resolve => { reviewed = resolve; });
  runner.reviewFix = async () => { reviewed(); return "FIX another-commit"; };
  start();
  const done = await waitForFinish(runner, work.id);
  await review;
  await runner.shutdown();
  assert.equal(branch("main"), base);
  assert.equal(store.itemRuns(work.id).length, 2);
  assert.match(store.getRun(work.id)!.autoReleaseNote!, /independent review/);
  for (const patch of [{ structuredResult: { verdict: "implemented" as const } }, { checkStatus: null }, { attempt: 2 },
    { followUpOf: work.id }, { commits: 2 }, { createdAt: target.after }, { baseCommit: done.headCommit }]) {
    await assert.rejects(fixReview(job, { ...done, ...patch }, target));
  }
  for (const text of ["billing", "grantPermission()", "fetch('/api/items')", "rollBack()", "migrate", "password", "security", "infrastructure", "x\n".repeat(81)]) {
    writeFileSync(path.join(target.repo, "ui/src/Search.css"), text);
    git(target.repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "change");
    const headCommit = git(target.repo, "rev-parse", "HEAD");
    await assert.rejects(fixReview(job, { ...done, headCommit }, target), /sensitivity/);
    git(target.repo, "checkout", "-q", "--detach", base);
  }
  assert.ok(runner.fixReleases.target(job));
  assert.equal(runner.fixReleases.target({ ...job, autoRelease: true }), undefined);
  assert.equal(runner.fixReleases.target({ ...job, checkCommand: null }), undefined);
  assert.equal(runner.fixReleases.target({ ...job, verifyCommand: null }), undefined);
  assert.equal(runner.fixReleases.target({ ...job, updatedAt: "newer" }), undefined);
  rmSync(file);
  assert.equal(runner.fixReleases.target(job), undefined);
  git(target.repo, "checkout", "--detach", "-q", done.headCommit!);
  await assert.rejects(deployFix(target, done.headCommit!, base, target.repo, () => {}, async () => assert.fail()), /revision changed/);
  await assert.rejects(deployFix(target, base, done.headCommit!, target.repo, () => { throw new Error("grant revoked"); },
    async () => assert.fail()), /grant revoked/);
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  await assert.rejects(deployFix(target, base, done.headCommit!, target.repo, () => {}, async () => assert.fail()), /rollback-capable/);
});
