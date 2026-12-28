import type { FactoryEvidence, FactoryMap, FactoryPlan } from "../../../shared/factory";
import type { Finding, Job } from "./api";
import { failureText, sortWaiting, withPi } from "./inbox";
import { ITEM_STATE_LABELS, WAITING_STATES, itemTitle, type Item } from "./items";

export type Connection = {
  key: string;
  from: Job;
  to: Job;
  plan?: FactoryPlan;
  evidence: FactoryEvidence[];
};

export function records(edge: Connection) {
  const count = edge.evidence.length;
  if (!count) return "Planned";
  const kinds = new Set(edge.evidence.map(record => record.kind));
  const noun = kinds.size > 1 ? "record" : {
    reference: "failure reference", finding: "linked finding", verified: "verification", reported: "repeat finding",
  }[edge.evidence[0].kind];
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** A directed pair is one route. Never combine the reverse direction or drop an outside endpoint. */
export function factoryNetwork(map: FactoryMap, jobs: Map<number, Job>, scope: Job[]) {
  const local = new Set(scope.map(job => job.id));
  const connections = new Map<string, Connection>();
  function connect(link: FactoryPlan | FactoryEvidence) {
    const from = jobs.get(link.from), to = jobs.get(link.to);
    if (!from || !to || (!local.has(from.id) && !local.has(to.id))) return;
    const key = `${from.id}:${to.id}`;
    let edge = connections.get(key);
    if (!edge) {
      edge = { key, from, to, evidence: [] };
      connections.set(key, edge);
    }
    if ("label" in link) edge.plan = link;
    else edge.evidence.push(link);
  }
  map.evidence.forEach(connect);
  map.plans.forEach(connect);
  return connections;
}

// A status answers "who acts next?". A stage answers "which part of the work?".
// Keep them separate: a failed release is waiting for you, not also in progress.
export const queues = ["Waiting for you", "Held by Pi", "In progress", "Partly released", "Finished"] as const;
export const stages = ["Triage", "Work", "Review", "Release", "Findings"] as const;
export type WorkView = typeof queues[number] | typeof stages[number];
export type WorkEntry = {
  state: Item["state"] | "finding";
  queue: typeof queues[number];
  stage?: typeof stages[number];
  jobId: number;
  runId: number;
  to: string;
  title: string;
  status: string;
  reason?: string;
};

function stageOf(item: Item): WorkEntry["stage"] {
  const run = item.state === "running" ? item.latest : item.latestWork;
  switch (item.state) {
    case "approval": case "decision": return "Triage";
    case "review": return "Review";
    case "partial": return "Release";
    case "running": case "failed":
      if (run.mode === "propose") return "Triage";
      if (run.mode === "release") return "Release";
      if (run.checkStatus === "failed" || run.live?.phase === "check") return "Review";
      return "Work";
  }
}

export function factoryWork(items: Item[], findings: Finding[], jobs: Map<number, Job>): WorkEntry[] {
  const waiting = sortWaiting(items.filter(item => WAITING_STATES.includes(item.state)));
  const rest = items.filter(item => !WAITING_STATES.includes(item.state));
  const entries = [...waiting, ...rest].map((item): WorkEntry => {
    const { state, root, latest, latestWork } = item;
    const queue = withPi(item) ? "Held by Pi" : state === "running" ? "In progress" : state === "partial" ? "Partly released"
      : WAITING_STATES.includes(state) ? "Waiting for you" : "Finished";
    let status = ITEM_STATE_LABELS[state];
    if (state === "failed") {
      if (latestWork.mode === "release") status = "Release failed";
      else if (latestWork.checkStatus === "failed") status = "Checks failed";
      else if (latestWork.status === "timed_out") status = "Timed out";
    } else if (state === "running") {
      if (latest.status === "queued") status = "Queued";
      else if (latest.mode === "propose") status = "Preparing proposal";
      else if (latest.mode === "release") status = "Releasing";
      else if (latest.live?.phase === "check") status = "Running checks";
    }
    return { queue, stage: stageOf(item), state, status, jobId: root.jobId, runId: latest.id,
      reason: state === "failed" ? failureText(item) ?? undefined : undefined,
      to: `/runs/${item.id}`, title: itemTitle(item, jobs.get(root.jobId)?.name) };
  });
  for (const finding of findings) {
    entries.push({ queue: "Waiting for you", stage: "Findings", state: "finding", status: "Finding",
      jobId: finding.jobId, runId: finding.lastRunId, to: `/jobs/${finding.jobId}?view=workspace`, title: finding.title });
  }
  return entries;
}
