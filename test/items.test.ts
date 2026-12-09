import assert from "node:assert/strict";
import { test } from "node:test";
import { autoReleaseBlocker, closableWork, itemView, runView } from "../src/items.ts";
import { parseVerdict, extractFailureReason, extractFixCommand } from "../src/report.ts";
import type { Job, Run } from "../src/store.ts";

const run = (overrides: Partial<Run> & { merged?: boolean }): ReturnType<typeof runView> => {
  const { merged = false, ...fields } = overrides;
  return runView(
    {
      id: 1,
      jobId: 1,
      trigger: "watch",
      status: "succeeded",
      agent: "pi",
      payload: null,
      attempt: 1,
      retryOf: null,
      notBefore: null,
      followUpOf: null,
      instructions: null,
      mode: "change",
      stage: null,
      itemId: 1,
      sessionId: null,
      requestedBy: null,
      summary: null,
      repliedAt: null,
      closedAt: null,
      branch: null,
      worktree: null,
      baseCommit: null,
      headCommit: null,
      commits: 0,
      exitCode: 0,
      checkStatus: null,
      pushedTo: null,
      stillToShip: null,
      verifiedAt: null,
      verifiedByRunId: null,
      sourceChatId: null,
      scheduledFor: null,
      caughtUp: false,
      delayedReason: null,
      awakeMs: null,
      autoReleaseNote: null,
      error: null,
      createdAt: "2026-11-22T00:00:00Z",
      startedAt: null,
      finishedAt: null,
      ...fields,
    },
    merged,
  );
};

const releasing = { releaseInstructions: "Release it", shipCommand: null } as Job;
const script = { releaseInstructions: null, shipCommand: "scripts/release.sh" } as Job;
const state = (runs: ReturnType<typeof run>[]) => itemView(runs, null).state;

test("an item's state follows its newest work", () => {
  assert.equal(state([run({ id: 4, commits: 1, summary: "HS-1: feature idea, needs the owner's decision." }), run({ id: 5, followUpOf: 4, summary: "Implemented HS-1", commits: 1 })]), "review");
  assert.equal(state([run({ status: "awaiting_approval" })]), "approval");
  assert.equal(state([run({ id: 7, status: "failed" }), run({ id: 8, retryOf: 7, status: "queued" })]), "running");
  assert.equal(state([run({ summary: "HS-1: feature idea, needs the owner's decision." })]), "decision");
  assert.equal(state([run({ commits: 1, merged: true })]), "merged");
  assert.equal(state([run({ commits: 1, closedAt: "2026-11-22T00:00:00Z" })]), "closed");
  assert.equal(state([run({ status: "canceled" })]), "closed");
  assert.equal(state([run({ status: "timed_out" })]), "failed");
  assert.equal(state([run({ summary: "Verdict: duplicate of HS-2" })]), "closed");
  assert.equal(state([run({ commits: 0 })]), "closed");
  assert.equal(state([run({ summary: "HS-1 triaged\n- **Verdict:** needs the owner's decision", commits: 1 })]), "decision", "a triage note on a branch still waits for a decision");
});

test("a failed run of a job's recurring work stops waiting once a later run of the job succeeded", () => {
  const failed = (overrides: Parameters<typeof run>[0] = {}) => run({ id: 4, itemId: 4, trigger: "schedule", mode: "command", status: "failed", ...overrides });
  const stateWhen = (runs: ReturnType<typeof run>[], succeededItem: number | null) => itemView(runs, null, succeededItem).state;
  assert.equal(stateWhen([failed()], null), "failed");
  assert.equal(stateWhen([failed()], 3), "failed", "the success came before it");
  assert.equal(stateWhen([failed()], 9), "closed", "the job works again");
  assert.equal(stateWhen([failed({ status: "timed_out", trigger: "manual" })], 9), "closed");
  assert.equal(stateWhen([failed({ trigger: "watch" })], 9), "failed", "a report's run is about that report");
  assert.equal(stateWhen([failed({ trigger: "webhook" })], 9), "failed");
  assert.equal(stateWhen([failed({ status: "succeeded", mode: "change" }), failed({ id: 5, mode: "change", followUpOf: 4 })], 9), "failed", "the owner asked for that follow-up");
  assert.equal(stateWhen([failed({ mode: "release" })], 9), "failed", "a failed release may be half out");
  assert.equal(stateWhen([failed({ mode: "change", commits: 1, checkStatus: "failed" })], 9), "failed", "it left work on a branch to look at");
});

test("closing in bulk acts on an item's newest work, and leaves items still going or ended by a release", () => {
  const closed = closableWork([run({ id: 1, status: "failed" }), run({ id: 2, followUpOf: 1, mode: "ask" })]);
  assert.equal("work" in closed && closed.work.id, 1, "a question isn't the work");
  assert.match((closableWork([run({ id: 1 }), run({ id: 2, followUpOf: 1, status: "queued" })]) as { reason: string }).reason, /in progress/);
  assert.match((closableWork([run({ status: "awaiting_approval" })]) as { reason: string }).reason, /waiting for approval/);
  assert.match((closableWork([run({ id: 1, commits: 1 }), run({ id: 2, followUpOf: 1, mode: "release", status: "failed" })]) as { reason: string }).reason, /release/);
});

test("questions don't change an item's verdict or state", () => {
  const item = itemView(
    [
      run({ id: 1, summary: "HS-1: feature idea, needs the owner's decision." }),
      run({ id: 2, followUpOf: 1, mode: "ask", summary: "It is fixed in two places." }),
      run({ id: 3, followUpOf: 2, mode: "ask", status: "failed" }),
    ],
    null,
  );
  assert.deepEqual([item.verdict, item.state], ["needs_decision", "decision"]);
  const closed = itemView([run({ id: 1, closedAt: "2026-11-22T00:00:00Z" }), run({ id: 2, followUpOf: 1, mode: "ask" })], null);
  assert.deepEqual([closed.state, closed.latestWorkId], ["closed", 1]);
});

test("releases: released once one succeeds; releasable with instructions or a script, changes and succeeded work", () => {
  const work = run({ id: 1, commits: 1, headCommit: "abc" });
  assert.equal(itemView([work], releasing).canRelease, true);
  assert.equal(itemView([work], script).canRelease, true);
  assert.equal(itemView([work], { releaseInstructions: null, shipCommand: null } as Job).canRelease, false);
  assert.equal(itemView([run({ commits: 0 })], releasing).canRelease, false);
  assert.equal(itemView([run({ commits: 1, status: "failed" })], releasing).canRelease, false);

  const failedRelease = run({ id: 2, followUpOf: 1, trigger: "manual", mode: "release", status: "failed" });
  const broken = itemView([work, failedRelease], releasing);
  assert.deepEqual([broken.state, broken.canRelease], ["failed", true], "a failed release can be released again");
  const released = itemView([work, failedRelease, run({ id: 3, followUpOf: 2, mode: "release" })], releasing);
  assert.deepEqual([released.state, released.withChangesId, released.canRelease], ["released", 1, false], "done until new work");
  const partly = itemView([work, run({ id: 2, followUpOf: 1, mode: "release", stillToShip: "Mac package: 0.5.1 lacks it" })], releasing);
  assert.deepEqual([partly.state, partly.canRelease], ["partial", false], "out, with something still to ship");
  assert.equal(itemView([work, run({ id: 2, followUpOf: 1, mode: "ship", status: "running" })], script).canRelease, false);
  // A release that pushed, then failed its verify command: on main, but still the owner's to check.
  const pushedThenFailed = itemView([run({ id: 1, commits: 1, merged: true }), run({ id: 2, followUpOf: 1, mode: "release", status: "failed" })], releasing);
  assert.equal(pushedThenFailed.state, "failed");
});

test("promotions: a staging release waits as staged; it can be promoted, or staged again, until a promotion goes out", () => {
  const promoting = { releaseInstructions: "Stage it", shipCommand: null, promoteInstructions: "Promote it" } as Job;
  const work = run({ id: 1, commits: 1, headCommit: "abc" });
  const staged = run({ id: 2, followUpOf: 1, trigger: "manual", mode: "release", stage: "staging", headCommit: "abc" });
  const waiting = itemView([work, staged], promoting);
  assert.deepEqual([waiting.state, waiting.canPromote, waiting.canRelease], ["staged", true, true]);
  assert.equal(itemView([work, staged], releasing).canPromote, false, "a job without promote instructions doesn't promote");
  const failed = itemView([work, staged, run({ id: 3, followUpOf: 2, mode: "release", stage: "production", status: "failed" })], promoting);
  assert.deepEqual([failed.state, failed.canPromote, failed.canRelease], ["failed", true, true]);
  const promoted = itemView([work, staged, run({ id: 3, followUpOf: 2, mode: "release", stage: "production" })], promoting);
  assert.deepEqual([promoted.state, promoted.canPromote, promoted.canRelease], ["released", false, false]);
  const changedSince = itemView([work, staged, run({ id: 3, followUpOf: 2, commits: 1, headCommit: "def" })], promoting);
  assert.deepEqual([changedSince.state, changedSince.canPromote, changedSince.canRelease], ["review", false, true], "new work is staged before it is promoted");
  const canceled = itemView([work, staged, run({ id: 3, followUpOf: 2, mode: "release", stage: "production", status: "canceled" })], promoting);
  assert.deepEqual([canceled.state, canceled.canPromote], ["staged", true], "a canceled promotion leaves the item staged");
  const restaging = itemView([work, staged, run({ id: 3, followUpOf: 2, mode: "release", stage: "staging", status: "failed" })], promoting);
  assert.deepEqual([restaging.state, restaging.canPromote], ["failed", false], "a failed staging release may have replaced what was staged");
});

test("a command run's output is never read as an agent's verdict", () => {
  const item = itemView([run({ id: 9, mode: "command", agent: "command", summary: "Needs your decision: disk almost full" })], null);
  assert.deepEqual([item.verdict, item.state], ["unknown", "closed"]);
});

test("verdicts read negations as not done, and real report headlines", () => {
  assert.equal(parseVerdict("**HS-E123817D: feature idea, needs the owner’s decision.**\n\n- found it"), "needs_decision");
  assert.equal(parseVerdict("**Implemented HS-E123817D and committed as `1f87d08`** — `feat: add reordering`."), "implemented");
  assert.equal(parseVerdict("Done.\n- Verdict: can't reproduce"), "cant_reproduce");
  assert.equal(parseVerdict("Summary\nVerdict: duplicate of MY-12"), "duplicate");
  assert.equal(parseVerdict("**Verdict:** not actionable"), "not_actionable");
  assert.equal(parseVerdict("Wrote the report."), "unknown");
  assert.equal(parseVerdict(null), "unknown");
  assert.equal(parseVerdict("Implemented HS-1"), "implemented");
  assert.equal(parseVerdict("Fixed on this branch"), "fixed");
  assert.equal(parseVerdict("This feature has not been implemented."), "needs_decision");
  assert.equal(parseVerdict("Verdict: could not be fixed safely"), "needs_decision");
  assert.equal(parseVerdict("Verdict: can't reproduce"), "cant_reproduce");
  assert.equal(parseVerdict("Some report\n**Verdict:** fixed on this branch"), "fixed");
  assert.equal(parseVerdict("It wasn't fixed: the cause is upstream"), "needs_decision");
  assert.equal(parseVerdict("This hasn't been implemented yet"), "needs_decision");
  assert.equal(parseVerdict("Triage note committed as abc123; needs your decision"), "needs_decision");
  assert.equal(parseVerdict("A bug in the fixed-width parser"), "unknown");
});

test("automatic releases go by the check, the verify command and the report's Verdict: line only", () => {
  const job = { checkCommand: "npm test", verifyCommand: "scripts/release-status" };
  assert.equal(autoReleaseBlocker(job, { checkStatus: "passed", summary: "Implemented it\nVerdict: implemented on this branch" }), null);
  assert.equal(autoReleaseBlocker(job, { checkStatus: "passed", summary: "Implemented it" }), "its report has no Verdict: line");
  assert.equal(autoReleaseBlocker(job, { checkStatus: "failed", summary: "Verdict: fixed" }), "its check didn't pass");
  assert.equal(autoReleaseBlocker({ checkCommand: null, verifyCommand: "true" }, { checkStatus: null, summary: "Verdict: fixed" }), "its check didn't pass");
  assert.equal(autoReleaseBlocker({ ...job, verifyCommand: null }, { checkStatus: "passed", summary: "Verdict: fixed" }), "the job has no verify command");
  assert.equal(autoReleaseBlocker(job, { checkStatus: "passed", summary: "Verdict: wasn't fixed" }), "its report's verdict is needs decision");
});

test("extractFailureReason and extractFixCommand surface real causes and copyable fixes", () => {
  const sfJson = `  [account_mapping] 39 accounts\n{\n  "results": {},\n  "failures": [["salesforce", "RuntimeError: Salesforce not authenticated — run: sf org login web --instance-url https://databricks.my.salesforce.com"]]\n}`;
  assert.match(extractFailureReason(sfJson) ?? "", /salesforce: RuntimeError: Salesforce not authenticated/);
  assert.equal(extractFixCommand(sfJson), "sf org login web --instance-url https://databricks.my.salesforce.com");

  const resticLog = `2026-11-30 15:00:00 run start\n2026-11-30 15:11:23 ERROR: restic forget failed (11): repository is already locked\nlock was created at 2026-11-27`;
  assert.equal(extractFailureReason(resticLog), "ERROR: restic forget failed (11): repository is already locked");

  const payloadFix = JSON.stringify({ title: "Databricks login expired", fix: "databricks auth login -p gcp-fe-shared" });
  assert.equal(extractFixCommand("Verdict: needs your decision", payloadFix), "databricks auth login -p gcp-fe-shared");

  // runView upgrades legacy generic command exit error to the extracted failureSummary.
  const view = run({ mode: "command", status: "failed", error: "The command exited with code 1", summary: sfJson });
  assert.match(view.failureSummary ?? "", /salesforce: RuntimeError: Salesforce not authenticated/);
  assert.equal(view.fixCommand, "sf org login web --instance-url https://databricks.my.salesforce.com");

  const nodeTestLog = [
    "✖ failing tests:",
    "",
    "test at tests/websearch_mcp_client.test.mts:369:1",
    "✖ unsafe or missing broker key files fail closed before fetch (0.807583ms)",
    "  AssertionError [ERR_ASSERTION]: The input did not match the regular expression /bearer-token/. Input:",
    "  'Unexpected end of JSON input'",
    "      at rejected (file:///tmp/tests/websearch_mcp_client.test.mts:378:11) {",
    "    code: 'ERR_ASSERTION',",
    "    diff: 'simple'",
    "  }",
  ].join("\n");
  assert.equal(
    extractFailureReason(nodeTestLog),
    "AssertionError [ERR_ASSERTION]: The input did not match the regular expression /bearer-token/. Input:",
  );

  const pytestLog = [
    "FAILED tests/test_pi_shared_update.py::test_generated_regen_paths_are_absolute",
    "1 failed, 535 passed in 12.4s",
  ].join("\n");
  assert.equal(
    extractFailureReason(pytestLog),
    "FAILED tests/test_pi_shared_update.py::test_generated_regen_paths_are_absolute",
  );

  // When a run's check command failed, fixCommand must not scrape unrelated `run ...` prose from the agent's report.
  const checkFailed = run({
    status: "failed",
    checkStatus: "failed",
    error: "The check command failed: AssertionError [ERR_ASSERTION]: expected 0644",
    summary: "All done.\nVerdict: fixed (run npm publish later if needed)",
  });
  assert.equal(checkFailed.fixCommand, null);
});
