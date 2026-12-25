import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createApp } from "../src/app.ts";
import { ChatRunner } from "../src/chat.ts";
import { autoReleaseBlocker } from "../src/items.ts";
import { resolve } from "../src/resolution.ts";
import { Scheduler } from "../src/scheduler.ts";
import { git, setup, waitForFinish } from "./helpers.ts";

const execFileP = promisify(execFile);

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");

test("check timeouts preserve committed agent work, record phases, and never trigger a from-scratch retry", async (t) => {
  // Long enough for the check's shell to start and print on a busy machine.
  const ctx = setup({ checkTimeoutMs: 2_000 });
  t.after(ctx.cleanup);
  ctx.useFakeAgent("edit");

  const job = ctx.store.createJob(
    ctx.jobInput({
      name: "Hung check",
      retries: 2,
      timeoutMinutes: 5,
      checkCommand: "echo 'Starting apple_release_skill.test.mjs' >&2; sleep 10",
    }),
    null,
  );
  const triggered = ctx.runner.trigger(job, "manual");
  assert.ok("run" in triggered);
  const run = await waitForFinish(ctx.runner, triggered.run.id);

  assert.equal(run.status, "failed");
  assert.equal(run.checkStatus, "failed");
  assert.equal(run.failureKind, "check");
  assert.equal(run.commits, 1, "agent work was checkpoint-committed before check started");
  assert.match(git(ctx.repo, "show", `${run.branch}:agent-output.txt`), /^Do the thing/);
  assert.match(run.error ?? "", /The check command timed out after 5 min: Starting apple_release_skill\.test\.mjs/);
  assert.equal(ctx.store.listRuns({ jobId: job.id }).length, 1, "never wipes work with a full agent retry");
  assert.deepEqual(
    run.phases?.map((p) => [p.name, p.status]),
    [
      ["agent", "succeeded"],
      ["checkpoint", "succeeded"],
      ["check", "timed_out"],
      ["check", "timed_out"],
    ],
    "the same commit is checked once more, and only once",
  );
  assert.match(resolve(ctx.store, run)!.automatic, /ran the check a second time/);
});

test("a check that only timed out runs again on the same commit; a pass then waits for review", async (t) => {
  const ctx = setup();
  t.after(ctx.cleanup);
  ctx.useFakeAgent("edit");
  const calls = path.join(ctx.root, "checks.txt");
  const check = async (name: string, failure: string) => {
    writeFileSync(calls, "");
    // Fails on its first call only.
    const checkCommand = `git rev-parse HEAD >> '${calls}'; [ $(wc -l < '${calls}') -gt 1 ] || { echo '${failure}'; exit 1; }`;
    const started = ctx.runner.trigger(ctx.store.createJob(ctx.jobInput({ name, checkCommand }), null), "manual");
    assert.ok("run" in started);
    return { run: await waitForFinish(ctx.runner, started.run.id), commits: readFileSync(calls, "utf8").trim().split("\n") };
  };

  const slow = await check("Slow", "FAILED tests/test_a.py::test_x - TimeoutError");
  assert.equal(slow.run.status, "succeeded");
  assert.equal(slow.run.checkStatus, "passed");
  assert.deepEqual(slow.commits, [slow.run.headCommit, slow.run.headCommit]);
  assert.equal(slow.run.autoReleaseNote, "The check timed out at first and passed on the second try");
  assert.equal(
    autoReleaseBlocker({ checkCommand: "x", verifyCommand: "x" }, { ...slow.run, summary: "Verdict: fixed" }),
    "its check timed out at first and passed on the second try",
  );

  const wrong = await check("Wrong", "FAILED tests/test_a.py::test_x - AssertionError: 1 != 2");
  assert.equal(wrong.run.status, "failed");
  assert.equal(wrong.commits.length, 1, "a real failure isn't checked again");
});

test("canceling while a check waits to run again stops the run", async (t) => {
  const ctx = setup({ checkRetryDelayMs: 60_000 });
  t.after(ctx.cleanup);
  ctx.useFakeAgent("edit");
  const job = ctx.store.createJob(ctx.jobInput({ checkCommand: "echo 'FAILED tests/test_a.py::test_x - TimeoutError'; exit 1" }), null);
  const started = ctx.runner.trigger(job, "manual");
  assert.ok("run" in started);
  const finished = waitForFinish(ctx.runner, started.run.id);
  while (!ctx.store.getRun(started.run.id)!.phases?.some((phase) => phase.name === "check" && phase.status === "failed")) await delay(20);
  await delay(50);
  ctx.runner.cancel(started.run.id);
  const run = await finished;
  assert.equal(run.status, "canceled");
  assert.equal(run.phases?.filter((phase) => phase.name === "check").length, 1);
});

test("auth failures and setupCommand failures fail fast without burning retries", async (t) => {
  const ctx = setup();
  t.after(ctx.cleanup);

  const loginAgent = path.join(ctx.root, "not-logged-in.sh");
  writeFileSync(loginAgent, "#!/bin/sh\necho 'Not logged in · Please run /login'\nexit 1\n", { mode: 0o755 });
  const settings = ctx.store.getSettings();
  settings.agents.pi!.command = `${loginAgent} {prompt}`;
  ctx.store.saveSettings(settings);

  const authJob = ctx.store.createJob(ctx.jobInput({ name: "Auth fail", retries: 2 }), null);
  const triggered = ctx.runner.trigger(authJob, "manual");
  assert.ok("run" in triggered);
  const authRun = await waitForFinish(ctx.runner, triggered.run.id);
  assert.equal(authRun.status, "failed");
  assert.equal(authRun.failureKind, "auth");
  assert.equal(ctx.store.listRuns({ jobId: authJob.id }).length, 1, "auth failure is not retried");

  // Now verify setupCommand runs before the agent and stops cleanly on failure.
  ctx.useFakeAgent("edit");
  const badSetup = ctx.store.createJob(
    ctx.jobInput({
      name: "Bad setup",
      retries: 2,
      setupCommand: "echo 'ERROR: lockfile missing' >&2; exit 2",
    }),
    null,
  );
  const setupTrig = ctx.runner.trigger(badSetup, "manual");
  assert.ok("run" in setupTrig);
  const setupRun = await waitForFinish(ctx.runner, setupTrig.run.id);
  assert.equal(setupRun.status, "failed");
  assert.equal(setupRun.failureKind, "config");
  assert.match(setupRun.error ?? "", /The setup command failed: ERROR: lockfile missing/);
  assert.equal(ctx.store.listRuns({ jobId: badSetup.id }).length, 1);
  assert.deepEqual(setupRun.phases?.map((p) => [p.name, p.status]), [["setup", "failed"]]);
});

test("structured $PI_JOBS_RESULT_FILE drives verdicts, autoRelease, and release outcomes without prose scraping", async (t) => {
  const ctx = setup();
  t.after(ctx.cleanup);

  const remote = path.join(ctx.root, "remote.git");
  spawnSync("git", ["init", "-q", "--bare", remote]);
  git(ctx.repo, "remote", "add", "origin", remote);
  git(ctx.repo, "push", "-q", "origin", "main");

  const structuredAgent = path.join(ctx.root, "structured-agent.mjs");
  writeFileSync(
    structuredAgent,
    [
      'import { writeFileSync } from "node:fs";',
      'import { execFileSync } from "node:child_process";',
      'const prompt = process.argv[2] ?? "";',
      'if (process.env.PI_JOBS_RELEASE_COMMIT) {',
      '  execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"]);',
      '  // Even with misleading prose, structured released:true + stillToShip wins.',
      '  console.log("Not released: prose mention that would have confused a regex");',
      '  writeFileSync(process.env.PI_JOBS_RESULT_FILE, JSON.stringify({ released: true, headline: "Shipped cleanly", stillToShip: ["Mac DMG 0.6.0"] }));',
      '} else {',
      '  writeFileSync("feature.txt", "ready\\n");',
      '  // No Verdict: line in prose at all — structured result provides verdict + headline.',
      '  console.log("Updated the SDK pin and verified thecheck env:", process.env.PI_JOBS_CHECK_COMMAND);',
      '  writeFileSync(process.env.PI_JOBS_RESULT_FILE, JSON.stringify({ verdict: "fixed", headline: "Structured headline: SDK updated" }));',
      '}',
    ].join("\n"),
  );
  chmodSync(structuredAgent, 0o755);
  const settings = ctx.store.getSettings();
  settings.agents.pi!.command = `${process.execPath} ${structuredAgent} {prompt}`;
  ctx.store.saveSettings(settings);

  const job = ctx.store.createJob(
    ctx.jobInput({
      name: "Structured flow",
      setupCommand: "mkdir -p .setup-ok",
      checkCommand: "test -d .setup-ok && test -f feature.txt",
      releaseInstructions: 'Run eval "$PI_JOBS_CHECK_COMMAND" if needed and push origin main',
      verifyCommand: 'git merge-base --is-ancestor "$PI_JOBS_RELEASE_COMMIT" origin/main',
      autoRelease: true,
    }),
    null,
  );

  const relFinished = new Promise<number>((resolve) => {
    ctx.runner.on("finished", (r) => {
      if (r.mode === "release") resolve(r.id);
    });
  });
  const triggered = ctx.runner.trigger(job, "manual");
  assert.ok("run" in triggered);
  const workRun = await waitForFinish(ctx.runner, triggered.run.id);
  assert.equal(workRun.status, "succeeded", workRun.error ?? "");
  assert.equal(workRun.structuredResult?.verdict, "fixed");
  assert.equal(workRun.structuredResult?.headline, "Structured headline: SDK updated");

  const releaseId = await relFinished;
  const relRun = ctx.store.getRun(releaseId)!;
  assert.equal(relRun.status, "succeeded", relRun.error ?? "");
  assert.equal(relRun.stillToShip, "Mac DMG 0.6.0");
});

test("watches retry transient blips, skip Node.js crash footers in errors, and persist watch history", async (t) => {
  const ctx = setup({ watchRetries: 1, watchRetryDelayMs: 0 });
  t.after(ctx.cleanup);
  ctx.useFakeAgent("noop");

  // 1. Transient failure on attempt 1 recovers on attempt 2 without marking the job failed.
  const marker = path.join(ctx.root, "watch-attempt");
  const flakyScript = path.join(ctx.root, "flaky-watch.sh");
  writeFileSync(
    flakyScript,
    [
      "#!/bin/sh",
      `if [ ! -f '${marker}' ]; then`,
      `  touch '${marker}'`,
      "  printf 'Error: App Store Connect HTTP 503\\n    at client (file:///app/feed.mjs:10:5)\\n\\nNode.js v26.14.0\\n' >&2",
      "  exit 1",
      "fi",
      `echo '{"id":"ok-1","title":"Recovered"}'`,
    ].join("\n"),
    { mode: 0o755 },
  );
  const flakyJob = ctx.store.createJob(ctx.jobInput({ name: "Flaky watch", watchCommand: flakyScript, approveRuns: true }), null);
  const recovered = await ctx.runner.watch(flakyJob);
  assert.equal(recovered.error, null);
  assert.equal(recovered.attempts, 2);
  assert.equal(recovered.runs.length, 1);
  assert.equal(ctx.store.getJob(flakyJob.id)!.watchError, null);
  assert.equal(ctx.store.getJob(flakyJob.id)!.watchFailures, 0);

  // 2. Persistent Node crash extracts the real Error line (never "Node.js v26.14.0") and stores full stderr in watch_runs.
  const crashScript = path.join(ctx.root, "crash-watch.sh");
  writeFileSync(
    crashScript,
    [
      "#!/bin/sh",
      "cat >&2 <<'EOF'",
      "file:///Users/me/scripts/testflight-feedback.mjs:88",
      "    throw new Error('App Store Connect answered 503 for betaFeedback');",
      "          ^",
      "",
      "Error: App Store Connect answered 503 for betaFeedback",
      "    at client (file:///Users/me/scripts/testflight-feedback.mjs:88:11)",
      "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
      "",
      "Node.js v26.14.0",
      "EOF",
      "exit 1",
    ].join("\n"),
    { mode: 0o755 },
  );
  const brokenJob = ctx.store.createJob(ctx.jobInput({ name: "Broken watch", watchCommand: crashScript }), null);
  const failed = await ctx.runner.watch(brokenJob);
  assert.match(failed.error ?? "", /Error: App Store Connect answered 503 for betaFeedback/);
  assert.doesNotMatch(failed.error ?? "", /Node\.js v26/);
  const watchHistory = ctx.store.listWatchRuns(brokenJob.id);
  assert.equal(watchHistory.length, 1);
  assert.equal(watchHistory[0]!.status, "failed");
  assert.equal(watchHistory[0]!.attempts, 2);
  assert.match(watchHistory[0]!.stderr ?? "", /testflight-feedback\.mjs:88/);
  assert.ok(existsSync(ctx.runner.watchLogPath(brokenJob.id)));
});

test("HTTP API & CLI: payload run guard, preflight drift/baseline detection, doctor, and CLI release resolution", async (t) => {
  const ctx = setup();
  const stateDir = path.join(ctx.root, "state");
  const scheduler = new Scheduler(() => undefined);
  const chats = new ChatRunner({ store: ctx.store, stateDir, repos: ctx.runner.repos, piModels: ctx.runner.piModels });
  const app = createApp({
    config: { host: "127.0.0.1", port: 0, stateDir, uiDir: path.join(ctx.root, "ui"), allowedHosts: ["127.0.0.1", "localhost"], repoRoots: [ctx.root] },
    store: ctx.store,
    runner: ctx.runner,
    scheduler,
    chats,
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    scheduler.stop();
    await chats.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await ctx.cleanup();
  });

  const remote = path.join(ctx.root, "remote.git");
  spawnSync("git", ["init", "-q", "--bare", remote]);
  git(ctx.repo, "remote", "add", "origin", remote);
  git(ctx.repo, "push", "-q", "origin", "main");
  ctx.useFakeAgent("rebase-release");

  const { secret } = ctx.store.createToken("cli-test");
  const cliHome = path.join(ctx.root, "cli-home");
  mkdirSync(path.join(cliHome, ".config", "pi-jobs"), { recursive: true });
  writeFileSync(
    path.join(cliHome, ".config", "pi-jobs", "client.json"),
    JSON.stringify({ url: `http://127.0.0.1:${port}`, token: secret }),
    { mode: 0o600 },
  );
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PI_JOBS_")));
  const runCli = async (...args: string[]): Promise<{ status: number; stdout: string; stderr: string }> => {
    try {
      const { stdout, stderr } = await execFileP(process.execPath, [CLI, ...args], {
        env: { ...cleanEnv, HOME: cliHome },
      });
      return { status: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { status: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  };

  // Create a watch + {{payload}} job with an oversized inline prompt via CLI.
  const bloatedPrompt = `Upgrade {{payload}}\n\n${"Detailed repo runbook step that belongs in AGENTS.md. ".repeat(60)}`;
  const jobSpec = {
    name: "Sync SDK",
    repoPath: ctx.repo,
    baseRef: "main",
    prompt: bloatedPrompt,
    watchCommand: `echo '{"id":"v1.6.0","title":"Upgrade to 1.6.0"}'`,
    checkCommand: "npm test || true",
    releaseInstructions: 'Rebase onto origin/main, run eval "$PI_JOBS_CHECK_COMMAND", and push origin HEAD:main',
    verifyCommand: 'git merge-base --is-ancestor "$PI_JOBS_RELEASE_COMMIT" origin/main',
  };
  const specFile = path.join(ctx.root, "job.json");
  writeFileSync(specFile, JSON.stringify(jobSpec));
  const createdRes = await runCli("job", "create", "--file", specFile, "--json");
  assert.equal(createdRes.status, 0, createdRes.stderr);
  const createdJob = JSON.parse(createdRes.stdout) as { id: number; warnings: string[] };
  assert.equal(createdJob.warnings.length, 1);
  assert.match(createdJob.warnings[0]!, /AGENTS\.md|keeping the job brief/);

  // Empty-payload manual run on a watch/{{payload}} job is refused with 409 unless payload or --allow-empty-payload is passed.
  const emptyRun = await runCli("job", "run", String(createdJob.id));
  assert.equal(emptyRun.status, 1);
  assert.match(emptyRun.stderr, /watch command/i);

  // Preflight dry-runs the watch without marking items seen and surfaces the oversized-prompt warning.
  const preflightRes = await runCli("job", "preflight", String(createdJob.id), "--json");
  assert.equal(preflightRes.status, 0, preflightRes.stderr);
  const preflight = JSON.parse(preflightRes.stdout) as { ok: boolean; warnings: string[]; steps: { name: string; status: string; meta?: { newItems?: number } }[] };
  assert.equal(preflight.ok, true);
  assert.match(preflight.warnings[0] ?? "", /AGENTS\.md|keeping the job brief/);
  assert.equal(preflight.steps.find((s) => s.name === "watch")?.meta?.newItems, 1);
  assert.equal(ctx.store.seenItems(createdJob.id, ["v1.6.0"]).size, 0, "preflight dry-run never marks items seen");

  // Trigger watch via CLI to produce an item with 1 commit, then trim prompt via CLI and release --wait!
  ctx.useFakeAgent("edit");
  const watchTrig = await runCli("job", "watch", String(createdJob.id), "--json");
  assert.equal(watchTrig.status, 0, watchTrig.stderr);
  const startedRunId = (JSON.parse(watchTrig.stdout) as { runs: { id: number }[] }).runs[0]!.id;
  assert.equal((await runCli("run", "wait", String(startedRunId))).status, 0);

  // Trim the prompt via `pi-jobs job update`, verify warning disappears, and release with `--wait`.
  const updateRes = await runCli(
    "job",
    "update",
    String(createdJob.id),
    "--prompt",
    "Upgrade {{payload}} following AGENTS.md.",
    "--json",
  );
  assert.equal(updateRes.status, 0, updateRes.stderr);
  assert.deepEqual((JSON.parse(updateRes.stdout) as { warnings: string[] }).warnings, []);

  // Read-only local CLI inspection works inside Chat/Run subprocesses (PI_JOBS_RUN_ID set, no token) and blocks mutations.
  const tokenlessHome = path.join(ctx.root, "tokenless-home");
  mkdirSync(tokenlessHome, { recursive: true });
  const runReadOnlyCli = async (...args: string[]): Promise<{ status: number; stdout: string; stderr: string }> => {
    try {
      const { stdout, stderr } = await execFileP(process.execPath, [CLI, ...args], {
        env: { ...cleanEnv, HOME: tokenlessHome, PI_JOBS_RUN_ID: "chat-turn-1", PI_JOBS_STATE_DIR: stateDir },
      });
      return { status: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { status: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  };
  const roJob = await runReadOnlyCli("job", "get", String(createdJob.id), "--json");
  assert.equal(roJob.status, 0, roJob.stderr);
  assert.equal((JSON.parse(roJob.stdout) as { prompt: string }).prompt, "Upgrade {{payload}} following AGENTS.md.");
  const roLog = await runReadOnlyCli("run", "log", String(startedRunId));
  assert.equal(roLog.status, 0, roLog.stderr);
  assert.match(roLog.stdout, /fake agent/);
  const roBlocked = await runReadOnlyCli("job", "run", String(createdJob.id), "--allow-empty-payload");
  assert.equal(roBlocked.status, 1);
  assert.match(roBlocked.stderr, /read-only|pi-jobs-actions/i);

  ctx.useFakeAgent("rebase-release");
  const relRes = await runCli("run", "release", String(startedRunId), "--wait", "--json");
  assert.equal(relRes.status, 0, relRes.stderr);
  assert.equal((JSON.parse(relRes.stdout) as { status: string }).status, "succeeded");

  const docRes = await runCli("doctor", "--json");
  assert.equal(docRes.status, 0, docRes.stderr || docRes.stdout);
  assert.equal((JSON.parse(docRes.stdout) as { ok: boolean; failedWaitingItems: number }).failedWaitingItems, 0);
});
