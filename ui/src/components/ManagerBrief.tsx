import { ArrowUpRight, ChevronDown, CircleAlert, CircleDashed, CircleDot, GitPullRequest, LoaderCircle, Target } from "lucide-react";
import { useState } from "react";
import { outcomeSignal } from "../../../shared/outcomes";
import { Link } from "react-router-dom";
import type { InboxContext } from "./Layout";
import { api, type Run } from "@/lib/api";
import { factoryWork, type WorkEntry } from "@/lib/factory";
import { unwrapJobName } from "@/lib/format";
import { withPi } from "@/lib/inbox";
import { WAITING_STATES, toItem } from "@/lib/items";
import { useNow, usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { ErrorNote, Skeleton } from "./ui";

function shortElapsed(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const sec = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function foldRepeatedFailures(entries: WorkEntry[], jobNames: Map<number, string>): WorkEntry[] {
  const failedByJob = new Map<number, WorkEntry[]>();
  for (const entry of entries) {
    if (entry.state !== "failed") continue;
    const group = failedByJob.get(entry.jobId) ?? [];
    group.push(entry);
    failedByJob.set(entry.jobId, group);
  }
  const seenFailedJobs = new Set<number>();
  const folded: WorkEntry[] = [];
  for (const entry of entries) {
    if (entry.state !== "failed") {
      folded.push(entry);
      continue;
    }
    if (seenFailedJobs.has(entry.jobId)) continue;
    seenFailedJobs.add(entry.jobId);
    const group = failedByJob.get(entry.jobId)!;
    if (group.length === 1) {
      folded.push(entry);
    } else {
      const jobLabel = unwrapJobName(jobNames.get(entry.jobId)) ?? entry.title;
      folded.push({
        ...entry,
        to: "/inbox",
        title: jobLabel,
        status: `${group.length} failures`,
        reason: entry.title !== jobLabel ? entry.title : entry.reason,
      });
    }
  }
  return folded;
}

function Heading({ to, children }: { to: string; children: string }) {
  return <h2><Link to={to} className="group flex min-h-9 items-center justify-between gap-3 text-[14px] font-semibold tracking-tight hover:text-amber">
    {children}<ArrowUpRight aria-hidden className="size-4 text-fog group-hover:text-amber" />
  </Link></h2>;
}

function Entry({ entry, name, liveRun, now }: { entry: WorkEntry; name?: string; liveRun?: Run; now: number }) {
  const Icon = entry.state === "failed" ? CircleAlert : entry.state === "review" ? GitPullRequest
    : entry.state === "running" ? LoaderCircle : CircleDot;
  const cleanName = unwrapJobName(name);
  const elapsed = entry.state === "running" ? shortElapsed(liveRun?.startedAt ?? liveRun?.createdAt, now) : null;
  const detail = entry.state === "running" ? liveRun?.live?.headline : entry.reason;
  return <Link to={entry.to} className="brief-row">
    <Icon aria-hidden className={`mt-0.5 size-4 ${
      entry.state === "failed" ? "text-coral" : entry.state === "running" ? "animate-spin text-amber motion-reduce:animate-none" : "text-amber"
    }`} />
    <span className="min-w-0">
      <span className="line-clamp-2">{unwrapJobName(entry.title) ?? entry.title}</span>
      <span className={`mt-0.5 block text-xs font-normal ${entry.state === "failed" ? "text-coral" : "text-fog"}`}>
        {entry.status}{elapsed && ` · ${elapsed}`}{cleanName && cleanName !== (unwrapJobName(entry.title) ?? entry.title) && ` · ${cleanName}`}
      </span>
      {detail && detail !== entry.title && <span className="mt-0.5 line-clamp-2 text-[12.5px] font-normal text-fog wrap-anywhere">{detail}</span>}
    </span>
  </Link>;
}

/** Compact live factory status bar for narrower screens (<1280px) where the side column is hidden. */
export function FactoryPulse({ inbox }: { inbox: InboxContext }) {
  const [open, setOpen] = useState(false);
  const items = inbox.work?.data ? inbox.work.data.map(toItem) : null;
  const runningCount = items ? items.filter(item => item.state === "running" || item.runs.some(r => r.status === "running")).length : 0;
  const waitingCount = items
    ? items.filter(item => WAITING_STATES.includes(item.state) && !withPi(item)).length + (inbox.data?.length ?? 0)
    : null;
  return (
    <div className="shrink-0 border-b border-steel/35 py-1.5 text-[13px]">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls="factory-pulse-panel"
          onClick={() => setOpen(!open)}
          className="group inline-flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1 text-left font-medium text-bone hover:text-amber"
        >
          {runningCount > 0 ? (
            <span aria-hidden className="size-2 rounded-full bg-amber animate-pulse motion-reduce:animate-none" />
          ) : (
            <CircleDashed aria-hidden className="size-3.5 text-fog" />
          )}
          <span>{runningCount > 0 ? `${runningCount} running` : "Factory idle"}</span>
          {waitingCount !== null && (
            <span className={waitingCount > 0 ? "text-amber" : "text-fog"}>
              · {waitingCount} waiting
            </span>
          )}
          <ChevronDown aria-hidden className={`size-3.5 text-fog transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
        <div className="flex items-center gap-3 text-xs text-fog">
          {runningCount > 0 && <Link to="/work?stage=running" className="hover:text-amber">Work</Link>}
          <Link to="/inbox" className="hover:text-amber">Inbox</Link>
        </div>
      </div>
      {open && (
        <div id="factory-pulse-panel" className="mt-2 max-h-[42dvh] overflow-y-auto rounded-lg border border-steel/40 bg-inkwell/45 px-3 py-2">
          <ManagerBrief inbox={inbox} />
        </div>
      )}
    </div>
  );
}

/** Read-only shortcuts. Use the same queues and priority order as Factory, not a new score. */
export function ManagerBrief({ inbox }: { inbox: InboxContext }) {
  const outcomes = usePoll(api.outcomes, 30_000);
  const jobs = usePoll(api.jobs, 30_000);
  const now = useNow(15_000);
  useRefreshOnChange(outcomes.refresh);
  const byId = new Map(jobs.data?.map(job => [job.id, job]));
  const jobNames = new Map(jobs.data?.map(job => [job.id, job.name]));
  const runsById = new Map<number, Run>();
  for (const item of inbox.work?.data ?? []) {
    for (const run of item.runs) runsById.set(run.id, run);
  }
  const work = inbox.work?.data && inbox.data && jobs.data ? factoryWork(inbox.work.data.map(toItem), inbox.data, byId) : null;
  const waiting = work ? foldRepeatedFailures(work.filter(entry => entry.queue === "Waiting for you"), jobNames) : null;
  const held = work?.filter(entry => entry.queue === "Held by Pi");
  const active = work?.filter(entry => entry.queue === "In progress");
  const goals = outcomes.data?.filter(o => o.status === "open");
  const error = inbox.work?.error ?? inbox.error ?? jobs.error;
  return <aside aria-label="Work summary" className="min-h-0 space-y-5 overflow-y-auto pt-2 pr-1">
    {!error && (
      <section className="border-b border-steel/35 pb-3">
        <Heading to="/work?stage=running">Running now</Heading>
        {!work ? (
          <Skeleton rows={1} />
        ) : !active?.length ? (
          <p className="brief-empty">Factory idle</p>
        ) : (
          <>
            {active.slice(0, 4).map(entry => (
              <Entry key={entry.runId} entry={entry} name={byId.get(entry.jobId)?.name} liveRun={runsById.get(entry.runId)} now={now} />
            ))}
            {active.length > 4 && <Link className="brief-more" to="/work?stage=running">View all {active.length} running</Link>}
          </>
        )}
      </section>
    )}
    <section>
      <Heading to="/inbox">Needs your attention</Heading>
      {error ? <ErrorNote error={error} /> : !waiting ? <Skeleton rows={2} /> : !waiting.length
        ? <p className="brief-empty">No decisions waiting</p>
        : <>
          {waiting.slice(0, 4).map(row => <Entry key={`${row.to}:${row.runId}:${row.title}`} entry={row} name={byId.get(row.jobId)?.name} now={now} />)}
          {waiting.length > 4 && <Link className="brief-more" to="/inbox">View all {waiting.length} in Inbox</Link>}
        </>}
      {!error && !!held?.length && <Link className="brief-more" to="/work?stage=waiting">{held.length} held by Pi</Link>}
    </section>
    <section className="border-t border-steel/35 pt-3">
      <Heading to="/outcomes">Open outcomes</Heading>
      {outcomes.error ? <ErrorNote error={outcomes.error} /> : !goals ? <Skeleton rows={1} /> : !goals.length
        ? <Link to="/outcomes" state={{ outcomeDraft: { goal: "", success: "", itemIds: [] } }} className="brief-more">Track an outcome</Link>
        : <>
          {goals.slice(0, 4).map(o => {
            const signal = outcomeSignal(o);
            return <Link key={o.id} to={`/outcomes?id=${o.id}`} className="brief-row">
              <Target aria-hidden className="mt-0.5 size-4 text-fog" />
              <span className="min-w-0"><span className="line-clamp-2">{o.goal}</span>
                {signal && <span className={`mt-0.5 block text-xs ${signal.failed ? "text-coral" : "text-fog"}`}>{signal.label}</span>}
              </span>
            </Link>;
          })}
          {goals.length > 4 && <Link className="brief-more" to="/outcomes">View all {goals.length} open outcomes</Link>}
        </>}
    </section>
  </aside>;
}
