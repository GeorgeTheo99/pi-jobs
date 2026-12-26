import { parseFlowReport, type FlowReport } from "../shared/job-flow.ts";
import { flowUsage, type FlowHistory } from "../shared/flow-usage.ts";
import type { Job, Run } from "./store.ts";

/** Keep historical versions selectable, but never mix versions, incomplete
 * executions, or missing paths into the current graph's traffic counts. */
export function flowHistory(job: Job, recent: Run[]): FlowHistory {
  const flow = job.flow ?? null;
  const current = JSON.stringify(flow);
  const reports: FlowReport[] = [];
  const runs = recent.flatMap((run) => {
    if (run.jobId !== job.id || run.mode !== "change" || !run.flowSnapshot) return [];
    const matches = current === JSON.stringify(run.flowSnapshot);
    const report = parseFlowReport(run.structuredResult?.flowReport, run.flowSnapshot);
    if (report && matches && (run.status === "succeeded" || run.status === "failed")) reports.push(report);
    return [{ id: run.id, status: run.status, current: matches, reported: !!report, finishedAt: run.finishedAt }];
  });
  return { jobId: job.id, updatedAt: job.updatedAt, flow, sampled: recent.length, runs, usage: flow ? flowUsage(flow, reports) : null };
}
