import type { FactoryEvidence, FactoryMap, FactoryPlan } from "../../../shared/factory";
import type { Job } from "./api";

export type Connection = {
  key: string;
  from: Job;
  to: Job;
  plan?: FactoryPlan;
  evidence: FactoryEvidence[];
};

/** Keep the other endpoint across repository boundaries without pulling in its entire network. */
export function factoryNetwork(map: FactoryMap, jobs: Map<number, Job>, scope: Job[]) {
  const local = new Set(scope.map(job => job.id));
  const connections = new Map<string, Connection>();
  const adjacent = new Map<number, Map<number, Connection[]>>();
  function attach(id: number, other: number, edge: Connection) {
    const neighbors = adjacent.get(id) ?? new Map<number, Connection[]>();
    adjacent.set(id, neighbors);
    neighbors.set(other, [...(neighbors.get(other) ?? []), edge]);
  }
  function connect(link: FactoryPlan | FactoryEvidence) {
    const from = jobs.get(link.from), to = jobs.get(link.to);
    if (!from || !to || (!local.has(from.id) && !local.has(to.id))) return;
    const key = `${from.id}:${to.id}`;
    let edge = connections.get(key);
    if (!edge) {
      edge = { key, from, to, evidence: [] };
      connections.set(key, edge);
      attach(from.id, to.id, edge);
      attach(to.id, from.id, edge);
    }
    if ("label" in link) edge.plan = link;
    else edge.evidence.push(link);
  }
  map.evidence.forEach(connect);
  map.plans.forEach(connect);

  // Start each component at its busiest junction. Walk outward, drawing each pair
  // once (both directions together), even when a branch rejoins an earlier job.
  const drawn = new Set<string>();
  const order = [...adjacent.keys()].sort((a, b) => adjacent.get(b)!.size - adjacent.get(a)!.size || a - b);
  const groups = [];
  for (const root of order) {
    const fans = [];
    const queue = new Set([root]);
    for (const id of queue) {
      const branches = [];
      for (const [other, edges] of adjacent.get(id)!) {
        if (drawn.has(edges[0].key)) continue;
        drawn.add(edges[0].key);
        branches.push({ job: jobs.get(other)!, edges });
        queue.add(other);
      }
      if (branches.length) fans.push({ hub: jobs.get(id)!, branches });
    }
    if (fans.length) groups.push(fans);
  }
  return { groups, connections, standalone: scope.filter(job => !adjacent.has(job.id)) };
}
