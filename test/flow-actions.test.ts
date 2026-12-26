import assert from "node:assert/strict";
import { test } from "node:test";
import { flowUsage } from "../shared/flow-usage.ts";
import { parseJobFlow, parseFlowReport, FLOW_LIMITS } from "../shared/job-flow.ts";
import { applyAction, planAction } from "../src/actions.ts";
import { setup } from "./helpers.ts";

const steps = [
  { id: "find", label: " Diagnose ", next: [{ to: "fix" }] },
  { id: "fix", label: "Fix", next: [{ to: "find", when: "broken" }, { to: "report", when: "fixed" }] },
  { id: "report", label: "Report" },
];
const flow = parseJobFlow({ steps })!;

test("flow graphs have stable IDs, named branches, reachable steps and an exit from every loop", () => {
  assert.deepEqual(flow.steps[0], { id: "find", label: "Diagnose", instruction: "", next: [{ to: "fix", when: "" }] });
  assert.equal(parseJobFlow(null), null);
  const end = { id: "last", label: "Finish" };
  for (const bad of [
    {}, { steps: [] }, { steps, autoRelease: true }, { steps: [end, end] }, { steps: [...steps, end] },
    { steps: [{ ...end, id: "1bad" }] }, { steps: [{ ...end, label: "bad\nlabel" }] },
    { steps: [{ ...end, instruction: "x".repeat(FLOW_LIMITS.instruction + 1) }] },
    { steps: [{ ...end, next: [{ to: "unknown" }] }] }, { steps: [{ ...end, next: [{ to: end.id }] }] },
    { steps: [{ ...end, next: [{ to: "find" }, { to: "report" }] }, ...steps] },
    { steps: [{ ...end, next: [{ to: "find", when: "a" }, { to: "find", when: "b" }] }, ...steps] },
    { steps: [...steps, ...steps.map((s) => ({ ...s, id: `copy_${s.id}` }))] },
    { steps: Array.from({ length: 25 }, (_, i) => ({ id: `n${i}`, label: "Step" })) },
  ]) assert.throws(() => parseJobFlow(bad));
  assert.throws(() => parseJobFlow({ steps: [
    { id: "start", label: "Start", next: [{ to: "last", when: "done" }, { to: "retry", when: "broken" }] },
    { id: "retry", label: "Retry", next: [{ to: "retry" }] }, end,
  ] }), /path to a final step/);
});

test("reports can depart from the graph but cannot invent IDs, override outcomes or partially count a corrupt path", () => {
  for (const invalid of [null, [], { path: [] }, { path: [1] }, { path: ["find", "unknown"] }, { path: ["find"], verdict: "fixed" },
    { path: Array(101).fill("fix") }, { path: ["find"], note: "x".repeat(801) }]) assert.equal(parseFlowReport(invalid, flow), null);
  const usage = flowUsage(flow, [
    { path: ["find", "fix", "find", "fix", "report"] },
    { path: ["find", "report"] }, { path: ["fix"] },
  ]);
  assert.equal(usage.reported, 3);
  assert.equal(usage.revisited, 1);
  assert.equal(usage.departed, 2);
  assert.deepEqual(usage.steps[0], { id: "find", runs: 2, visits: 3, starts: 2, ends: 0, paths: [
    { to: "fix", count: 2, detour: false }, { to: "report", count: 1, detour: true },
  ] });
  assert.equal(usage.steps[1]!.ends, 1);
  for (const step of usage.steps) assert.equal(step.ends + step.paths.reduce((n, edge) => n + edge.count, 0), step.visits);
});

test("flow edits are individual review cards, never accepted with stale, invalid or no-op settings", async (t) => {
  const { jobInput, store, cleanup } = setup();
  t.after(cleanup);
  const job = store.createJob(jobInput({ flow }), null);
  const change = (value: unknown) => planAction({ type: "update_job", jobId: job.id, changes: { flow: value } }, store);
  assert.equal(change({ steps }).status, "invalid");
  assert.equal(change({ steps: [] }).status, "invalid");
  const clear = change(null);
  assert.equal(clear.risky, true);
  assert.deepEqual(clear.changes, [{ field: "flow", before: flow, after: null }]);
  store.updateJob(job.id, { ...job, prompt: "Different task" }, null);
  const result = await applyAction(clear, store, async () => assert.fail("must not apply"));
  assert.match(result.action.error!, /changed since/);
});
