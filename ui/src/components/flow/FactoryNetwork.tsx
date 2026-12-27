import { ArrowRight, ChevronDown, ChevronRight, Search } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Job } from "@/lib/api";
import { records, type Connection } from "@/lib/factory";
import { flowUrl, repoName } from "@/lib/format";

function JobName({ job, repo }: { job: Job; repo?: string }) {
  return <span className="grid min-w-0 gap-0.5 text-left wrap-anywhere">
    <span className="font-medium">{job.name}</span>{" "}
    {(repo !== job.repoPath || job.archived || !job.enabled) && <span className="text-[13px] font-normal text-fog">
      {[repo && repo !== job.repoPath && "Outside filter", repo !== job.repoPath && repoName(job.repoPath), job.archived ? "Archived" : !job.enabled && "Paused"].filter(Boolean).join(" · ")}
    </span>}
  </span>;
}

export function ConnectionSummary({ connections }: { connections: Connection[] }) {
  const target = connections[0]?.to;
  const sharedWatch = target && connections.every(edge => edge.to.id === target.id && edge.evidence.length && edge.evidence.every(e => e.kind === "reference"));
  const hasPlans = connections.some(edge => edge.plan);
  return <p className="my-3 max-w-[70ch] text-sm wrap-anywhere text-fog">
    {sharedWatch ? <><strong className="font-medium text-bone">{target.name}</strong> referenced failures from {connections.length === 1 ? connections[0].from.name : `${connections.length} jobs`}.</>
      : connections.some(edge => edge.evidence.length) && "Arrows point from the original job to the job that referenced its work."}
    {hasPlans && " Plans describe intent only. They don’t start jobs."}
  </p>;
}

/** Read every pair in the same direction, including a cycle or many sources with one target. */
export function FactoryNetwork({ connections, selected, choose, repo, children }: {
  connections: Connection[];
  selected: string;
  choose: (key: string) => void;
  repo?: string;
  children?: ReactNode;
}) {
  function jobLink(job: Job) {
    return <button type="button" data-factory-key={job.id} onClick={() => choose(String(job.id))}
      className="flex min-h-11 min-w-0 cursor-pointer items-center rounded-lg px-2 py-1 text-sm hover:bg-channel hover:text-amber">
      <JobName job={job} repo={repo} />
    </button>;
  }
  const columns = "grid min-w-0 grid-cols-[minmax(0,1fr)_1.5rem_minmax(0,1fr)] items-center @lg/map:grid-cols-[minmax(0,1fr)_minmax(10rem,0.86fr)_minmax(0,1fr)] @lg/map:gap-x-4";
  return <div role="group" aria-label="Factory map" className="@container/map">
    <div className={`${columns} hidden border-b border-steel/50 px-1 py-2 text-xs font-medium text-fog @lg/map:grid`}>
      <span className="pl-2">From</span><span className="text-center">Connection</span><span className="pl-2">To</span>
    </div>
    {connections.map(edge => {
      const label = records(edge);
      const open = selected === edge.key;
      const planned = edge.evidence.length === 0;
      return <div key={edge.key} className="border-b border-steel/40 py-1">
        <div className={`${columns} rounded-lg p-1 ${open ? "bg-channel" : ""}`}>
          {jobLink(edge.from)}
          <ArrowRight aria-hidden className="size-4 justify-self-center text-fog @lg/map:hidden" />
          {jobLink(edge.to)}
          <button type="button" data-factory-key={edge.key} aria-expanded={open} aria-label={`${edge.from.name} to ${edge.to.name}, ${label}${edge.plan ? `: ${edge.plan.label}` : ""}`}
            className={`group col-span-full row-start-2 flex min-h-11 min-w-0 cursor-pointer items-center justify-center gap-3 rounded-lg px-2 py-1.5 text-sm font-medium hover:bg-inkwell hover:text-amber @lg/map:col-start-2 @lg/map:col-end-3 @lg/map:row-start-1 @lg/map:flex-col @lg/map:justify-center @lg/map:gap-1 ${open ? "text-amber" : "text-bone"}`}
            onClick={() => choose(open ? "" : edge.key)}>
            <span className="flex min-w-0 items-center gap-1.5 wrap-anywhere">{label}<ChevronDown aria-hidden className={`size-3.5 shrink-0 ${open ? "rotate-180" : ""}`} /></span>
            <span aria-hidden className="hidden w-full items-center text-fog group-hover:text-amber @lg/map:flex">
              <span className={`flex-1 border-t ${planned ? "border-dashed" : ""}`} /><ArrowRight className="-ml-1.5 size-4" />
            </span>
            {edge.plan && <span className="min-w-0 wrap-anywhere text-fog">{!planned && "Planned: "}{edge.plan.label}</span>}
          </button>
        </div>
        {open && children}
      </div>;
    })}
  </div>;
}

export function FactoryJobs({ jobs, waiting, choose, query, setQuery }: {
  jobs: Job[]; waiting: Map<number, number>; choose: (key: string) => void;
  query: string; setQuery: (query: string) => void;
}) {
  const matches = jobs.filter(job => `${job.name} ${repoName(job.repoPath)} #${job.id}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="@container/jobs">
    <label className="relative mb-3 block max-w-md">
      <Search aria-hidden className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-fog" />
      <input type="search" className="field pl-9" placeholder="Find a job" aria-label="Find a job" value={query} onChange={e => setQuery(e.target.value)} />
    </label>
    {!matches.length && <p className="py-3 text-sm text-fog">No matching jobs.</p>}
    <ul className="divide-y divide-steel/40">
      {matches.map(job => <li key={job.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
        <button type="button" data-factory-key={job.id} onClick={() => choose(String(job.id))} className="flex min-h-12 min-w-0 flex-1 cursor-pointer flex-wrap items-center justify-between gap-x-3 rounded-lg px-2 py-1 hover:bg-inkwell hover:text-amber">
          <JobName job={job} />
          {waiting.has(job.id) && <span className="text-[13px] text-amber tabular-nums">{waiting.get(job.id)} waiting</span>}
        </button>
        {job.kind === "agent" ? <Link to={flowUrl(job.id)}
          className="flex min-h-11 max-w-[42%] shrink-0 items-center justify-end gap-1 text-right text-sm font-medium text-fog hover:text-amber @lg/jobs:w-40">
          {job.flow ? `Flow · ${job.flow.steps.length} ${job.flow.steps.length === 1 ? "step" : "steps"}` : "Instructions"} <span className="sr-only">for {job.name}</span><ChevronRight aria-hidden className="size-3.5 shrink-0" />
        </Link> : <span className="pr-4 text-right text-[13px] text-fog @lg/jobs:w-40">Command</span>}
      </li>)}
    </ul>
  </div>;
}
