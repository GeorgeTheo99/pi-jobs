import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseJobFlow } from "../shared/job-flow.ts";
import { flowHistory } from "../src/flow-history.ts";
import { HttpError } from "../src/http.ts";
import { Store } from "../src/store.ts";
import { checkJobUpdate, validateJob } from "../src/validate.ts";
import { saveWorkspace, workspaceView } from "../src/workspace.ts";
import { setup } from "./helpers.ts";

const steps = [{ id: "inspect", label: "Inspect", next: [{ to: "done" }] }, { id: "done", label: "Report" }];
const flow = parseJobFlow({ steps })!;

test("existing rows migrate with no flow and snapshots survive re-opening and clearing the job", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-flow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "legacy.db");
  const legacy = new Store(file);
  legacy.db.exec("ALTER TABLE jobs DROP COLUMN flow; ALTER TABLE runs DROP COLUMN flow_snapshot");
  legacy.close();
  const store = new Store(file);
  const ctx = setup();
  t.after(ctx.cleanup);
  const job = store.createJob(ctx.jobInput(), null);
  assert.equal(job.flow, null);
  const run = store.createRun(job.id, "watch", "pi", null, "awaiting_approval");
  assert.equal(run.flowSnapshot, null);
  store.updateJob(job.id, { ...job, flow }, null);
  store.updateRun(run.id, { status: "running", flowSnapshot: flow });
  store.updateRun(run.id, { status: "succeeded", structuredResult: { verdict: "fixed", flowReport: { path: ["inspect", "done"] } } });
  store.close();
  const reopened = new Store(file);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.getJob(job.id)?.flow, flow);
  reopened.updateJob(job.id, { ...job, flow: null }, null);
  assert.deepEqual(reopened.getRun(run.id)?.flowSnapshot, flow);
  assert.deepEqual(reopened.getRun(run.id)?.structuredResult?.flowReport?.path, ["inspect", "done"]);
  reopened.db.exec("UPDATE jobs SET flow='{bad'; UPDATE runs SET flow_snapshot='{}'");
  assert.equal(reopened.listJobs()[0]?.flow, null);
  assert.equal(reopened.getRun(run.id)?.flowSnapshot, null);
  assert.deepEqual(reopened.getRun(run.id)?.structuredResult, { verdict: "fixed" });
});

test("updates preserve omitted flows, reject command jobs and require workspace review for changes only", async (t) => {
  const { root, store, jobInput, cleanup } = setup();
  t.after(cleanup);
  const settings = store.getSettings();
  const job = store.createJob(jobInput({ flow }), null);
  const state = path.join(root, "state");
  const { revision } = workspaceView(store, state, job);
  saveWorkspace(store, state, job, { revision, enabled: true });
  for (const patch of [{ name: "New name" }, { flow: { steps } }]) {
    const input = await validateJob(patch, settings, job);
    assert.deepEqual(input.flow, flow);
    checkJobUpdate(store, job, input);
  }
  for (const value of [null, { steps: [{ id: "new", label: "Another task" }] }]) {
    const input = await validateJob({ flow: value }, settings, job);
    assert.throws(() => checkJobUpdate(store, job, input), /reviewWorkspace/);
    checkJobUpdate(store, job, input, true);
  }
  const command = store.createJob(jobInput({ kind: "command", command: "true", prompt: "" }), null);
  await assert.rejects(validateJob({ flow }, settings, command), (e: unknown) => e instanceof HttpError && !!e.fields?.flow);
});

test("history uses only completed reports for the exact flow, keeps missing and older runs selectable", (t) => {
  const { store, jobInput, cleanup } = setup();
  t.after(cleanup);
  const job = store.createJob(jobInput({ flow }), null);
  const older = parseJobFlow({ steps: [{ ...steps[0], instruction: "Previously" }, steps[1]] });
  const report = { flowReport: { path: ["inspect", "done"] } };
  const start = () => store.createRun(job.id, "manual", "pi", null).id;
  store.updateRun(start(), { status: "succeeded", flowSnapshot: older, structuredResult: report });
  store.updateRun(start(), { status: "failed", flowSnapshot: flow, structuredResult: report });
  store.updateRun(start(), { status: "succeeded", flowSnapshot: flow, structuredResult: { flowReport: { path: ["unknown"] } } });
  store.updateRun(start(), { status: "running", flowSnapshot: flow, structuredResult: report });
  store.updateRun(start(), { status: "succeeded", structuredResult: report });
  store.updateRun(start(), { status: "timed_out", flowSnapshot: flow, structuredResult: report });
  store.updateRun(start(), { status: "canceled", flowSnapshot: flow, structuredResult: report });
  const history = flowHistory(job, store.listRuns());
  assert.deepEqual(history.runs.map((row) => [row.current, row.reported]), [[true, true], [true, true], [true, true], [true, false], [true, true], [false, true]]);
  assert.equal(history.usage?.reported, 1);
  assert.equal(flowHistory({ ...job, flow: null }, store.listRuns()).usage, null);
});
