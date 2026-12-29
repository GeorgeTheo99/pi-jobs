import { ArrowUpRight, CircleAlert, CircleDashed, CircleDot, GitPullRequest, Target } from "lucide-react";
import { outcomeSignal } from "../../../shared/outcomes";
import { Link } from "react-router-dom";
import type { InboxContext } from "./Layout";
import { api } from "@/lib/api";
import { factoryWork, type WorkEntry } from "@/lib/factory";
import { toItem } from "@/lib/items";
import { usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { ErrorNote, Skeleton } from "./ui";

function Heading({ to, children }: { to: string; children: string }) {
  return <h2><Link to={to} className="group flex min-h-10 items-center justify-between gap-3 text-[15px] font-semibold tracking-tight hover:text-amber">
    {children}<ArrowUpRight aria-hidden className="size-4 text-fog group-hover:text-amber" />
  </Link></h2>;
}

function Entry({ entry, name }: { entry: WorkEntry; name?: string }) {
  const Icon = entry.state === "failed" ? CircleAlert : entry.state === "review" ? GitPullRequest
    : entry.state === "running" ? CircleDashed : CircleDot;
  return <Link to={entry.to} className="brief-row">
    <Icon aria-hidden className={`mt-0.5 size-4 ${entry.state === "failed" ? "text-coral" : entry.state === "running" ? "text-fog" : "text-amber"}`} />
    <span className="min-w-0">
      <span className="line-clamp-2">{entry.title}</span>
      <span className={`mt-1 block text-xs font-normal ${entry.state === "failed" ? "text-coral" : "text-fog"}`}>{entry.status}{name && name !== entry.title && ` · ${name}`}</span>
      {entry.reason && entry.reason !== entry.title && <span className="mt-1 line-clamp-2 text-[13px] font-normal text-fog wrap-anywhere">{entry.reason}</span>}
    </span>
  </Link>;
}

/** Read-only shortcuts. Use the same queues and priority order as Factory, not a new score. */
export function ManagerBrief({ inbox }: { inbox: InboxContext }) {
  const outcomes = usePoll(api.outcomes, 30_000);
  const jobs = usePoll(api.jobs, 30_000);
  useRefreshOnChange(outcomes.refresh);
  const byId = new Map(jobs.data?.map(job => [job.id, job]));
  const work = inbox.work?.data && inbox.data && jobs.data ? factoryWork(inbox.work.data.map(toItem), inbox.data, byId) : null;
  const waiting = work?.filter(entry => entry.queue === "Waiting for you");
  const held = work?.filter(entry => entry.queue === "Held by Pi");
  const active = work?.filter(entry => entry.queue === "In progress");
  const goals = outcomes.data?.filter(o => o.status === "open");
  const error = inbox.work?.error ?? inbox.error ?? jobs.error;
  return <aside aria-label="Work summary" className="min-h-0 space-y-6 overflow-y-auto pt-2 pr-1">
    <section>
      <Heading to="/inbox">Needs your attention</Heading>
      {error ? <ErrorNote error={error} /> : !waiting ? <Skeleton rows={2} /> : !waiting.length
        ? <p className="brief-empty">No decisions waiting</p>
        : <>
          {waiting.slice(0, 4).map(row => <Entry key={`${row.to}:${row.runId}:${row.title}`} entry={row} name={byId.get(row.jobId)?.name} />)}
          {waiting.length > 4 && <Link className="brief-more" to="/inbox">View all {waiting.length} in Inbox</Link>}
        </>}
      {!error && !!held?.length && <Link className="brief-more" to="/factory?stage=Held+by+Pi">{held.length} held by Pi</Link>}
    </section>
    <section className="border-t border-steel/40 pt-3">
      <Heading to="/outcomes">Open outcomes</Heading>
      {outcomes.error ? <ErrorNote error={outcomes.error} /> : !goals ? <Skeleton rows={1} /> : !goals.length
        ? <Link to="/outcomes" state={{ outcomeDraft: { goal: "", success: "", itemIds: [] } }} className="brief-more">Track an outcome</Link>
        : <>
          {goals.slice(0, 4).map(o => {
            const signal = outcomeSignal(o);
            return <Link key={o.id} to={`/outcomes?id=${o.id}`} className="brief-row">
              <Target aria-hidden className="mt-0.5 size-4 text-fog" />
              <span className="min-w-0"><span className="line-clamp-2">{o.goal}</span>
                {signal && <span className={`mt-1 block text-xs ${signal.failed ? "text-coral" : "text-fog"}`}>{signal.label}</span>}
              </span>
            </Link>;
          })}
          {goals.length > 4 && <Link className="brief-more" to="/outcomes">View all {goals.length} open outcomes</Link>}
        </>}
    </section>
    {!error && !!active?.length && <section className="border-t border-steel/40 pt-3">
      <Heading to="/factory?stage=In+progress">In progress</Heading>
      {active.slice(0, 3).map(entry => <Entry key={entry.runId} entry={entry} name={byId.get(entry.jobId)?.name} />)}
    </section>}
  </aside>;
}
