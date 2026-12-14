import { Check, ChevronDown, ChevronRight, CornerDownRight, ExternalLink, LoaderCircle, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { HandoffChip, ReturnToJobs } from "@/components/Handoff";
import { Submission } from "@/components/Submission";
import { ErrorNote, ReleasePill } from "@/components/ui";
import { agentLabel, api, isReleaseMode, type HandoffSummary, type Job } from "@/lib/api";
import { relativeTime, repoName, runDelaySummary } from "@/lib/format";
import { focusLabel, handoffStatus, openHandoffSession } from "@/lib/handoff";
import { commonFailure, failureText, isGroup, withPi, type ItemGroup, type TriageGroup } from "@/lib/inbox";
import { ITEM_STATE_LABELS, isPastFailure, isPendingRelease, itemFields, itemRun, itemTitle, latestProposal, type Item, type ItemState } from "@/lib/items";
import { VERDICT_LABELS } from "@/lib/report";
import { useNow } from "@/lib/usePoll";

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
  const failedRelease = item.state === "failed" && isReleaseMode(item.latestWork.mode);
  const proposing =
    item.state === "running" && item.runs.some((r) => r.mode === "propose" && (r.status === "queued" || r.status === "running"));
  const verdict = (item.state === "review" || item.state === "closed") && item.verdict !== "unknown" ? VERDICT_LABELS[item.verdict] : null;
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
          {proposing
            ? "Preparing proposal"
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

function ItemMeta({ item, job, now }: { item: Item; job: Job | undefined; now: number }) {
  const { reference } = itemFields(item.root);
  const changes = item.withChanges?.commits ?? 0;
  const delay = runDelaySummary(item.latest, now);
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-fog">
      {reference && <span className="chip chip-mono">{reference}</span>}
      <span className="truncate">{job?.name ?? "Deleted job"}</span>
      <span aria-hidden>·</span>
      <span>{relativeTime(item.latest.createdAt, now)}</span>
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
export function ItemRow({ item, job }: { item: Item; job: Job | undefined }) {
  const now = useNow(30_000);
  const liveHeadline =
    item.state === "running"
      ? item.runs.find((r) => r.status === "running")?.live?.headline ?? null
      : null;
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 sm:grid-cols-[230px_minmax(0,1fr)_auto]">
      <Link
        to={`/runs/${item.id}`}
        className="col-span-full grid grid-cols-subgrid items-center gap-y-1.5 px-4 py-3 transition-colors duration-150 hover:bg-inkwell/70 sm:px-5"
      >
        <span className="col-span-2 sm:col-span-1">
          <ItemPill item={item} />
        </span>
        <span className="grid min-w-0 gap-1">
          <span className="line-clamp-2 text-[14px] leading-snug font-semibold wrap-anywhere text-bone sm:truncate">{itemTitle(item, job?.name)}</span>
          {liveHeadline && <span className="truncate font-mono text-[12px] text-amber/90">{liveHeadline}</span>}
          <ItemMeta item={item} job={job} now={now} />
          {isPendingRelease(item) && (
            <>
              <span className="line-clamp-2 text-[13px] break-words text-bone">
                {item.latestWork.stillToShip?.split("\n").join(" · ") ?? "Waiting for verification"}
              </span>
              <ReleaseChecks item={item} job={job} now={now} />
            </>
          )}
        </span>
        <ChevronRight aria-hidden className="size-4 text-fog" />
      </Link>
      <Submission payload={item.root.payload} inboxItem={item.id} className="col-span-full -mt-2 px-4 pb-2 sm:col-start-2 sm:pr-5 sm:pl-0" />
    </li>
  );
}

/** Items as linked rows; a job's past failures, folded into a group, take one row. */
export function ItemList({ items, jobs }: { items: (Item | ItemGroup)[]; jobs: Map<number, Job> }) {
  return (
    <ul className="divide-y divide-steel/30 overflow-hidden rounded-[12px] border border-steel/30 bg-inkwell/30">
      {items.map((entry) =>
        isGroup(entry) ? (
          <PastFailuresRow key={`past-${entry.jobId}`} group={entry} job={jobs.get(entry.jobId)} jobs={jobs} />
        ) : (
          <ItemRow key={entry.root.id} item={entry} job={jobs.get(entry.root.jobId)} />
        ),
      )}
    </ul>
  );
}

/** What the Inbox's selection needs from a card: which items are ticked, and which a chat card points at. */
export interface Selection {
  selected: ReadonlySet<number>;
  /** Ticks or unticks these items. */
  select: (items: Item[], on: boolean) => void;
  /** Items the chat card under the pointer names. */
  pointed: ReadonlySet<number>;
}

/** A checkbox that can be half-ticked: some, not all, of what it stands for. */
function Tick({ checked, partial = false, label, onChange }: { checked: boolean; partial?: boolean; label: string; onChange: (on: boolean) => void }) {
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

/** A card for an item waiting on the owner, with the decision's buttons on it. */
export function WaitingCard({ item, job, onChanged, selection, inTriage = false }: {
  item: Item;
  job: Job | undefined;
  onChanged: () => void;
  selection?: Selection;
  inTriage?: boolean;
}) {
  const now = useNow(30_000);
  const [busy, setBusy] = useState<"approve" | "dismiss" | "close" | "propose" | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const run = itemRun(item);
  const selected = selection?.selected.has(item.id);
  const handedOff = withPi(item);
  const act = async (kind: "approve" | "dismiss" | "close" | "propose", action: () => Promise<unknown>) => {
    setBusy(kind);
    setError(null);
    try {
      await action();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBusy(null);
    }
  };
  const { kind } = itemFields(item.root);
  const paused = job?.enabled === false;
  const failed = item.state === "failed";
  const failedRelease = failed && isReleaseMode(item.latestWork.mode);
  const proposal = item.state === "approval" ? latestProposal(item) : null;
  const proposalHeadline = proposal?.status === "succeeded" ? proposal.summaryHeadline : null;
  const proposalFailed = proposal && (proposal.status === "failed" || proposal.status === "timed_out");
  const canPropose = !handedOff && item.state === "approval" && run.mode !== "command" && job?.kind !== "command" && !proposalHeadline;
  const detail = failed ? failureText(item) : item.state === "approval" ? null : run.summaryHeadline;
  const title = itemTitle(item, job?.name);
  return (
    <li
      aria-busy={busy !== null}
      className={`grid min-w-0 gap-x-5 gap-y-2 px-4 py-3 @3xl:grid-cols-[minmax(0,1fr)_auto] ${inTriage ? "border-t" : "rounded-[10px] border"} ${selected ? "border-amber/70 bg-amber/5" : failed ? "border-red/50 bg-red/5" : "border-steel/30 bg-inkwell/40"} ${selection?.pointed.has(item.id) ? "pointed" : ""}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        {selection && (
          <Tick checked={selection.selected.has(item.id)} label={`Select: ${title}`} onChange={(on) => selection.select([item], on)} />
        )}
        <ItemPill item={item} inTriage={inTriage} />
        {kind && <span className="chip capitalize">{kind}</span>}
        <span className="text-[12px] text-bone/70">
          {item.state === "approval"
            ? paused
              ? "Job is paused. Resume it to start."
              : run.mode === "command"
                ? `Command in ${job ? repoName(job.repoPath) : "directory"}`
                : `${agentLabel(run.agentOverride ? run.agent : (job?.effectiveAgent ?? run.agent))} · ${job ? repoName(job.repoPath) : "repo"}`
            : failedRelease
              ? "Check live state before releasing again"
              : null}
        </span>
      </div>
      <Link to={`/runs/${item.id}`} className="group col-start-1 grid min-w-0 gap-1">
        <span className="line-clamp-2 text-[15px] leading-snug font-semibold wrap-anywhere text-bone group-hover:text-amber">{title}</span>
        <ItemMeta item={item} job={job} now={now} />
      </Link>
      <Submission payload={item.root.payload} inboxItem={item.id} className="col-span-full -my-1" />
      {proposalHeadline && (
        <Link
          to={`/runs/${item.id}#latest`}
          className="col-span-full grid gap-1 border-l-2 border-amber/40 pl-3 text-[13px] leading-relaxed text-bone hover:border-amber"
        >
          <span className="text-[11px] font-bold tracking-wider text-amber uppercase">Agent proposal</span>
          <span className="line-clamp-3">{proposalHeadline}</span>
        </Link>
      )}
      {proposalFailed && !handedOff && (
        <p className="text-[12.5px] text-fog">
          Couldn't prepare a proposal ({proposal.error ?? "failed"}). Open to retry or start anyway.
        </p>
      )}
      {detail && <p className={`col-span-full line-clamp-2 text-[13px] leading-relaxed ${failed ? "text-red" : "text-fog"}`}>{detail}</p>}
      <ErrorNote error={error} />
      <div hidden={Boolean(selection?.selected.size)} className="@3xl:col-start-2 @3xl:row-start-1 @3xl:row-span-2 @3xl:self-center">
        <div className="flex w-full flex-wrap justify-end gap-2 sm:w-auto">
          {handedOff && <ReturnToJobs ids={[item.latestHandoff.id]} onReturned={onChanged} />}
          {handedOff && !inTriage && <OpenSession handoff={item.latestHandoff} disabled={busy !== null} />}
          {item.state === "approval" ? (
            <>
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void act("dismiss", () => api.cancelRun(run.id))}>
                {busy === "dismiss" ? "Dismissing…" : "Dismiss"}
              </button>
              {canPropose && (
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
              {!handedOff && !proposal && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy !== null || paused}
                  onClick={() => void act("approve", () => api.approveRun(run.id))}
                >
                  <Check aria-hidden className="size-3.5" />
                  {busy === "approve" ? "Starting…" : "Start"}
                </button>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy !== null}
                onClick={() => void act("close", () => api.markClosed(item.latestWork.id, true))}
              >
                {busy === "close" ? "Closing…" : "Close"}
              </button>
              {!handedOff && item.state === "decision" ? (
                <Link to={`/runs/${item.id}#latest`} className="btn btn-primary btn-sm">
                  <CornerDownRight aria-hidden className="size-3.5" />
                  Continue
                </Link>
              ) : (
                <Link to={`/runs/${item.id}`} className="btn btn-primary btn-sm">
                  {failed ? "See what failed" : "Review"}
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

export function TriageCard({ group, jobs, selection, onChanged }: {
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
    <li className={`min-w-0 rounded-[10px] border ${ticked ? "border-amber/70 bg-amber/5" : "border-steel/30 bg-inkwell/40"} ${!open && items.some((item) => selection.pointed.has(item.id)) ? "pointed" : ""}`}>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <Tick
          checked={ticked === items.length}
          partial={ticked > 0}
          label={`Select all ${items.length} items in Pi session ${handoff.tmuxTarget}`}
          onChange={(on) => selection.select(items, on)}
        />
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="grid min-w-0 flex-1 basis-48 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1 text-left hover:text-amber">
          <ChevronRight aria-hidden className={`row-span-2 size-4 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />
          <span className="flex flex-wrap items-center gap-2 text-[15px] font-semibold">
            With Pi · {items.length} items
            {failures.length > 0 && <span className="text-[12px] text-red">{failures.length} failed{failures.some((item) => isReleaseMode(item.latestWork.mode)) && " · Check release"}</span>}
          </span>
          <span className="text-[12px] break-words text-fog">
            {repo ? repoName(repo) : repos.size > 1 ? `${repos.size} repos` : "Deleted job"} · {handoffStatus(handoff)} · {handoff.tmuxTarget} · Started {relativeTime(handoff.createdAt, now)}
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
  onClose,
}: {
  group: ItemGroup;
  job: Job | undefined;
  selection: Selection;
  /** Closes these items; resolves when done. */
  onClose: (items: Item[]) => Promise<void>;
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
      className={`grid gap-3 rounded-[10px] border p-4 ${ticked ? "border-amber/70 bg-amber/5" : "border-red/50 bg-red/5"} ${items.some((item) => selection.pointed.has(item.id)) ? "pointed" : ""}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Tick
          checked={ticked === items.length}
          partial={ticked > 0}
          label={`Select all ${items.length} failures of ${name}`}
          onChange={(on) => selection.select(items, on)}
        />
        <span className="pill pill-red">
          <span aria-hidden className="size-1.5 rounded-full bg-current" />
          Failed {items.length} times
        </span>
      </div>
      <div className="grid gap-1.5">
        <span className="text-[15px] leading-snug font-semibold text-bone">{name}</span>
        <span className="text-[12px] text-fog">
          First {relativeTime(items[0]!.latest.createdAt, now)} · latest {relativeTime(newest.latest.createdAt, now)}
        </span>
      </div>
      {common && (
        <p className="line-clamp-2 text-[13px] leading-relaxed text-red">
          {common.text}
          {common.count < items.length && <span className="text-fog"> · {common.count} of them</span>}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto">
          <button type="button" className="btn btn-ghost col-span-2" aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronDown aria-hidden className={`size-3.5 transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
            {open ? "Hide them" : `Show all ${items.length}`}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={closing}
            onClick={() => {
              setClosing(true);
              void onClose(items).finally(() => setClosing(false));
            }}
          >
            {closing ? "Closing…" : `Close all ${items.length}`}
          </button>
          <Link to={`/runs/${itemRun(newest).id}`} className="btn btn-primary">
            See the latest
          </Link>
        </div>
      </div>
      {open && (
        <ul className="divide-y divide-steel/30 overflow-hidden rounded-[10px] border border-steel/30 bg-midnight/40">
          {[...items].reverse().map((item) => (
            <li key={item.id} className={`flex flex-wrap items-center gap-3 px-3 py-2 ${selection.pointed.has(item.id) ? "pointed pointed-inside" : ""}`}>
              <Tick
                checked={selection.selected.has(item.id)}
                label={`Select run #${itemRun(item).id}`}
                onChange={(on) => selection.select([item], on)}
              />
              {item.latestHandoff && <HandoffChip handoff={item.latestHandoff} />}
              <Link to={`/runs/${itemRun(item).id}`} className="grid min-w-0 flex-1 gap-0.5 hover:text-amber">
                <span className="truncate text-[13px] text-bone">{failureText(item) ?? "Failed"}</span>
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
        className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-4 py-3 text-left transition-colors duration-150 hover:bg-inkwell/70 sm:grid-cols-[210px_minmax(0,1fr)_auto] sm:px-5"
      >
        <span className="col-span-2 sm:col-span-1">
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
