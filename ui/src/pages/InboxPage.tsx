import { AlertTriangle, Inbox, MessagesSquare, Moon, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { InboxChat } from "@/components/InboxChat";
import { FailingCard, ItemList, WaitingCard, type Selection } from "@/components/Items";
import { ErrorNote, PageHeader, Skeleton } from "@/components/ui";
import { api, type Job } from "@/lib/api";
import { relativeTime } from "@/lib/format";
import { foldPastFailures, groupWaiting, isGroup, itemsOfRuns, sortWaiting, suggestedQuestions } from "@/lib/inbox";
import { WAITING_STATES, canClose, type Item, type ItemState } from "@/lib/items";
import { useInboxChat } from "@/lib/useInboxChat";
import { useItems } from "@/lib/useItems";
import { useNow, usePoll } from "@/lib/usePoll";

const RECENT_LIMIT = 20;
/** How long Undo is offered after a bulk close: later, the items may have moved on. */
const UNDO_MS = 30_000;

export function InboxPage() {
  const { items, jobs, jobList, error, refresh } = useItems();
  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<Error | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [bulkError, setBulkError] = useState<Error | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<number>>(new Set());
  const [closing, setClosing] = useState(false);
  // The runs last closed here, so one click reopens them.
  const [closedRuns, setClosedRuns] = useState<number[] | null>(null);
  // The runs the chat card under the pointer names.
  const [pointedRuns, setPointedRuns] = useState<number[] | null>(null);
  const chat = useInboxChat();
  const now = useNow(30_000);
  const health = usePoll(api.health, (latest) => (latest && (latest.settlesInMs ?? 0) > 0 ? 5000 : 30_000));
  const settlesInSec = Math.ceil((health.data?.settlesInMs ?? 0) / 1000);

  const watchJobs = jobList?.filter((job) => job.watchCommand && job.enabled) ?? [];
  const brokenWatches = watchJobs.filter((job) => job.watchError);
  const lastCheck = watchJobs
    .map((job) => job.watchCheckedAt)
    .filter((at): at is string => at !== null)
    .sort()
    .at(-1);

  const check = async () => {
    setChecking(true);
    setCheckError(null);
    setCheckNote(null);
    try {
      const results = await api.checkWatches();
      const started = results.reduce((sum, r) => sum + r.started, 0);
      const failed = results.filter((r) => r.error);
      setCheckNote(
        `${started === 0 ? "No new reports" : `${started} new report${started === 1 ? "" : "s"}`}${
          failed.length ? ` · ${failed.length} watch${failed.length === 1 ? "" : "es"} reported a problem` : ""
        }`,
      );
      await refresh();
    } catch (err) {
      setCheckError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setChecking(false);
    }
  };

  const pick = (states: readonly ItemState[]) => items?.filter((item) => states.includes(item.state)) ?? [];
  const waiting = useMemo(() => sortWaiting(items?.filter((item) => WAITING_STATES.includes(item.state)) ?? []), [items]);
  const approvals = waiting.filter((item) => item.state === "approval");
  const closable = waiting.filter(canClose);
  const selected = useMemo(() => new Set(closable.filter((item) => ticked.has(item.id)).map((item) => item.id)), [closable, ticked]);
  // A tick goes with its item when it stops waiting, so one that waits again later comes back unticked.
  if (selected.size !== ticked.size) setTicked(selected);
  const pointed = useMemo(() => (pointedRuns && items ? itemsOfRuns(items, pointedRuns) : new Set<number>()), [items, pointedRuns]);
  const selection: Selection = {
    selected,
    pointed,
    select: (which, on) =>
      setTicked((current) => {
        const next = new Set(current);
        for (const item of which) {
          if (on) next.add(item.id);
          else next.delete(item.id);
        }
        return next;
      }),
  };
  const running = pick(["running"]);
  const recent = foldPastFailures(pick(["released", "partial", "merged", "closed"]));
  const questions = useMemo(() => suggestedQuestions(waiting), [waiting]);
  const { setOpen: setChatOpen } = chat;
  const closeChat = useCallback(() => setChatOpen(false), [setChatOpen]);

  /** Closes these items at once, as Close does for one; Undo reopens them. */
  const close = async (which: Item[]) => {
    setBulkError(null);
    setClosing(true);
    try {
      const { changed, skipped } = await api.closeItems(
        which.map((item) => item.latestWork.id),
        true,
      );
      setClosedRuns(changed.length > 0 ? changed : null);
      setTicked(new Set());
      if (skipped.length > 0) setBulkError(new Error(skipped.map((s) => `Run #${s.runId} was left: ${s.reason}`).join("; ")));
    } catch (err) {
      setBulkError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setClosing(false);
      await refresh();
    }
  };

  const reopen = async (runIds: number[]) => {
    setBulkError(null);
    try {
      const { skipped } = await api.closeItems(runIds, false);
      setClosedRuns(null);
      if (skipped.length > 0) setBulkError(new Error(skipped.map((s) => `Run #${s.runId} stayed closed: ${s.reason}`).join("; ")));
    } catch (err) {
      setBulkError(err instanceof Error ? err : new Error(String(err)));
    }
    await refresh();
  };

  useEffect(() => {
    if (!closedRuns) return;
    const timer = window.setTimeout(() => setClosedRuns(null), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [closedRuns]);

  const bulk = async (action: "approve" | "dismiss") => {
    setBulkError(null);
    // One that can't start (its job is paused, say) doesn't stop the rest.
    const failures: string[] = [];
    for (const item of approvals) {
      const run = item.runs.find((r) => r.status === "awaiting_approval");
      if (!run) continue;
      try {
        await (action === "approve" ? api.approveRun(run.id) : api.cancelRun(run.id));
      } catch (err) {
        failures.push(`#${run.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failures.length > 0) setBulkError(new Error(failures.join("; ")));
    await refresh();
  };

  return (
    <>
      <PageHeader
        title="Inbox"
        meta={
          watchJobs.length > 0
            ? `${watchJobs.length} active watch${watchJobs.length === 1 ? "" : "es"}${lastCheck ? ` · checked ${relativeTime(lastCheck, now)}` : ""}`
            : undefined
        }
        actions={
          <>
            <button type="button" className="btn btn-ghost" aria-pressed={chat.open} onClick={() => chat.setOpen(!chat.open)}>
              <MessagesSquare aria-hidden className="size-3.5" />
              Ask about it
            </button>
            {watchJobs.length > 0 && (
              <button type="button" className="btn btn-ghost" disabled={checking} onClick={() => void check()}>
                <RefreshCw aria-hidden className={`size-3.5 ${checking ? "animate-spin motion-reduce:animate-none" : ""}`} />
                {checking ? "Checking…" : "Check now"}
              </button>
            )}
          </>
        }
      />
      <div className="grid gap-8">
        <ErrorNote error={checkError ?? bulkError ?? error} />
        {settlesInSec > 0 && (
          <div role="status" className="flex items-center gap-2.5 rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5 text-[13px] text-amber">
            <Moon aria-hidden className="size-4 shrink-0" />
            <span>
              Your Mac just woke from sleep — scheduled runs and watches wait about {settlesInSec}s to make sure it stays awake before starting.
            </span>
          </div>
        )}
        {brokenWatches.length > 0 && (
          <section aria-label="Watch errors" className="grid gap-2 rounded-[10px] border border-red/40 bg-red/10 px-3.5 py-2.5 text-[13px]">
            <p className="flex items-center gap-2 font-semibold text-red">
              <AlertTriangle aria-hidden className="size-4 shrink-0" />
              {brokenWatches.length === 1 ? "A watch stopped working" : `${brokenWatches.length} watches stopped working`}
            </p>
            <ul className="grid gap-1">
              {brokenWatches.map((job) => (
                <li key={job.id} className="truncate text-bone">
                  <Link to={`/jobs/${job.id}`} className="font-semibold underline hover:text-amber">
                    {job.name}
                  </Link>
                  <span className="text-fog">: {job.watchError}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {checkNote && (
          <p role="status" className="-mt-4 text-[13px] text-fog">
            {checkNote}
          </p>
        )}
        {closedRuns && (
          <p role="status" className="-mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-fog">
            {closedRuns.length === 1 ? "Closed 1 item. It is under Recent." : `Closed ${closedRuns.length} items. They are under Recent.`}
            <button type="button" className="font-semibold text-amber hover:underline" onClick={() => void reopen(closedRuns)}>
              Undo
            </button>
          </p>
        )}
        {items === null ? (
          <Skeleton rows={4} />
        ) : items.length === 0 ? (
          <Empty />
        ) : (
          <>
            {waiting.length > 0 ? (
              <Section
                title="Waiting for you"
                count={waiting.length}
                aside={
                  <div className="flex flex-wrap gap-2">
                    {closable.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => selection.select(closable, selected.size < closable.length)}
                      >
                        {selected.size < closable.length ? "Select all" : "Select none"}
                      </button>
                    )}
                    {approvals.length > 1 && (
                      <>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => window.confirm(`Dismiss all ${approvals.length} waiting runs without running them?`) && void bulk("dismiss")}
                        >
                          Dismiss all {approvals.length}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => window.confirm(`Start all ${approvals.length} waiting runs? Each one starts an agent.`) && void bulk("approve")}
                        >
                          Start all {approvals.length}
                        </button>
                      </>
                    )}
                  </div>
                }
              >
                <ul className="grid gap-3">
                  {groupWaiting(waiting).map((entry) =>
                    isGroup(entry) ? (
                      <FailingCard key={`failing-${entry.jobId}`} group={entry} job={jobs.get(entry.jobId)} selection={selection} onClose={close} />
                    ) : (
                      <WaitingCard
                        key={entry.root.id}
                        item={entry}
                        job={jobs.get(entry.root.jobId)}
                        selection={selection}
                        onChanged={() => void refresh()}
                      />
                    ),
                  )}
                </ul>
                {selected.size > 0 && (
                  <div role="region" aria-label="Selected items" className="save-bar flex flex-wrap items-center gap-3">
                    <span className="mr-auto text-[13px] font-semibold text-bone">{selected.size} selected</span>
                    <button type="button" className="btn btn-ghost" onClick={() => setTicked(new Set())}>
                      Clear
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={closing}
                      onClick={() => void close(closable.filter((item) => selected.has(item.id)))}
                    >
                      {closing ? "Closing…" : `Close ${selected.size}`}
                    </button>
                  </div>
                )}
              </Section>
            ) : (
              <p className="-mt-2 text-[14px] text-fog">Nothing needs you right now.</p>
            )}
            {running.length > 0 && <ItemSection title="In progress" items={running} jobs={jobs} />}
            {recent.length > 0 && (
              <Section
                title="Recent"
                aside={
                  <Link to="/runs" className="text-[12px] font-semibold text-fog hover:text-bone">
                    All runs →
                  </Link>
                }
              >
                <ItemList items={showAll ? recent : recent.slice(0, RECENT_LIMIT)} jobs={jobs} />
                {recent.length > RECENT_LIMIT && !showAll && (
                  <button type="button" className="btn btn-ghost justify-self-start" onClick={() => setShowAll(true)}>
                    Show {recent.length - RECENT_LIMIT} more
                  </button>
                )}
              </Section>
            )}
          </>
        )}
      </div>
      {chat.open && <InboxChat chatId={chat.chatId} setChatId={chat.setChatId} questions={questions} onClose={closeChat} onPoint={setPointedRuns} />}
    </>
  );
}

function Section({ title, count, aside, children }: { title: string; count?: number; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="section-label">
          {title}
          {count !== undefined && <span className="ml-1.5 text-amber">{count}</span>}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function ItemSection({ title, items, jobs }: { title: string; items: Item[]; jobs: Map<number, Job> }) {
  return (
    <Section title={title}>
      <ItemList items={items} jobs={jobs} />
    </Section>
  );
}

function Empty() {
  return (
    <div className="rounded-[12px] border border-dashed border-steel/50 px-6 py-12 text-center">
      <Inbox aria-hidden className="mx-auto size-8 text-fog" />
      <h2 className="mt-3 text-[16px] font-semibold">Nothing in the inbox</h2>
      <p className="mx-auto mt-1.5 max-w-[440px] text-[14px] text-fog">
        Runs from your jobs appear here, grouped by the report or task they were for. A watch adds new reports at its next
        check.
      </p>
      <Link to="/jobs" className="btn btn-ghost mt-5">
        Go to jobs
      </Link>
    </div>
  );
}
