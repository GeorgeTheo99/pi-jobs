import { ChevronRight, CircleAlert, FileCheck, GitPullRequest, MessageSquare, Search, type LucideIcon } from "lucide-react";
import { Link } from "react-router-dom";
import type { Job } from "@/lib/api";
import { queues, type WorkEntry } from "@/lib/factory";

const reasons: { state: WorkEntry["state"]; label: string; icon: LucideIcon }[] = [
  { state: "failed", label: "Investigate failures", icon: CircleAlert },
  { state: "approval", label: "Approve or dismiss", icon: FileCheck },
  { state: "decision", label: "Decisions needed", icon: MessageSquare },
  { state: "review", label: "Ready to review", icon: GitPullRequest },
  { state: "finding", label: "Review findings", icon: Search },
];

function Rows({ entries, jobs }: { entries: WorkEntry[]; jobs: Map<number, Job> }) {
  return <ul className="divide-y divide-steel/35">
    {entries.map(({ to, title, status, runId, jobId, state, reason, queue }, i) => {
      const job = jobs.get(jobId);
      const detail = (queue === "Held by Pi" && state === "failed") || !reasons.some(reason => reason.state === state) || (state === "failed" && status !== "Failed");
      return <li key={`${to}:${runId}:${i}`}>
        <Link to={to} className="group grid min-h-12 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-1 rounded-lg py-2.5 text-sm hover:bg-inkwell @xl/work:px-2 @3xl/work:grid-cols-[minmax(0,1fr)_minmax(0,28%)_10rem_auto] @3xl/work:gap-x-4">
          <span className="col-span-2 font-medium wrap-anywhere group-hover:text-amber @3xl/work:col-span-1">{title}
            {reason && reason !== title && <span className="mt-1 line-clamp-2 text-[13px] font-normal text-coral">{reason}</span>}
          </span>
          <span className="col-start-1 row-start-2 text-[13px] wrap-anywhere text-fog @3xl/work:col-start-2 @3xl/work:row-start-1">{job && job.name !== title && `${job.name} · `}<span className="whitespace-nowrap">Run #{runId}</span></span>
          {detail && <span className={`col-start-2 row-start-2 text-right text-[13px] font-medium @3xl/work:col-start-3 @3xl/work:row-start-1 ${state === "failed" ? "text-coral" : "text-fog"}`}>{status}</span>}
          <ChevronRight aria-hidden className="col-start-3 row-span-2 row-start-1 size-4 text-fog group-hover:text-amber @3xl/work:col-start-4 @3xl/work:row-span-1" />
        </Link>
      </li>;
    })}
  </ul>;
}

export function FactoryWork({ entries, jobs, empty }: { entries: WorkEntry[]; jobs: Map<number, Job>; empty: string }) {
  if (!entries.length) return <p className="py-5 text-sm text-fog">{empty}</p>;
  const other = queues.slice(1).map(label => ({ label, rows: entries.filter(entry => entry.queue === label) })).filter(group => group.rows.length);
  const groups = reasons.map(reason => ({
    ...reason, rows: entries.filter(entry => entry.queue === "Waiting for you" && entry.state === reason.state),
  })).filter(group => group.rows.length);
  return <div className="@container/work">
    {groups.map(({ state, label, icon: Icon, rows }) => (
      <section key={state} className="mt-5">
        <h3 className="flex items-center gap-2 border-b border-steel/55 pb-2 text-sm font-semibold">
          <Icon aria-hidden className={`size-4 ${state === "failed" ? "text-coral" : "text-amber"}`} />
          {label} <span className="font-normal text-fog tabular-nums">{rows.length}</span>
        </h3>
        <Rows entries={rows} jobs={jobs} />
      </section>
    ))}
    {other.map(({ label, rows }) => <section key={label}>
      {(label === "Held by Pi" || !!groups.length || other.length > 1) && <h3 className="mt-5 border-b border-steel/55 pb-2 text-sm font-semibold">{label} <span className="ml-1 font-normal text-fog">{rows.length}</span></h3>}
      <Rows entries={rows} jobs={jobs} />
    </section>)}
    <p className="mt-5 text-xs leading-relaxed text-fog">Latest 100 items, older pending work and open findings.</p>
  </div>;
}
