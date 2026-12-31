import { AlertTriangle, ArrowUpRight, Check, ChevronDown, ChevronRight, CornerDownRight, ExternalLink, LoaderCircle, Sparkles, Terminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { FlowLink } from "./flow/FlowLink";
import { RelatedWork } from "./RelatedWork";
import { evidence, workerName, workingOn } from "@/lib/activity";
import { HandoffChip, ResumeInPi, ReturnToJobs } from "@/components/Handoff";
import { Markdown } from "@/components/Markdown";
import { Submission } from "@/components/Submission";
import { ErrorNote, ReleasePill } from "@/components/ui";
import { agentLabel, api, isReleaseMode, type HandoffSummary, type Job, type Run } from "@/lib/api";
import { dateTime, relativeTime, repoName, runDelaySummary } from "@/lib/format";
import { canResume, focusLabel, formatTmuxTarget, handoffStatus, openHandoffSession } from "@/lib/handoff";
import { commonFailure, failureText, isGroup, withPi, type ItemGroup, type TriageGroup } from "@/lib/inbox";
import { ITEM_STATE_LABELS, activeRun, approvalGuard, canClose, closeLabel, isPastFailure, isPendingRelease, itemFields, itemRun, itemTitle, latestProposal, type Item, type ItemState } from "@/lib/items";
import { VERDICT_LABELS } from "@/lib/report";
import { useNow, usePoll } from "@/lib/usePoll";

const PILL_CLASSES: Record<Exclude<ItemState, "released" | "partial">, string> = {
  approval: "pill-amber",
  running: "pill-amber pill-solid",
  decision: "pill-amber",
  review: "pill-blue",
  failed: "pill-red",
  merged: "pill-violet",
  closed: "pill-muted",
};

/** An item's state ("Ready to review", "Released"), with what its report concluded as a chip beside it. */
export function ItemPill({ item, inTriage = false }: { item: Item; inTriage?: boolean }) {
  if (item.state === "approval" && withPi(item) && !inTriage) return <HandoffChip handoff={item.latestHandoff} />;
  const failedRelease = item.state === "failed" && isReleaseMode(item.latestWork.mode);
  const active = activeRun(item);
  const verdict = (item.state === "review" || (item.state === "closed" && item.verdict !== "needs_decision")) && item.verdict !== "unknown" ? VERDICT_LABELS[item.verdict] : null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {item.state === "released" || item.state === "partial" ? (
        <ReleasePill partial={item.state === "partial"} />
      ) : (
        <span className={`pill ${PILL_CLASSES[item.state]}`}>
          {item.state === "running" ? (
            <LoaderCircle aria-hidden className="size-3 animate-spin motion-reduce:animate-none" />
          ) : (
            <span aria-hidden className="size-1.5 rounded-full bg-current" />
          )}
          {active
            ? workingOn(active)
            : failedRelease
              ? "Release failed"
              : item.state === "closed" && item.latestWork.mode === "command" && item.latestWork.status === "succeeded" && item.latestWork.closedAt === null
                ? "Succeeded"
                : isPastFailure(item) && item.latestWork.closedAt === null
                  ? "Failed, since succeeded"
                  : ITEM_STATE_LABELS[item.state]}
        </span>
      )}
      {verdict && <span className="chip">{verdict}</span>}
      {!inTriage && item.latestHandoff && <HandoffChip handoff={item.latestHandoff} />}
    </span>
  );
}

function ItemMeta({ item, job, now, title }: { item: Item; job: Job | undefined; now: number; title?: string }) {
  const { reference } = itemFields(item.root);
  const changes = item.withChanges?.commits ?? 0;
  const delay = runDelaySummary(item.latest, now);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-fog">
      {reference && <span className="font-mono text-xs wrap-anywhere text-bone">{reference}</span>}
      <span className="wrap-anywhere">{title && title === job?.name ? `#${item.id}` : job?.name ?? "Deleted job"}</span>
      <span aria-hidden>·</span>
      <time dateTime={item.latest.createdAt} title={dateTime(item.latest.createdAt)}>{relativeTime(item.latest.createdAt, now)}</time>
      {delay && (
        <>
          <span aria-hidden>·</span>
          <span className="text-amber">{delay}</span>
        </>
      )}
      {item.runs.length > 1 && (
        <>
          <span aria-hidden>·</span>
          <span>{item.runs.length} runs</span>
        </>
      )}
      {changes > 0 && (
        <>
          <span aria-hidden>·</span>
          <span>
            {changes} commit{changes === 1 ? "" : "s"}
          </span>
        </>
      )}
      {item.replied && (
        <>
          <span aria-hidden>·</span>
          <span>Replied</span>
        </>
      )}
    </span>
  );
}

export function ReleaseChecks({ item, job, now }: { item: Item; job?: Job | null; now: number }) {
  const { recheckedAt, recheckError } = item.latestWork;
  const schedule = !job?.verifyCommand ? "No verify command"
    : !job.autoReverify ? "Periodic checks off"
    : !job.enabled ? "Periodic checks paused" : "Checks every 15 min";
  return (
    <span className="flex flex-wrap items-baseline gap-x-2 text-[12px] text-fog">
      <span>{schedule}</span>
      {recheckedAt && <span>Last checked {relativeTime(recheckedAt, now)}</span>}
      {recheckError && <span className="break-words text-coral">Check failed: {recheckError}</span>}
    </span>
  );
}

/** A compact, linked row for an item. */
export function ItemRow({ item, job, jobs }: { item: Item; job: Job | undefined; jobs?: Map<number, Job> }) {
  const now = useNow(30_000);
  const title = itemTitle(item, job?.name);
  const active = activeRun(item);
  const result = !active && !isPendingRelease(item) ? evidence(item) : null;
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 wrap-anywhere @2xl:grid-cols-[13rem_minmax(0,1fr)_auto]">
      <Link
        to={`/runs/${active?.id ?? item.id}`}
        className="col-span-full grid grid-cols-subgrid items-center gap-y-1.5 px-3 py-3 outline-offset-[-2px] transition-colors hover:bg-inkwell/70 @2xl:px-4"
      >
        <span className="col-span-2 @2xl:col-span-1">
          <ItemPill item={item} />
        </span>
        <span className="grid min-w-0 gap-1">
          <span className="line-clamp-2 text-sm leading-snug font-semibold text-bone">{title}</span>
          {active && <span className="truncate text-[13px] text-amber">{workerName(active)} · Run #{active.id}</span>}
          {result && <span className="text-[13px] text-fog">{result}</span>}
          <ItemMeta item={item} job={job} now={now} title={title} />
          {isPendingRelease(item) && (
            <>
              <span className="text-sm text-bone">
                {item.latestWork.stillToShip?.split("\n").join(" · ") ?? "Waiting for verification"}
              </span>
              <ReleaseChecks item={item} job={job} now={now} />
            </>
          )}
        </span>
        <ChevronRight aria-hidden className="size-4 text-fog" />
      </Link>
      {isPendingRelease(item) && <RelatedWork item={item} jobs={jobs} />}
      {!active && <Submission payload={item.root.payload} inboxItem={item.id} className="col-span-full -mt-2 px-3 pb-2 @2xl:col-start-2 @2xl:pr-4 @2xl:pl-0" />}
    </li>
  );
}

/** Items as linked rows; a job's past failures, folded into a group, take one row. */
export function ItemList({ items, jobs }: { items: (Item | ItemGroup)[]; jobs: Map<number, Job> }) {
  return (
    <ul className="@container divide-y divide-steel/40 border-y border-steel/40">
      {items.map((entry) =>
        isGroup(entry) ? (
          <PastFailuresRow key={`past-${entry.jobId}`} group={entry} job={jobs.get(entry.jobId)} jobs={jobs} />
        ) : (
          <ItemRow key={entry.root.id} item={entry} job={jobs.get(entry.root.jobId)} jobs={jobs} />
        ),
      )}
    </ul>
  );
}

/** What the Inbox's selection needs from a card: which items are ticked, and which a chat card points at. */
export interface Selection {
  selected: ReadonlySet<number>;
  plans?: Record<string, { title: string; detail: string }>;
  close: (items: Item[]) => Promise<void>;
  busy: boolean;
  openPi?: (item: Item, title: string) => void;
  /** Ticks or unticks these items. */
  select: (items: Item[], on: boolean) => void;
  /** Items the chat card under the pointer names. */
  pointed: ReadonlySet<number>;
}

/** A checkbox that can be half-ticked: some, not all, of what it stands for. */
export function Tick({ checked, partial = false, label, onChange }: { checked: boolean; partial?: boolean; label: string; onChange: (on: boolean) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = partial && !checked;
  }, [partial, checked]);
  // The label widens what a finger can hit; the box itself stays small.
  return (
    <label className="tick">
      <input ref={ref} type="checkbox" aria-label={label} checked={checked} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

/** Lists carry only a headline. Fetch the full report only while someone is reading it. */
function ReportBody({ run }: { run: Run }) {
  const { data, error, refresh } = usePoll(() => api.run(run.id), null, [run.id]);
  if (data?.summary) return <Markdown text={data.summary} />;
  return (
    <div className="text-[13px] text-fog" aria-busy={!data && !error}>
      {run.summaryHeadline}
      {error && <button type="button" className="btn btn-ghost btn-sm ml-2" onClick={() => void refresh()}>Retry loading report</button>}
    </div>
  );
}

function InboxReport({ run, detail, title }: { run: Run; detail: boolean; title: string }) {
  const [open, setOpen] = useState(detail);
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1 text-sm">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex min-h-9 cursor-pointer items-center gap-1 justify-self-start text-[13px] font-semibold text-fog hover:text-bone">
        <ChevronRight aria-hidden className={`size-3.5 ${open ? "rotate-90" : ""}`} />
        {run.mode === "propose" ? "Agent proposal" : "Agent report"} · #{run.id}
      </button>
      {open ? <ReportBody run={run} /> : run.summaryHeadline !== title && <p className="line-clamp-2 text-fog">{run.summaryHeadline}</p>}
    </div>
  );
}

/** A waiting item, either in the detail pane or inline with the queue. */
export function WaitingCard({ item, job, jobs, onChanged, selection, inTriage = false, detail = false }: {
  jobs?: Map<number, Job>;
  item: Item;
  job: Job | undefined;
  onChanged: () => void;
  selection: Selection;
  inTriage?: boolean;
  detail?: boolean;
}) {
  const now = useNow(30_000);
  const [busy, setBusy] = useState<"approve" | "dismiss" | "propose" | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const run = itemRun(item);
  const selected = selection.selected.has(item.id);
  const selecting = selection.selected.size > 0;
  const handedOff = withPi(item);
  const act = async (kind: "approve" | "dismiss" | "propose", action: () => Promise<unknown>) => {
    setBusy(kind);
    setError(null);
    try {
      await action();
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusy(null);
    }
  };
  const { kind } = itemFields(item.root);
  const paused = job?.enabled === false;
  const plan = !handedOff && (item.state === "failed" || item.state === "approval") ? selection.plans?.[item.latest.id] : undefined;
  const failed = item.state === "failed";
  const failedRelease = failed && isReleaseMode(item.latestWork.mode);
  const proposal = item.state === "approval" ? latestProposal(item) : null;
  const proposalHeadline = proposal?.status === "succeeded" ? proposal.summaryHeadline : null;
  const proposalFailed = proposal && (proposal.status === "failed" || proposal.status === "timed_out");
  const canPropose = !handedOff && item.state === "approval" && run.mode !== "command" && job?.kind !== "command" && !proposalHeadline;
  const report = item.state === "approval" ? proposal : run;
  const failure = failed && failureText(item);
  const checks = item.withChanges?.checkStatus;
  const release = item.canRelease && !handedOff && !failedRelease && job;
  const title = itemTitle(item, job?.name);
  const heldByBatch = item.batch && (item.batch.id === item.id ? item.batch.outcome !== "active" : item.batch.outcome !== "split");
  return (
    <li
      aria-busy={busy !== null}
      className={`min-w-0 wrap-anywhere ${detail ? "flex flex-1 flex-col gap-3 p-5" : "grid grid-cols-1 gap-2 px-3 py-4"} ${inTriage ? "border-t border-steel/40" : ""} ${selected ? "bg-amber/5" : ""} ${selection?.pointed.has(item.id) ? "pointed pointed-inside" : ""}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        {!detail && (
          <Tick checked={selection.selected.has(item.id)} label={`Select: ${title}`} onChange={(on) => selection.select([item], on)} />
        )}
        <ItemPill item={item} inTriage={inTriage} />
        <FlowLink run={item.latestWork} />
        {kind && <span className="text-[13px] text-fog capitalize">{kind}</span>}
        {!handedOff && item.state === "approval" && (
          <span className={`text-[13px] ${paused ? "text-amber" : "text-fog"}`}>
            {paused
              ? "Job is paused. Resume it to start."
              : run.mode === "command"
                ? `Command in ${job ? repoName(job.repoPath) : "directory"}`
                : `${agentLabel(run.agentOverride ? run.agent : (job?.effectiveAgent ?? run.agent))} · ${job ? repoName(job.repoPath) : "repo"}`}
          </span>
        )}
      </div>
      <Link to={`/runs/${item.id}`} className="group col-start-1 grid min-w-0 gap-1">
        <span className={`leading-snug font-semibold wrap-anywhere text-bone group-hover:text-amber ${detail ? "text-[18px]" : "line-clamp-2 text-[15px]"}`}>
          {title}{detail && <ArrowUpRight aria-hidden className="ml-1 inline size-4 text-fog" />}
        </span>
        <ItemMeta item={item} job={job} now={now} title={title} />
      </Link>
      {failedRelease && (
        <p className="flex items-center gap-2 text-sm font-medium text-amber">
          <AlertTriangle aria-hidden className="size-4 shrink-0" /> Check live state before releasing again
        </p>
      )}
      {item.batch?.id === item.id && item.batch.outcome === "active" && (
        <Link className="w-fit text-[13px] font-medium text-amber hover:underline" to={`/runs/${item.id}#batch`}>
          Review batch · {item.batch.members.length} items →
        </Link>
      )}
      {plan && <Link to={`/runs/${item.latest.id}#latest`} className="grid gap-1 text-sm hover:underline">
        <span className="font-medium text-amber">{plan.title}</span>
        {plan.detail && <span className="text-fog">{plan.detail}</span>}
      </Link>}
      {!handedOff && <RelatedWork item={item} jobs={jobs} />}
      {item.state === "review" && job && !item.canRelease && !job.releaseInstructions && <p className="text-[13px] text-fog">Branch only. No release step configured.</p>}
      {failure && failure !== title && <p className={`text-sm leading-relaxed text-coral ${detail ? "max-w-[72ch]" : "line-clamp-2"}`}>{failure}</p>}
      {isPendingRelease(item) && <ReleaseChecks item={item} job={job} now={now} />}
      {item.withChanges && (
        <p className={`font-mono text-[12px] ${checks === "passed" ? "text-green" : checks === "failed" ? "text-red" : "text-fog"}`}>
          {item.withChanges.headCommit?.slice(0, 10)} {checks ? `Checks ${checks}` : "No check result"}
        </p>
      )}
      {item.latestWork.autoReleaseNote && <p className="text-[13px] text-amber">{item.latestWork.autoReleaseNote}</p>}
      <Submission payload={item.root.payload} inboxItem={detail ? undefined : item.id} className="-my-1" />
      {report?.summaryHeadline && report.mode !== "command" && (
        <InboxReport key={report.id} run={report} detail={detail} title={title} />
      )}
      {proposalFailed && !handedOff && (
        <p className="text-[12.5px] text-fog">
          Couldn't prepare a proposal ({proposal.error ?? "failed"}). Open to retry or start anyway.
        </p>
      )}
      {!handedOff && item.state === "approval" && run.mode === "command" && job?.command && (
        <code className="block rounded-lg bg-abyss px-3 py-2 text-[13px] whitespace-pre-wrap">{job.command}</code>
      )}
      <div className={detail ? "sticky bottom-0 -mx-5 -mb-5 mt-auto border-t border-steel/40 bg-inkwell px-5 py-3" : "pt-1"}>
        <ErrorNote error={error} />
        {!handedOff && item.state === "approval" && job?.autoRelease && (
          <p className="mb-2 text-[13px] text-amber">This job can release automatically after checks pass.</p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {!handedOff && !inTriage && !heldByBatch && selection.openPi && !selecting && (
            <button className="btn btn-pi btn-sm mr-auto" type="button" disabled={busy !== null}
              aria-label={`Open ${title} in Pi`} onClick={() => selection.openPi?.(item, title)}>
              <Terminal aria-hidden className="size-3.5" /> Open in Pi
            </button>
          )}
          {handedOff && !selecting && <ReturnToJobs ids={[item.latestHandoff.id]} onReturned={onChanged} />}
          {handedOff && !inTriage && !selecting && <OpenSession handoff={item.latestHandoff} disabled={busy !== null} />}
          {item.state === "approval" ? (
            <>
              {!selecting && !handedOff && <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void act("dismiss", () => api.dismissRun(run.id, approvalGuard(item, job)))}>
                {busy === "dismiss" ? "Dismissing…" : "Dismiss"}
              </button>}
              {!selecting && canPropose && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy !== null}
                  onClick={() => void act("propose", () => api.proposeRun(run.id))}
                >
                  <Sparkles aria-hidden className="size-3.5" />
                  {busy === "propose" ? "Reviewing…" : "Review first"}
                </button>
              )}
              {!handedOff && proposal && <Link to={`/runs/${item.id}#latest`} className="btn btn-primary btn-sm">Review</Link>}
              {!selecting && !handedOff && !proposal && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy !== null || paused}
                  onClick={() => void act("approve", () => api.approveRun(run.id, undefined, undefined, approvalGuard(item, job)))}
                >
                  <Check aria-hidden className="size-3.5" />
                  {busy === "approve" ? "Starting…" : "Start"}
                </button>
              )}
            </>
          ) : (
            <>
              {!selecting && canClose(item) && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null || selection.busy}
                  onClick={() => void selection.close([item])}>
                  {closeLabel(item)}
                </button>
              )}
              {failed && <Link to={`/runs/${item.latestWork.id}#log`} className="btn btn-ghost btn-sm">View log</Link>}
              {release && <Link to={`/runs/${item.id}#release`} className="btn btn-ghost btn-sm">Review release</Link>}
              {!handedOff && item.state === "decision" ? (
                <Link to={`/runs/${item.id}#latest`} className="btn btn-primary btn-sm">
                  <CornerDownRight aria-hidden className="size-3.5" />
                  Continue
                </Link>
              ) : (
                <Link to={`/runs/${item.id}${!failed && item.withChanges ? "#changes" : ""}`} className="btn btn-primary btn-sm">
                  {failedRelease ? "Check release" : failed ? "See what failed" : item.withChanges ? "Review changes" : "Review"}
                </Link>
              )}
            </>
          )}
        </div>
      </div>
    </li>
  );
}

function OpenSession({ handoff, disabled }: { handoff: HandoffSummary; disabled?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  if (canResume(handoff)) return <ResumeInPi handoff={handoff} />;
  if (!handoff.alive) return null;
  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      await openHandoffSession(handoff);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm" disabled={disabled || busy} onClick={() => void open()}>
        <ExternalLink aria-hidden className="size-3.5" />
        {busy ? "Opening…" : focusLabel(handoff)}
      </button>
      <ErrorNote error={error} />
    </>
  );
}

export function TriageCard({ group, jobs, selection, onChanged, detail = false }: {
  detail?: boolean;
  group: TriageGroup;
  jobs: Map<number, Job>;
  selection: Selection;
  onChanged: () => void;
}) {
  const now = useNow(30_000);
  const [open, setOpen] = useState(false);
  const { items } = group;
  const handoff = items[0]!.latestHandoff;
  const repos = new Set(items.map((item) => jobs.get(item.root.jobId)?.repoPath));
  const repo = repos.size === 1 ? repos.values().next().value : null;
  const ticked = items.filter((item) => selection.selected.has(item.id)).length;
  const failures = items.filter((item) => item.state === "failed");
  return (
    <li className={`min-w-0 ${ticked ? "bg-amber/5" : ""} ${!open && items.some((item) => selection.pointed.has(item.id)) ? "pointed pointed-inside" : ""}`}>
      <div className={`flex flex-wrap items-center gap-3 ${detail ? "p-5" : "px-3 py-4"}`}>
        {!detail && <Tick
          checked={ticked === items.length}
          partial={ticked > 0}
          label={`Select all ${items.length} items in Pi session ${handoff.tmuxTarget}`}
          onChange={(on) => selection.select(items, on)}
        />}
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="grid min-w-0 flex-1 basis-48 cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-1 text-left hover:text-amber">
          <ChevronRight aria-hidden className={`mt-1 row-span-3 size-4 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />
          <span className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">
            Held by interactive Pi · {items.length} items
            {failures.length > 0 && <span className="text-[12.5px] text-red">{failures.length} failed{failures.some((item) => isReleaseMode(item.latestWork.mode)) && " · Check release"}</span>}
          </span>
          <span className="text-[12.5px] break-words text-fog">
            {repo ? repoName(repo) : repos.size > 1 ? `${repos.size} repos` : "Deleted job"} · {handoffStatus(handoff)} · {formatTmuxTarget(handoff.tmuxTarget)} · Started {relativeTime(handoff.createdAt, now)}
          </span>
          <span className="text-[12.5px] leading-snug break-words text-bone/85">
            Owned by your Pi terminal. Return to the Inbox to start or combine.
          </span>
        </button>
        {!selection.selected.size && (
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <OpenSession handoff={handoff} />
            <ReturnToJobs ids={items.map((item) => item.latestHandoff.id)} bulk onReturned={onChanged} />
          </div>
        )}
      </div>
      {open && (
        <ul>
          {items.map((item) => (
            <WaitingCard key={item.id} item={item} job={jobs.get(item.root.jobId)} selection={selection} onChanged={onChanged} inTriage />
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * A job that keeps failing, as one card: how many failures wait, what most of them say, the newest to
 * look at, and Close for the lot. Its failures list underneath, each with a tick, when opened.
 */
export function FailingCard({
  group,
  job,
  selection,
  detail = false,
}: {
  detail?: boolean;
  group: ItemGroup;
  job: Job | undefined;
  selection: Selection;
}) {
  const now = useNow(30_000);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const { items } = group;
  const newest = items.at(-1)!;
  const common = commonFailure(items);
  const ticked = items.filter((item) => selection.selected.has(item.id)).length;
  const name = job?.name ?? "Deleted job";
  return (
    <li
      aria-busy={closing}
      className={`min-w-0 ${detail ? "flex flex-1 flex-col gap-3 p-5" : "grid grid-cols-1 gap-2 px-3 py-4"} ${ticked ? "bg-amber/5" : ""} ${items.some((item) => selection.pointed.has(item.id)) ? "pointed pointed-inside" : ""}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        {!detail && <Tick
          checked={ticked === items.length}
          partial={ticked > 0}
          label={`Select all ${items.length} failures of ${name}`}
          onChange={(on) => selection.select(items, on)}
        />}
        <span className="pill pill-red">
          <span aria-hidden className="size-1.5 rounded-full bg-current" />
          Failed {items.length} times
        </span>
      </div>
      <div className="grid gap-1.5">
        <span className={`leading-snug font-semibold text-bone ${detail ? "text-[18px]" : "text-[15px]"}`}>{name}</span>
        <span className="text-[13px] text-fog">
          First {relativeTime(items[0]!.latest.createdAt, now)} · latest {relativeTime(newest.latest.createdAt, now)}
        </span>
      </div>
      {common && (
        <p className={`text-sm leading-relaxed text-coral ${detail ? "max-w-[72ch]" : "line-clamp-2"}`}>
          {common.text}
          {common.count < items.length && <span className="text-fog"> · {common.count} of them</span>}
        </p>
      )}
      <div className={`flex flex-wrap items-center justify-end gap-1.5 ${detail && !open ? "mt-auto border-t border-steel/40 pt-3" : "pt-1"}`}>
        <button type="button" className="btn btn-sm mr-auto px-0 text-fog hover:text-bone" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronDown aria-hidden className={`size-3.5 transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
          {open ? "Hide them" : `Show all ${items.length}`}
        </button>
        {!selection.selected.size && items.every(canClose) && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={closing || selection.busy}
            onClick={() => {
              setClosing(true);
              void selection.close(items).finally(() => setClosing(false));
            }}
          >
            {closing ? "Closing…" : `Close all ${items.length}`}
          </button>
        )}
        <Link to={`/runs/${itemRun(newest).id}`} className={`btn btn-sm ${selection.selected.size ? "btn-ghost" : "btn-primary"}`}>
          See the latest
        </Link>
      </div>
      {open && (
        <ul className="divide-y divide-steel/40 border-t border-steel/40">
          {[...items].reverse().map((item) => (
            <li key={item.id} className={`flex flex-wrap items-center gap-3 px-3 py-2 ${selection.selected.has(item.id) ? "bg-amber/5" : ""} ${selection.pointed.has(item.id) ? "pointed pointed-inside" : ""}`}>
              <Tick
                checked={selection.selected.has(item.id)}
                label={`Select run #${itemRun(item).id}`}
                onChange={(on) => selection.select([item], on)}
              />
              {item.latestHandoff && <HandoffChip handoff={item.latestHandoff} />}
              <Link to={`/runs/${itemRun(item).id}`} className="grid min-w-0 flex-1 gap-0.5 hover:text-amber">
                <span className="line-clamp-2 text-sm">{failureText(item) ?? "Failed"}</span>
                <span className="text-[12px] text-fog">
                  Run #{itemRun(item).id} · {relativeTime(item.latest.createdAt, now)}
                  {item.runs.length > 1 && ` · ${item.runs.length} runs`}
                </span>
              </Link>
              <Submission payload={item.root.payload} inboxItem={item.id} className="-mt-2 basis-full pl-7" />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** A job's past failures (closed, or superseded by a later success) as one row among recent items; opening it lists them. */
function PastFailuresRow({ group, job, jobs }: { group: ItemGroup; job: Job | undefined; jobs: Map<number, Job> }) {
  const now = useNow(30_000);
  const [open, setOpen] = useState(false);
  const { items } = group;
  const recovered = items.every((item) => item.latestWork.closedAt === null);
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-3 py-3 text-left transition-colors hover:bg-inkwell/70 @2xl:grid-cols-[13rem_minmax(0,1fr)_auto] @2xl:px-4"
      >
        <span className="col-span-2 @2xl:col-span-1">
          <span className="pill pill-muted">
            <span aria-hidden className="size-1.5 rounded-full bg-current" />
            {items.length} past failures
          </span>
        </span>
        <span className="grid min-w-0 gap-1">
          <span className="truncate text-[14px] leading-snug font-semibold text-bone">{job?.name ?? "Deleted job"}</span>
          <span className="text-[12px] text-fog">
            {recovered ? "It has succeeded since" : "Closed, or it has succeeded since"} · latest {relativeTime(items[0]!.latest.createdAt, now)}
          </span>
        </span>
        <ChevronDown aria-hidden className={`size-4 text-fog transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <ul className="divide-y divide-steel/30 border-t border-steel/30 bg-midnight/40">
          {items.map((item) => (
            <ItemRow key={item.id} item={item} job={jobs.get(item.root.jobId)} />
          ))}
        </ul>
      )}
    </li>
  );
}
