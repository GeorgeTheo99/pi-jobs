import { ArrowUpRight, ChevronDown, CircleAlert, CircleDashed, CircleDot, GitPullRequest, LoaderCircle, Target } from "lucide-react";
import { useState } from "react";
import { outcomeSignal } from "../../../shared/outcomes";
import { Link } from "react-router-dom";
import type { BackgroundTask } from "../../../src/manager-types";
import type { InboxContext } from "./Layout";
import { api, type Run } from "@/lib/api";
import { workerName } from "@/lib/activity";
import { factoryWork, type WorkEntry } from "@/lib/factory";
import { dateTime, relativeTime, unwrapJobName } from "@/lib/format";
import { toItem } from "@/lib/items";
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
        {entry.status}{entry.state === "running" && liveRun && workerName(liveRun) !== cleanName && ` · ${workerName(liveRun)}`}{elapsed && ` · ${elapsed}`}{cleanName && cleanName !== (unwrapJobName(entry.title) ?? entry.title) && ` · ${cleanName}`}
      </span>
      {detail && detail !== entry.title && <span className="mt-0.5 line-clamp-2 text-[12.5px] font-normal text-fog wrap-anywhere">{detail}</span>}
    </span>
  </Link>;
}

type SummaryProps = { inbox: InboxContext; background?: BackgroundTask[] };

function checkTime(at: number | null, now: number) {
  return at === null ? "After the run" : at <= now ? "Due now" : relativeTime(new Date(at).toISOString(), now);
}

/** Follow-ups are not running jobs. Keep the next check visible without
 * double-counting them as new Inbox entries or active workers. */
function BackgroundChecks({ tasks, now }: { tasks: BackgroundTask[]; now: number }) {
  const work = tasks.filter(t => !t.messageId).sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
  if (!work.length) return null;
  const nextAt = work[0].nextAt;
  return <details className="border-t border-steel/35 pt-3">
    <summary className="cursor-pointer py-1.5 text-sm font-semibold hover:text-amber">
      Background tasks · {work.length}
      <span className="ml-2 text-xs font-normal text-fog">{nextAt && nextAt > now ? "Next check " : ""}{checkTime(nextAt, now)}</span>
    </summary>
    <ul className="max-h-80 overflow-y-auto">
      {work.map(task => <li key={task.key}>
        <Link className="brief-row" to={task.runId ? `/runs/${task.runId}` : task.jobId ? `/jobs/${task.jobId}` : "/inbox"}>
          <span className="min-w-0 wrap-anywhere">
            <span className="line-clamp-2">{task.title}</span>
            <span className={`mt-0.5 block text-xs font-normal ${task.blocked ? "text-amber" : "text-fog"}`}>{task.next}</span>
            <span className="text-xs font-normal text-fog" title={task.nextAt ? dateTime(new Date(task.nextAt).toISOString()) : undefined}>
              {task.nextAt && task.nextAt > now ? "Check " : ""}{checkTime(task.nextAt, now)}
            </span>
          </span>
        </Link>
      </li>)}
    </ul>
  </details>;
}

/** Compact live factory status bar for narrower screens (<1280px) where the side column is hidden. */
export function FactoryPulse({ inbox, background = [] }: SummaryProps) {
  const [open, setOpen] = useState(false);
  const runningCount = inbox.runningTotal ?? 0;
  const waitingCount = inbox.ownerTotal;
  const decision = inbox.decisions?.find(d => d.messageId);
  const blocker = background.find(t => t.blocked && !t.messageId && t.runId);
  const prompt = decision ?? (blocker && { title: blocker.next, to: `/runs/${blocker.runId}` });
  const checking = background.filter(t => !t.messageId).length;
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
          <span>{runningCount > 0 ? `${runningCount} in progress` : checking ? `Background tasks · ${checking}` : "Work"}</span>
          {(!checking || runningCount > 0) && waitingCount !== undefined && (
            <span className={waitingCount > 0 ? "text-amber" : "text-fog"}>
              · {waitingCount} waiting
            </span>
          )}
          <ChevronDown aria-hidden className={`size-3.5 text-fog transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
        <div className="flex items-center gap-3 text-xs text-fog">
          {runningCount > 0 && <Link to="/work" className="hover:text-amber">Work</Link>}
          <Link to="/inbox" className="hover:text-amber">Inbox{checking && !runningCount && waitingCount ? ` · ${waitingCount}` : ""}</Link>
        </div>
      </div>
      {!open && prompt && <Link to={prompt.to} className="flex min-h-9 items-center gap-2 px-1 py-1 text-amber">
        <span className="line-clamp-2 wrap-anywhere">{prompt.title}</span>
        <ArrowUpRight aria-hidden className="size-4 shrink-0" />
      </Link>}
      {open && (
        <div id="factory-pulse-panel" className="mt-2 max-h-[42dvh] overflow-y-auto rounded-lg border border-steel/40 bg-inkwell/45 px-3 py-2">
          <ManagerBrief inbox={inbox} background={background} />
        </div>
      )}
    </div>
  );
}

/** Read-only shortcuts. Use the same queues and priority order as Factory, not a new score. */
export function ManagerBrief({ inbox, background = [] }: SummaryProps) {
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
  const blockers = new Map(background.filter(t => t.blocked && t.runId).map(t => [t.runId, t.next]));
  const waiting = work ? foldRepeatedFailures(work.filter(entry => entry.queue === "Waiting for you"), jobNames).map(row => {
    const reason = blockers.get(row.runId);
    return reason ? { ...row, reason } : row;
  }) : null;
  const held = work?.filter(entry => entry.queue === "Held by Pi");
  const active = work?.filter(entry => entry.queue === "In progress");
  const goals = outcomes.data?.filter(o => o.status === "open");
  const error = inbox.work?.error ?? inbox.error ?? jobs.error;
  const decisions = inbox.decisions ?? [];
  const pending = work?.filter(entry => entry.queue === "Partly released") ?? [];
  const handling = inbox.handling ?? [];
  const showQuestions = Math.min(decisions.length, waiting?.length ? 2 : 4);
  const remaining = 4 - showQuestions;
  return <aside aria-label="Work summary" className="min-h-0 space-y-5 overflow-y-auto pt-2 pr-1">
    <section>
      <Heading to="/inbox">{background.length ? "Inbox" : "Needs your attention"}</Heading>
      {decisions.slice(0, showQuestions).map(row => <Link key={row.to} className="brief-row" to={row.to}>
        <CircleDot aria-hidden className="mt-0.5 size-4 shrink-0 text-amber" />
        <span className="min-w-0"><span className="line-clamp-2">{row.title}</span>
          <span className="mt-0.5 line-clamp-3 text-xs font-normal text-fog">{row.detail || `${row.source} · Needs a reply`}</span>
        </span>
      </Link>)}
      {inbox.attentionError && <ErrorNote error="Couldn’t check for questions." />}
      {error ? <ErrorNote error={error} /> : !waiting || inbox.attentionPending ? <Skeleton rows={2} /> : <>
        {!decisions.length && !waiting.length && !pending.length && !inbox.attentionError && <p className="brief-empty">No Inbox decisions waiting</p>}
        {waiting.slice(0, remaining).map(row => <Entry key={`${row.to}:${row.runId}:${row.title}`} entry={row} name={byId.get(row.jobId)?.name} now={now} />)}
        {(decisions.length > showQuestions || waiting.length > remaining) && <Link className="brief-more" to="/inbox">
          {inbox.ownerTotal ? `View all ${inbox.ownerTotal} in Inbox` : "View Inbox"}</Link>}
      </>}
      {!error && !!pending.length && <Link className="brief-more" to="/inbox#pending-releases">{pending.length} partly released</Link>}
      {!error && !!held?.length && <Link className="brief-more" to="/work?stage=waiting">{held.length} held by Pi</Link>}
    </section>
    <BackgroundChecks tasks={background} now={now} />
    {!error && (!!active?.length || !!handling.length) && (
      <section className="border-t border-steel/35 pt-3">
        <Heading to="/work">Being handled</Heading>
        {handling.slice(0, 3).map(row => <Link key={row.id} className="brief-row" to={`/?assignment=${row.id}`}>
          <span className="min-w-0"><span className="line-clamp-2">{row.title}</span>
            <span className="text-xs font-normal text-fog">{row.queued ? "Queued" : "In progress"} · Main Chat</span>
          </span>
        </Link>)}
        {active?.slice(0, 4).map(entry => <Entry key={entry.runId} entry={entry} name={byId.get(entry.jobId)?.name} liveRun={runsById.get(entry.runId)} now={now} />)}
        {(handling.length > 3 || (active?.length ?? 0) > 4) && <Link className="brief-more" to="/work">View all work</Link>}
      </section>
    )}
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
