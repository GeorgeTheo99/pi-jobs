import { AlertTriangle, Check, ChevronDown, Inbox, Layers, MessagesSquare, Moon, Play, RefreshCw, Target, Terminal, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useOutletContext } from "react-router-dom";
import { Findings } from "@/components/Findings";
import type { InboxContext } from "@/components/Layout";
import { AgentSelect } from "@/components/AgentSelect";
import { HandoffDialog, ReturnToJobs, type HandoffTarget } from "@/components/Handoff";
import { SideChat } from "@/components/SideChat";
import { InboxQueue } from "@/components/InboxQueue";
import { ItemList, type Selection } from "@/components/Items";
import { outcomeView } from "@/lib/outcomeProposal";
import { OpenInPi } from "@/components/OpenInPi";
import { ErrorNote, PageHeader, Skeleton } from "@/components/ui";
import { agentLabel, api, isReleaseMode, type AgentId, type ChatIntent, type Finding } from "@/lib/api";
import { setCachedChat } from "@/lib/chatState";
import { relativeTime, repoName } from "@/lib/format";
import { foldPastFailures, itemsOfRuns, sortWaiting, suggestedQuestions, withPi } from "@/lib/inbox";
import { WAITING_STATES, canClose, isPendingRelease, itemRun, type Item, type ItemState } from "@/lib/items";
import { useInboxChat } from "@/lib/useInboxChat";
import { useItemRows } from "@/lib/useItems";
import { useNow, usePoll } from "@/lib/usePoll";

const RECENT_LIMIT = 20;
/** How long Undo is offered after a bulk close: later, the items may have moved on. */
const UNDO_MS = 30_000;

const normalizeRepoPath = (repoPath: string) => repoPath.trim().replace(/\/+$/, "");
const normalizeBaseBranch = (baseRef: string | undefined) =>
  (baseRef ?? "")
    .trim()
    .replace(/^refs\/(?:heads|remotes\/origin)\//, "")
    .replace(/^origin\//, "");

export function InboxPage() {
  const navigate = useNavigate();
  const findings = useOutletContext<InboxContext>();
  const { items, jobs, jobList, error, refresh } = useItemRows(findings.work!);
  const actionable = findings.data ?? [];
  const [investigation, setInvestigation] = useState<{ finding: Finding; chatId: number | null } | null>(null);
  const closeInvestigation = useCallback(() => setInvestigation(null), []);
  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<Error | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [bulkError, setBulkError] = useState<Error | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<number>>(new Set());
  const [closing, setClosing] = useState(false);
  const [bulkActing, setBulkActing] = useState<"approve" | "dismiss" | "combine" | null>(null);
  const [triageTarget, setTriageTarget] = useState<HandoffTarget | null>(null);
  const [selectedAgent, setSelectedAgent] = useState<AgentId | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [grantRepos, setGrantRepos] = useState(true);
  const [commandText, setCommandText] = useState("");
  const [startingIntent, setStartingIntent] = useState<ChatIntent | null>(null);
  const startingChat = startingIntent !== null;
  const commandInputRef = useRef<HTMLInputElement>(null);
  const actionsToggle = useRef<HTMLButtonElement>(null);
  // The runs last closed here, so one click reopens them.
  const [closedRuns, setClosedRuns] = useState<number[] | null>(null);
  const [batchResult, setBatchResult] = useState<{ count: number; runId: number } | null>(null);
  // The runs the chat card under the pointer names.
  const [pointedRuns, setPointedRuns] = useState<number[] | null>(null);
  const chat = useInboxChat();
  const now = useNow(30_000);
  const health = usePoll(api.health, (latest) => (latest && (latest.settlesInMs ?? 0) > 0 ? 5000 : 30_000));
  const { data: settings } = usePoll(api.settings, null);
  const { data: piModels } = usePoll(api.piModels, null);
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
  const waitingCount = waiting.length + actionable.length;
  const heldCount = waiting.filter(withPi).length;
  const ownerCount = waitingCount - heldCount;
  const loading = (items === null && !error) || (findings.data === null && !findings.error);
  const approvals = waiting.filter((item) => item.state === "approval");
  const startable = approvals.filter((item) => !withPi(item) && jobs.get(item.root.jobId)?.enabled !== false);
  const selected = useMemo(() => new Set(waiting.filter((item) => ticked.has(item.id)).map((item) => item.id)), [waiting, ticked]);
  // A tick goes with its item when it stops waiting, so one that waits again later comes back unticked.
  if (selected.size !== ticked.size) setTicked(selected);
  if (!selected.size && expanded) setExpanded(false);
  if (!selected.size && commandText) setCommandText("");
  const selectedItems = useMemo(() => waiting.filter((item) => selected.has(item.id)), [waiting, selected]);
  const grouped = selectedItems.length > 1;
  const selectedClosable = useMemo(() => selectedItems.filter(canClose), [selectedItems]);
  const selectedApprovals = useMemo(() => selectedItems.filter((item) => item.state === "approval" && !withPi(item)), [selectedItems]);
  const selectedStartable = startable.filter((item) => selected.has(item.id));
  const held = selectedItems.filter(withPi);
  const selectedHandoffs = held.map((item) => item.latestHandoff.id);
  const liveSession = held.some(({ latestHandoff }) => latestHandoff.alive && latestHandoff.exitCode == null);
  const busy = startingChat || closing || bulkActing !== null;
  const selectedRepos = useMemo(
    () => [
      ...new Set(
        selectedItems
          .map((item) => jobs.get(item.root.jobId)?.repoPath)
          .filter((p): p is string => Boolean(p))
          .map(normalizeRepoPath),
      ),
    ],
    [selectedItems, jobs],
  );
  const waitingByRepo = useMemo(() => {
    const groups = new Map<string, { key: string; label: string; items: Item[] }>();
    for (const item of waiting) {
      const repoPath = jobs.get(item.root.jobId)?.repoPath;
      if (!repoPath) continue;
      const key = normalizeRepoPath(repoPath);
      const existing = groups.get(key);
      if (existing) existing.items.push(item);
      else groups.set(key, { key, label: repoName(key), items: [item] });
    }
    return [...groups.values()].sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label));
  }, [waiting, jobs]);
  const repoQuickFilters = useMemo(
    () => (waitingByRepo.length > 1 ? waitingByRepo.filter((g) => g.items.length >= 2) : []),
    [waitingByRepo],
  );
  const sameRepoKey = selectedRepos.length === 1 ? selectedRepos[0]! : null;
  const sameRepoLabel = sameRepoKey ? repoName(sameRepoKey) : null;
  const moreInSameRepo = useMemo(() => {
    if (!sameRepoKey) return [];
    const group = waitingByRepo.find((g) => g.key === sameRepoKey);
    return group ? group.items.filter((item) => !selected.has(item.id)) : [];
  }, [sameRepoKey, waitingByRepo, selected]);
  const canCombineSelected = useMemo(() => {
    if (selectedItems.length < 2 || !sameRepoKey) return false;
    let branch: string | null = null;
    for (const item of selectedItems) {
      const job = jobs.get(item.root.jobId);
      const run = itemRun(item);
      if (withPi(item) || item.root.jobId !== selectedItems[0].root.jobId || (item.batch && (item.batch.id === item.id || item.batch.outcome !== "split"))) return false;
      if (!job || job.kind === "command" || job.enabled === false || run.mode === "command" || isReleaseMode(item.latestWork.mode)) {
        return false;
      }
      const b = normalizeBaseBranch(job.baseRef);
      if (branch === null) branch = b;
      else if (branch !== b) return false;
    }
    return true;
  }, [selectedItems, sameRepoKey, jobs]);
  const anySelectedFailed = selectedItems.some((item) => item.state === "failed");
  const canApply = selectedHandoffs.length > 0 || canCombineSelected || selectedApprovals.length > 0 || selectedClosable.length > 0;
  const mayAutoRelease = selectedStartable.some((item) => jobs.get(item.root.jobId)?.autoRelease);
  const pointed = useMemo(() => (pointedRuns && items ? itemsOfRuns(items, pointedRuns) : new Set<number>()), [items, pointedRuns]);
  const selection: Selection = {
    openPi: (item, title) => setTriageTarget({ kind: "item", runId: item.latest.id, title }),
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
  const pending = items?.filter(isPendingRelease) ?? [];
  const recent = foldPastFailures(pick(["released", "merged", "closed"]));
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

  const bulk = async (
    action: "approve" | "dismiss",
    targets: Item[],
    agentOverride?: AgentId | null,
    note?: string,
  ) => {
    setBulkError(null);
    setBatchResult(null);
    setBulkActing(action);
    const trimmedNote = note?.trim() || undefined;
    // One that can't start (its job is paused, say) doesn't stop the rest.
    const failures: string[] = [];
    try {
      for (const item of targets) {
        const run = item.runs.find((r) => r.status === "awaiting_approval");
        if (!run) continue;
        try {
          if (action === "approve") {
            const job = jobs.get(item.root.jobId);
            const isCmd = job?.kind === "command" || run.mode === "command";
            const useOverride = agentOverride && !isCmd ? agentOverride : undefined;
            await api.approveRun(run.id, isCmd ? undefined : trimmedNote, useOverride);
          } else {
            await api.cancelRun(run.id);
          }
        } catch (err) {
          failures.push(`#${run.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (failures.length > 0) setBulkError(new Error(failures.join("; ")));
      setTicked(new Set());
      if (failures.length === 0) setCommandText("");
      await refresh();
    } finally {
      setBulkActing(null);
    }
  };

  const combineSelected = async () => {
    if (!canCombineSelected || bulkActing !== null || startingChat) return;
    setBulkError(null);
    setBatchResult(null);
    setBulkActing("combine");
    try {
      const runIds = selectedItems.map((item) => itemRun(item).id);
      const count = selectedItems.length;
      const res = await api.batchItems(runIds, {
        ...(commandText.trim() ? { instructions: commandText.trim() } : {}),
        ...(selectedAgent ? { agent: selectedAgent } : {}),
      });
      setBatchResult({ count, runId: res.run.id });
      setCommandText("");
      setTicked(new Set());
      await refresh();
    } catch (err) {
      setBulkError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setBulkActing(null);
    }
  };

  const applyPreset = (prompt: string) => {
    setCommandText(prompt);
    setExpanded(false);
    window.requestAnimationFrame(() => commandInputRef.current?.focus());
  };

  const previewPi = () => setTriageTarget({
    kind: "triage", runIds: selectedItems.map((item) => item.latest.id),
    note: commandText.trim(), agent: selectedAgent,
    title: `${selectedItems.length} selected · ${sameRepoLabel ?? selectedRepos.length + " repositories"}`,
  });

  const continueInItem = () => {
    const itemId = selectedItems[0].id;
    navigate(`/runs/${itemId}#latest`, { state: { itemId, draft: commandText.trim(), agent: selectedAgent } });
  };

  const startSelectedChat = async (intent: ChatIntent) => {
    const typed = commandText.trim();
    if (!grouped || startingChat || (intent === "action" && !typed)) return;
    const runIds = selectedItems.map((item) => itemRun(item).id);
    const runRefs = runIds.map((id) => `#${id}`).join(", ");
    const message = typed || (sameRepoLabel
      ? `Triage these ${selectedItems.length} selected items in ${sameRepoLabel} (runs ${runRefs}): check the repository read-only, spot duplicates, overlapping files or shared causes, and propose concrete action cards (combining with batch_items where appropriate, starting with scoping notes, following up, or closing).`
      : `Triage these ${selectedItems.length} selected items (runs ${runRefs}): inspect payloads, logs and repository context read-only, and propose concrete action cards.`);
    const shouldGrantRepos =
      selectedRepos.length > 0 && (intent === "triage" ? true : grantRepos);
    setBulkError(null);
    setBatchResult(null);
    setStartingIntent(intent);
    try {
      const created = await api.createChat(message, {
        inbox: true,
        runIds,
        intent,
        ...(shouldGrantRepos ? { grantItemRepos: true } : {}),
        ...(selectedAgent ? { agent: selectedAgent } : {}),
      });
      setCachedChat(created);
      setInvestigation(null);
      chat.setChatId(created.id);
      chat.setOpen(true);
      setCommandText("");
      setTicked(new Set());
    } catch (err) {
      setBulkError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setStartingIntent(null);
    }
  };

  return (
    <>
      <PageHeader
        title="Inbox"
        actions={
          <>
            {!selected.size && <OpenInPi scope="inbox" />}
            {pending.length > 0 && (
              <a href="#pending-releases" className="text-[13px] font-semibold text-amber hover:underline">
                Pending releases ({pending.length})
              </a>
            )}
            <button type="button" className="btn btn-ghost" aria-expanded={chat.open} onClick={() => { setInvestigation(null); chat.setOpen(!chat.open); }}>
              <MessagesSquare aria-hidden className="size-3.5" />
              {chat.open ? "Hide chat" : chat.chatId ? "Resume chat" : "Inbox chat"}
            </button>
            {watchJobs.length > 0 && (
              <button type="button" className="btn btn-ghost" title={lastCheck ? `Last watch check ${relativeTime(lastCheck, now)}` : undefined} disabled={checking} onClick={() => void check()}>
                <RefreshCw aria-hidden className={`size-3.5 ${checking ? "animate-spin motion-reduce:animate-none" : ""}`} />
                {checking ? "Checking…" : `Check ${watchJobs.length} watch${watchJobs.length === 1 ? "" : "es"}`}
              </button>
            )}
          </>
        }
      />
      <div className="grid grid-cols-1 gap-6">
        <ErrorNote error={checkError ?? bulkError ?? error} />
        {findings.error && <ErrorNote error={`Could not load findings: ${findings.error.message}`} />}
        {settlesInSec > 0 && (
          <div role="status" className="flex items-center gap-2.5 rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5 text-[13px] text-amber">
            <Moon aria-hidden className="size-4 shrink-0" />
            <span>
              Your Mac just woke up. Scheduled runs and watches resume in about {settlesInSec}s if it stays awake.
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
                <li key={job.id} className="wrap-anywhere text-bone">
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
            Closed {closedRuns.length} {closedRuns.length === 1 ? "item" : "items"}.
            <button type="button" className="font-semibold text-amber hover:underline" onClick={() => void reopen(closedRuns)}>
              Undo
            </button>
          </p>
        )}
        {batchResult && (
          <p role="status" className="-mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-fog">
            <span>Combined {batchResult.count} items into one batch run.</span>
            <Link to={`/runs/${batchResult.runId}`} className="font-semibold text-amber hover:underline">
              Open run #{batchResult.runId}
            </Link>
          </p>
        )}
        {!!findings.decisions?.length && <Section title="Decisions in Main Chat" count={findings.decisions.length}>
          {findings.decisions.map(d => <Link className="flex min-h-11 items-center text-amber hover:underline wrap-anywhere"
            key={d.id} to={`/?assignment=${d.id}`}>{d.title}</Link>)}
        </Section>}
        {loading ? (
          <Skeleton rows={4} />
        ) : !items?.length && !actionable.length ? (
          !error && !findings.error && !findings.decisions?.length && <Empty />
        ) : (
          <>
            {waitingCount > 0 ? (
              <Section
                title={ownerCount ? "Waiting for you" : "Held by Pi"}
                count={ownerCount || heldCount}
                extra={ownerCount && heldCount ? `${heldCount} held by Pi` : undefined}
                aside={(waiting.length > 1 || selected.size > 0) && (
                  <div role="group" aria-label="Select waiting items" className="flex min-w-0 flex-wrap items-center gap-1.5">
                    {repoQuickFilters.map((group) => {
                      const allInRepoSelected = group.items.every((item) => selected.has(item.id));
                      return (
                        <button
                          key={group.key}
                          type="button"
                          aria-pressed={allInRepoSelected}
                          title={`Select items in ${group.key}`}
                          className="btn btn-ghost btn-sm max-w-full whitespace-normal wrap-anywhere aria-pressed:border-amber/50 aria-pressed:bg-amber/10 aria-pressed:text-amber"
                          onClick={() => selection.select(group.items, !allInRepoSelected)}
                        >
                          {allInRepoSelected && <Check aria-hidden className="size-3.5 shrink-0" />}
                          Select {group.label} · {group.items.length}
                        </button>
                      );
                    })}
                    {waiting.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => selection.select(waiting, selected.size < waiting.length)}
                      >
                        {selected.size === waiting.length ? "Select none" : actionable.length ? "Select all items" : "Select all"}
                      </button>
                    )}
                    {selected.size > 0 && (
                      <a href="#selected-items" className="sr-only focus:not-sr-only focus:text-sm">Skip to selected items</a>
                    )}
                  </div>
                )}
              >
                {actionable.length > 0 && <Findings findings={actionable} jobs={jobs} refresh={findings.refresh}
                  investigate={(finding) => { closeChat(); setInvestigation({ finding, chatId: null }); }} />}
                {waiting.length > 0 && (
                  <InboxQueue waiting={waiting} jobs={jobs} selection={selection} onChanged={refresh} onClose={close} />
                )}
                {selected.size > 0 && (
                  <div id="selected-items" role="region" aria-label="Selected items" tabIndex={-1}
                    className="save-bar @container grid max-h-[70dvh] min-w-0 grid-cols-1 gap-2 overflow-y-auto rounded-[10px] border border-steel bg-inkwell px-3 pt-1.5 pb-3 wrap-anywhere shadow-lg"
                    onKeyDown={(e) => {
                      if (e.key !== "Escape" || !expanded || e.defaultPrevented || e.nativeEvent.isComposing) return;
                      setExpanded(false);
                      actionsToggle.current?.focus();
                    }}>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                      <div className="mr-auto flex min-w-20 flex-1 flex-wrap items-center gap-x-3">
                        <span aria-live="polite" className="text-sm font-semibold whitespace-nowrap text-amber tabular-nums">{selected.size} selected</span>
                        {moreInSameRepo.length > 0 && sameRepoLabel ? (
                          <button type="button" className="min-h-8 cursor-pointer text-left text-fog hover:text-bone hover:underline" onClick={() => selection.select(moreInSameRepo, true)}>
                            +{moreInSameRepo.length} more in {sameRepoLabel}
                          </button>
                        ) : (
                          <span className="truncate text-fog">{sameRepoLabel ?? (selectedRepos.length > 1 ? `${selectedRepos.length} repositories` : null)}</span>
                        )}
                      </div>
                      {!busy && selected.size <= 50 && (
                        <Link className="btn btn-ghost btn-sm text-bone" to={outcomeView}
                          state={{ outcomeDraft: { goal: "", success: "", itemIds: [...selected] } }}>
                          <Target aria-hidden className="size-4" /> Track outcome
                        </Link>
                      )}
                      <button type="button" className="btn btn-sm text-fog hover:bg-channel hover:text-bone @max-sm:px-2" aria-label="Clear" title="Clear selection" onClick={() => { setTicked(new Set()); setCommandText(""); }}>
                        <X aria-hidden className="size-4" /> <span className="hidden @sm:inline">Clear</span>
                      </button>
                    </div>
                    {selected.size > 50 && <p className="text-[13px] text-fog">Track up to 50 items per outcome.</p>}
                    <div className="flex flex-col gap-2 @4xl:flex-row">
                      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_min(38%,11rem)] items-center gap-2">
                        <input
                          ref={commandInputRef}
                          type="text"
                          aria-label="Note for selected items"
                          className="field min-w-0 bg-midnight"
                          value={commandText}
                          disabled={busy}
                          onChange={(e) => setCommandText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.ctrlKey && !e.metaKey) {
                              e.preventDefault();
                              if (!grouped) continueInItem();
                              else if (!liveSession) previewPi();
                            }
                          }}
                          placeholder="Note or instructions…"
                        />
                        <AgentSelect
                          ariaLabel="Agent for selected items"
                          className="field bg-midnight py-1"
                          value={selectedAgent}
                          defaultLabel={settings ? `Default (${agentLabel(settings.defaultAgent)})` : "Default agent"}
                          settings={settings}
                          piModels={piModels}
                          disabled={busy}
                          onChange={setSelectedAgent}
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 @max-[20rem]:gap-1 @max-[20rem]:[&>button]:px-1.5 @max-4xl:[&>button]:grow">
                        <button type="button" className="btn btn-primary btn-sm"
                          disabled={busy || liveSession} onClick={previewPi}
                          aria-describedby={grouped || liveSession ? "pi-selection-hint" : undefined}>
                          <Terminal aria-hidden className="hidden size-3.5 @md:block" />
                          Open in Pi
                        </button>
                        {!grouped ? (
                          <button type="button" className="btn btn-ghost btn-sm text-bone" disabled={busy} onClick={continueInItem}>
                            Continue in item
                          </button>
                        ) : (
                          <button type="button" className="btn btn-ghost btn-sm text-bone" disabled={busy}
                            aria-describedby="suggestions-hint" onClick={() => void startSelectedChat("triage")}>
                            <MessagesSquare aria-hidden className="hidden size-3.5 @md:block" />
                            {startingIntent === "triage" ? "Asking…" : "Get suggestions"}
                          </button>
                        )}
                        <button ref={actionsToggle} type="button" aria-expanded={expanded} aria-controls="selection-actions" className="btn btn-ghost btn-sm text-bone aria-expanded:bg-channel" onClick={() => setExpanded(!expanded)}>
                          Actions <ChevronDown aria-hidden className={`size-3.5 @max-[20rem]:hidden ${expanded ? "rotate-180" : ""}`} />
                        </button>
                      </div>
                    </div>
                    {(grouped || liveSession) && (
                      <div className="flex flex-wrap gap-x-3 text-xs text-fog @4xl:justify-end">
                        <span id="pi-selection-hint" className={liveSession ? "text-amber" : undefined}>{liveSession ? "Already in Pi. Deselect held items or return them under Actions." : "One Pi session, separate items."}</span>
                        {grouped && <span id="suggestions-hint">Suggestions use read-only chat.</span>}
                      </div>
                    )}
                    <div id="selection-actions" hidden={!expanded} className="[&_.btn-ghost]:text-bone">
                      <div className="grid grid-cols-1 gap-3 border-t border-steel/50 pt-3 text-[13px]">
                        {canApply && <div role="group" aria-label="Apply directly" className="flex flex-wrap items-center gap-2">
                          <span className="basis-full font-semibold text-fog @2xl:w-28 @2xl:basis-auto">Apply directly</span>
                          {selectedHandoffs.length > 0 && (
                            <ReturnToJobs ids={selectedHandoffs} bulk onReturned={() => void refresh()} />
                          )}
                          {canCombineSelected && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              title="Start one batch run with a shared branch and checks. Review before release."
                              disabled={busy}
                              onClick={() => void combineSelected()}
                            >
                              <Layers aria-hidden className="size-3.5" />
                              {bulkActing === "combine" ? "Combining…" : `Combine ${selectedItems.length} into one run`}
                            </button>
                          )}
                          {mayAutoRelease && (
                            <span id="auto-release-warning" className="flex items-center gap-1.5 text-amber">
                              <AlertTriangle aria-hidden className="size-4 shrink-0" /> Starting work can release automatically.
                            </span>
                          )}
                          {selectedStartable.length > 0 && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={busy}
                              aria-describedby={mayAutoRelease ? "auto-release-warning" : undefined}
                              onClick={() => void bulk("approve", selectedStartable, selectedAgent, commandText)}
                            >
                              <Check aria-hidden className="size-3.5" />
                              {bulkActing === "approve" ? "Starting…" : `Start ${selectedStartable.length}${selectedStartable.length > 1 ? " separately" : ""}`}
                            </button>
                          )}
                          {selectedApprovals.length > 0 && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={busy}
                              onClick={() => void bulk("dismiss", selectedApprovals)}
                            >
                              {bulkActing === "dismiss" ? "Dismissing…" : `Dismiss ${selectedApprovals.length}`}
                            </button>
                          )}
                          {selectedClosable.length > 0 && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={busy}
                              onClick={() => void close(selectedClosable)}
                            >
                              {closing ? "Closing…" : `Close ${selectedClosable.length}`}
                            </button>
                          )}
                        </div>}
                        <div role="group" aria-label="Draft a note" className="flex flex-wrap items-center gap-2">
                          <span className="basis-full font-semibold text-fog @2xl:w-28 @2xl:basis-auto">Draft a note</span>
                          {sameRepoLabel && selected.size > 1 && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={startingChat}
                              onClick={() =>
                                applyPreset(
                                  `Check how these ${sameRepoLabel} items overlap or duplicate each other; combine related work into one batch run and dismiss duplicates.`,
                                )
                              }
                            >
                              Dedupe &amp; combine
                            </button>
                          )}
                          {anySelectedFailed && (
                            <>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                disabled={startingChat}
                                onClick={() =>
                                  applyPreset(
                                    "Diagnose why these selected items failed, fix the root cause in their repo or job config, verify with preflight or checks, and re-run or follow up.",
                                  )
                                }
                              >
                                Fix &amp; re-run
                              </button>
                              {selected.size > 1 && (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  disabled={startingChat}
                                  onClick={() =>
                                    applyPreset(
                                      "Group these selected failures by root cause, close duplicates or noise with pi-jobs CLI, and explain or fix what still needs attention.",
                                    )
                                  }
                                >
                                  Group &amp; clean up
                                </button>
                              )}
                            </>
                          )}
                          {selectedItems.some((i) => i.state !== "failed") && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={startingChat}
                              onClick={() =>
                                applyPreset(
                                  "Check how these selected items relate in the codebase, and recommend which to combine, start with scoping notes, follow up on, or close.",
                                )
                              }
                            >
                              Check overlap &amp; plan
                            </button>
                          )}
                        </div>
                        {grouped && (
                          <div className="grid gap-2 border-t border-steel/40 pt-3">
                            <p id="execute-hint" className="text-[12px] text-bone/85">
                              <strong>Run in chat.</strong> The agent can change jobs and run commands immediately.
                              {!commandText.trim() && " Type instructions above or choose a draft first."}
                            </p>
                            <div className="flex flex-wrap items-center gap-3">
                              {selectedRepos.length > 0 && (
                                <label className="check-line min-w-0 text-bone">
                                  <input type="checkbox" checked={grantRepos} disabled={startingChat} onChange={(e) => setGrantRepos(e.target.checked)} />
                                  <span className="break-all">Allow edits in {sameRepoLabel ?? `${selectedRepos.length} repositories`}</span>
                                </label>
                              )}
                              <button type="button" className="btn btn-ghost btn-sm text-bone" disabled={busy || !commandText.trim()}
                                aria-describedby="execute-hint" onClick={() => void startSelectedChat("action")}>
                                <Play aria-hidden className="size-3.5" />
                                {startingIntent === "action" ? "Starting…" : "Run instructions now"}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </Section>
            ) : (
              !findings.error && !findings.decisions?.length && !pending.length && <p className="-mt-2 text-[14px] text-fog">Nothing needs you right now.</p>
            )}
            {running.length > 0 && <Link to="/work?stage=running" className="text-sm text-amber hover:underline">In progress ({running.length}) →</Link>}
            {pending.length > 0 && (
              <div id="pending-releases" tabIndex={-1} className="scroll-mt-6">
                <Section title="Pending releases" count={pending.length}>
                  <ItemList items={pending} jobs={jobs} />
                </Section>
              </div>
            )}
            {recent.length > 0 && <details>
              <summary className="min-h-11 cursor-pointer text-sm text-fog">Recent activity</summary>
              <Section
                title="Recent"
                aside={
                  <Link to="/runs" className="inline-flex min-h-8 items-center text-[13px] font-semibold text-fog hover:text-bone">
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
            </details>}
          </>
        )}
      </div>
      {triageTarget && (
        <HandoffDialog
          target={triageTarget}
          onClose={() => setTriageTarget(null)}
          onHandedOff={() => {
            setCommandText("");
            setTicked(new Set());
            void refresh();
          }}
        />
      )}
      {investigation && <SideChat key={`finding-${investigation.finding.id}`} scope={{ jobId: investigation.finding.jobId }}
        finding={investigation.finding} chatId={investigation.chatId} onClose={closeInvestigation}
        setChatId={(chatId) => setInvestigation((current) => current && { ...current, chatId })}
        onItemsChanged={() => void refresh()} />}
      {chat.open && (
        <SideChat
          chatId={chat.chatId}
          setChatId={chat.setChatId}
          questions={questions}
          onClose={closeChat}
          onPoint={setPointedRuns}
          onItemsChanged={() => void refresh()}
        />
      )}
    </>
  );
}

function Section({ title, count, extra, aside, children }: { title: string; count?: number; extra?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid min-w-0 grid-cols-1 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="section-heading flex flex-wrap items-baseline gap-2">
          {title}
          {count !== undefined && <span className="text-sm text-amber tabular-nums">{count}</span>}
          {extra && <span className="text-sm font-normal text-fog">· {extra}</span>}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Empty() {
  return (
    <div className="px-6 py-12 text-center">
      <Inbox aria-hidden className="mx-auto size-7 text-fog" />
      <h2 className="section-heading mt-3">Nothing in the inbox</h2>
      <Link to="/jobs" className="btn btn-ghost mt-5">
        Go to jobs
      </Link>
    </div>
  );
}
