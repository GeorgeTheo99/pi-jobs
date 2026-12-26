import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { flowGuide, parseJobFlow } from "../shared/job-flow.ts";
import { Wakefulness } from "../src/awake.ts";
import { buildPrompt } from "../src/prompt.ts";
import { parseStructuredResult } from "../src/result.ts";
import { setup, waitForFinish } from "./helpers.ts";

const flow = parseJobFlow({ steps: [
  { id: "diagnose", label: "Diagnose", next: [{ to: "fix" }] },
  { id: "fix", label: "Fix", next: [{ to: "diagnose", when: "still broken" }, { to: "report", when: "fixed" }] },
  { id: "report", label: "Report" },
] })!;
const flowReport = { path: ["diagnose", "fix", "diagnose", "fix", "report"], note: "Verdict: fixed" };

test("the approach supplements the brief and never displaces owner messages, read-only modes or release rules", (t) => {
  const { store, cleanup, jobInput } = setup();
  t.after(cleanup);
  const job = store.createJob(jobInput({ flow, releaseInstructions: "Ship it" }), null);
  const run = store.createRun(job.id, "manual", "pi", null);
  const approved = { ...run, instructions: "Only the parser", flowSnapshot: flow };
  const prompt = buildPrompt({ ...job, flow: null }, approved, "branch", "abcd");
  assert.ok(prompt.startsWith(`Owner's note when approving:\nOnly the parser\n\n${job.prompt}\n\n${flowGuide(flow)}`));
  assert.match(prompt, /Hard limits: never push main/);
  assert.match(prompt, /flowReport/);
  const follow = store.createFollowUp(run, "pi", "Why this change?", "change");
  for (const resumed of [false, true]) {
    const next = buildPrompt(job, follow, "branch", "abcd", { run, output: "Earlier" }, { resumed });
    assert.ok(next.startsWith(follow.instructions!));
    assert.ok(next.includes(flowGuide(flow)));
    assert.match(next, /only asks a question/);
  }
  for (const mode of ["ask", "propose", "release", "command"] as const) {
    const prompt = buildPrompt(job, { ...follow, mode }, "branch", "abcd", { run, output: "Earlier" });
    assert.doesNotMatch(prompt, /Suggested approach|flowReport/);
  }
  assert.doesNotMatch(buildPrompt({ ...job, flow: null }, run, "branch", "abcd"), /Suggested approach|flowReport/);
});

test("a bad or unsolicited path cannot discard a valid verdict", () => {
  const outcome = { verdict: "needs_decision", headline: "Choose a fix" };
  const raw = JSON.stringify({ ...outcome, flowReport });
  assert.deepEqual(parseStructuredResult(raw, flow), { ...outcome, flowReport });
  assert.deepEqual(parseStructuredResult(raw), outcome);
  assert.deepEqual(parseStructuredResult(raw, null), outcome);
  assert.deepEqual(parseStructuredResult(JSON.stringify({ ...outcome, flowReport: { path: ["fix", "invented"] } }), flow), outcome);
});

function fixture(t: TestContext) {
  const ctx = setup({ wakefulness: new Wakefulness({ settleMs: 0 }) });
  t.after(ctx.cleanup);
  const script = path.join(ctx.root, "agent.mjs");
  const output = path.join(ctx.root, "prompt");
  const settings = ctx.store.getSettings();
  settings.agents.pi!.command = `${process.execPath} ${script} {prompt}`;
  ctx.store.saveSettings(settings);
  const respond = (result: object, edit = false) => writeFileSync(script, `
    import {writeFileSync} from 'node:fs';
    writeFileSync(${JSON.stringify(output)}, process.argv[2]);
    if (${edit}) writeFileSync('fix.txt', process.argv[2]);
    writeFileSync(process.env.PI_JOBS_RESULT_FILE, JSON.stringify(${JSON.stringify(result)}));
  `);
  return { ...ctx, respond, prompt: () => readFileSync(output, "utf8"), finish: (id: number) => waitForFinish(ctx.runner, id) };
}

test("only work receives a snapshot; follow-ups use the new graph without relabelling the old path", async (t) => {
  const { store, jobInput, runner, respond, prompt, finish } = fixture(t);
  const job = store.createJob(jobInput({ flow, approveRuns: true, proposeBeforeApproval: true }), null);
  respond({ plan: "ready", flowReport });
  const result = runner.trigger(job, "watch", "{}");
  assert.ok("run" in result);
  const proposal = await finish(store.itemRuns(result.run.itemId).find((r) => r.mode === "propose")!.id);
  assert.equal(proposal.flowSnapshot, null);
  assert.deepEqual(proposal.structuredResult, { plan: "ready" });
  assert.doesNotMatch(prompt(), /Suggested approach|flowReport/);
  respond({ verdict: "fixed", flowReport }, true);
  const work = await finish(runner.approve(result.run.id, "owner", "Keep it small")!.id);
  assert.equal(work.status, "succeeded", work.error ?? "");
  assert.deepEqual(work.flowSnapshot, flow);
  assert.deepEqual(work.structuredResult?.flowReport, flowReport);
  assert.ok(prompt().includes(flowGuide(flow)));
  const changed = parseJobFlow({ steps: [{ id: "new", label: "Review" }] });
  store.updateJob(job.id, { ...job, flow: changed }, null);
  const follow = await finish(runner.followUp(work, "Refine it", "change").id);
  assert.deepEqual(follow.flowSnapshot, changed);
  assert.deepEqual(follow.structuredResult, { verdict: "fixed" });
  assert.deepEqual(store.getRun(work.id)?.flowSnapshot, flow);
});

for (const check of ["true", "false"]) test(`a complete path cannot bypass checks or release decisions (check: ${check})`, async (t) => {
  const { store, jobInput, runner, respond, finish } = fixture(t);
  const job = store.createJob(jobInput({ flow, checkCommand: check, verifyCommand: "true", releaseInstructions: "Ship", autoRelease: true }), null);
  respond({ verdict: check === "true" ? "needs_decision" : "fixed", flowReport }, true);
  const trigger = runner.trigger(job, "manual");
  assert.ok("run" in trigger);
  const done = await finish(trigger.run.id);
  assert.deepEqual(done.structuredResult?.flowReport, flowReport);
  assert.equal(done.checkStatus, check === "true" ? "passed" : "failed");
  assert.equal(done.status, check === "true" ? "succeeded" : "failed");
  assert.equal(store.itemRuns(done.id).some((run) => run.mode === "release"), false);
  if (check === "true") assert.match(store.getRun(done.id)?.autoReleaseNote ?? "", /needs decision/);
});
