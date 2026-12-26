import type { Job } from "@/lib/api";
import type { Connection, factoryNetwork } from "@/lib/factory";
import { repoName } from "@/lib/format";

function Arrow({ back, planned }: { back: boolean; planned: boolean }) {
  return <svg aria-hidden className={`h-3 w-full ${back ? "rotate-180" : ""}`}>
    <line x1="0" x2="100%" y1="6" y2="6" stroke="currentColor" strokeWidth="1.5" strokeDasharray={planned ? "5 4" : undefined} />
    <svg viewBox="0 0 9 12" preserveAspectRatio="xMaxYMid meet"><path d="M1 1 L8 6 L1 11" fill="none" stroke="currentColor" strokeWidth="2" /></svg>
  </svg>;
}

export function FactoryNetwork({ network, selected, choose, repo, waiting }: {
  network: ReturnType<typeof factoryNetwork>;
  selected: string;
  choose: (key: string) => void;
  repo?: string;
  waiting: Map<number, number>;
}) {
  function node(job: Job, standalone = false) {
    const key = String(job.id);
    const count = waiting.get(job.id);
    return <button type="button" key={key} onClick={() => choose(key)} aria-pressed={selected === key}
      className={`flex min-h-11 min-w-0 cursor-pointer flex-wrap items-center justify-between gap-x-2 px-3 py-2 text-left text-sm font-semibold wrap-anywhere hover:bg-channel aria-pressed:bg-channel aria-pressed:text-amber ${standalone ? "w-full" : "rounded-lg border border-steel/80 bg-inkwell aria-pressed:border-amber"}`}>
      <span>{job.name}{(job.archived || !job.enabled) && <span className="text-xs font-normal text-fog"> · {job.archived ? "Archived" : "Paused"}</span>}
        {repo && repo !== job.repoPath && <span className="block text-xs font-normal text-fog">Outside filter · {repoName(job.repoPath)}</span>}
      </span>
      {count && <span className="text-xs font-medium text-amber tabular-nums">{count} waiting</span>}
    </button>;
  }
  function arrow(edge: Connection, hub: Job) {
    const n = edge.evidence.length;
    const back = edge.to.id === hub.id;
    const kinds = new Set(edge.evidence.map(record => record.kind));
    const noun = kinds.size === 1 ? { reference: "reference", finding: "link", verified: "verification", reported: "repeat" }[edge.evidence[0].kind] : "record";
    const records = n ? `${n} ${noun}${n === 1 ? "" : "s"}` : "";
    const planned = edge.plan ? `Planned: ${edge.plan.label}` : "";
    return <button key={edge.key} type="button" aria-pressed={selected === edge.key} onClick={() => choose(edge.key)}
      aria-label={`${edge.from.name} to ${edge.to.name}, ${[records, planned].filter(Boolean).join(", ")}`}
      className="flex min-h-11 w-full min-w-0 cursor-pointer flex-col justify-center rounded px-1 py-1.5 text-xs font-medium wrap-anywhere text-fog hover:bg-channel hover:text-bone aria-pressed:bg-channel aria-pressed:text-amber">
      <span className="w-full">{edge.plan?.label ?? records}</span>
      <span aria-hidden className="relative w-full before:absolute before:bottom-1/2 before:-left-1 before:h-[40rem] before:border-l before:border-fog">
        <Arrow back={back} planned={!n} />
      </span>
      {edge.plan && !!n && <span className="w-full">Planned · {records}</span>}
    </button>;
  }
  return <div role="group" aria-label="Factory map">
    {!!network.groups.length && <div className="flex flex-wrap gap-x-4 py-2 text-xs text-fog">
      {['Recorded', 'Planned'].map(type => <span className="inline-flex items-center gap-1.5" key={type}>
        <span className="w-7"><Arrow back={false} planned={type === 'Planned'} /></span>{type}
      </span>)}
    </div>}
    {network.groups.map(group => <div key={group[0].hub.id} className="space-y-4 border-b border-steel/50 py-4">
      {group.map(({ hub, branches }) => <div key={hub.id}>
        {node(hub)}
        {branches.map(({ job, edges }) => <div key={job.id} className="relative ml-4 grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center overflow-clip pt-2 [&_button:focus-visible]:-outline-offset-2">
          <span aria-hidden className="absolute inset-y-0 left-0 border-l border-fog [div:last-child>&]:hidden" />
          <div>{edges.map(edge => arrow(edge, hub))}</div>
          {node(job)}
        </div>)}
      </div>)}
    </div>)}
    {!!network.standalone.length && <>
      <h2 className="section-label mt-5 mb-2">{network.groups.length ? "Other jobs" : "Jobs"}</h2>
      <div className="divide-y divide-steel/40">{network.standalone.map(job => node(job, true))}</div>
    </>}
  </div>;
}
