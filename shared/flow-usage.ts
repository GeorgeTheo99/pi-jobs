import type { FlowReport, JobFlow } from "./job-flow.ts";

export interface StepUsage {
  id: string;
  runs: number;
  visits: number;
  starts: number;
  ends: number;
  paths: { to: string; count: number; detour: boolean }[];
}

export interface FlowUsage {
  reported: number;
  revisited: number;
  departed: number;
  steps: StepUsage[];
}

/** Repeated visits count towards traffic, but a given run reaches a step only once. */
export function flowUsage(flow: JobFlow, reports: FlowReport[]): FlowUsage {
  const steps: StepUsage[] = flow.steps.map(({ id, next }) => ({
    id, runs: 0, visits: 0, starts: 0, ends: 0, paths: next.map(({ to }) => ({ to, count: 0, detour: false })),
  }));
  const index = new Map(steps.map((step) => [step.id, step]));
  let revisited = 0;
  let departed = 0;
  for (const { path } of reports) {
    const seen = new Set<string>();
    let detour = path[0] !== steps[0]?.id;
    path.forEach((id, i) => {
      const step = index.get(id)!;
      step.visits++;
      if (i === 0) step.starts++;
      if (!seen.has(id)) step.runs++;
      seen.add(id);
      const to = path[i + 1];
      if (!to) {
        step.ends++;
        if (step.paths.some((edge) => !edge.detour)) detour = true;
        return;
      }
      let edge = step.paths.find((edge) => edge.to === to);
      if (!edge) {
        edge = { to, count: 0, detour: true };
        step.paths.push(edge);
      }
      edge.count++;
      if (edge.detour) detour = true;
    });
    if (seen.size < path.length) revisited++;
    if (detour) departed++;
  }
  return { reported: reports.length, revisited, departed, steps };
}

export interface FlowHistory {
  jobId: number;
  updatedAt: string;
  flow: JobFlow | null;
  /** Recent runs considered, including those without a flow. */
  sampled: number;
  runs: { id: number; status: string; current: boolean; reported: boolean; finishedAt: string | null }[];
  usage: FlowUsage | null;
}
