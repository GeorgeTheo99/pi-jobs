import { AlertTriangle, Check, ChevronDown, Inbox, Layers, MessagesSquare, Moon, Play, RefreshCw, Target, Terminal, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useOutletContext } from "react-router-dom";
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
import { agentLabel, api, isReleaseMode, type AgentId, type ChatIntent, type Finding, type Job } from "@/lib/api";
import { setCachedChat } from "@/lib/chatState";
import { relativeTime, repoName } from "@/lib/format";
import { foldPastFailures, itemsOfRuns, sortWaiting, suggestedQuestions, withPi } from "@/lib/inbox";
import { WAITING_STATES, approvalGuard, canClose, closeBlocker, isPendingRelease, itemRun, itemTitle, type Item, type ItemState } from "@/lib/items";
import { inboxPages } from "@/lib/navigation";
import { selectionKey } from "@/lib/inboxVisit";
import { useInboxChat } from "@/lib/useInboxChat";
import { useItemRows } from "@/lib/useItems";
import { useNow, usePoll } from "@/lib/usePoll";

const RECENT_LIMIT = 20;
/** How long Undo is offered after closing: later, the items may have moved on. */
const UNDO_MS = 30_000;

const normalizeRepoPath = (repoPath: string) => repoPath.trim().replace(/\/+$/, "");
const normalizeBaseBranch = (baseRef: string | undefined) =>
  (baseRef ?? "")
    .trim()
    .replace(/^refs\/(?:heads|remotes\/origin)\//, "")
    .replace(/^origin\//, "");

export function InboxPage() {
  const navigate = useNavigate();
  const { hash, key } = useLocation();
  const findings = useOutletContext<InboxContext>();
  const { visit } = findings;
  const [saved] = useState(visit.draft);
  const { items, jobs, jobList, error, refresh } = useItemRows(findings.work!);
  const actionable = findings.data ?? [];
  const [investigation, setInvestigation] = useState<{ finding: Finding; chatId: number | null } | null>(null);
  const closeInvestigation = useCallback(() => setInvestigation(null), []);
  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<Error | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [bulkError, setBulkError] = useState<Error | null>(null);
  const [ticked, setTicked] = useState<ReadonlyMap<number, string>>(saved?.ticked ?? new Map());
  const [closing, setClosing] = useState(false);
  const [bulkActing, setBulkActing] = useState<"approve" | "dismiss" | "combine" | null>(null);
  const [triageTarget, setTriageTarget] = useState<HandoffTarget | null>(null);
  const [selectedAgent, setSelectedAgent] = useState<AgentId | null>(saved?.selectedAgent ?? null);
  const [expanded, setExpanded] = useState(saved?.expanded ?? false);
  const [grantRepos, setGrantRepos] = useState(saved?.grantRepos ?? true);
  const [commandText, setCommandText] = useState(saved?.commandText ?? "");
  const [startingIntent, setStartingIntent] = useState<ChatIntent | null>(null);
  const startingChat = startingIntent !== null;
  const commandInputRef = useRef<HTMLInputElement>(null);
  const actionsToggle = useRef<HTMLButtonElement>(null);
  // The runs last closed here, so one click reopens them.
  const [undo, setUndo] = useState(() => saved?.undo && saved.undo.until > Date.now() ? saved.undo : null);
  const closedRuns = undo?.runs;
  useLayoutEffect(() => {
    visit.saveDraft({ ticked, commandText, selectedAgent, expanded, grantRepos, undo });
  }, [visit, ticked, commandText, selectedAgent, expanded, grantRepos, undo]);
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
  const noQuestions = !findings.attentionPending && !findings.attentionError && !findings.decisions?.length;
  const approvals = waiting.filter((item) => item.state === "approval");
  const startable = approvals.filter((item) => !withPi(item) && jobs.get(item.root.jobId)?.enabled !== false);
  const selected = useMemo(() => new Set(waiting.filter(item => ticked.get(item.id) === selectionKey(item, jobs.get(item.root.jobId)))
    .map(item => item.id)), [waiting, ticked, jobs]);
  // Keep the draft while returning from a review. Never silently retarget it when a run changed.
  if (items && selected.size !== ticked.size) {
    setTicked(new Map([...ticked].filter(([id]) => selected.has(id))));
    if (commandText) setCommandText("");
    if (!closing && !bulkActing) setBulkError(new Error("Work changed. Review your selection before continuing."));
  }
  if (items && !selected.size && expanded) setExpanded(false);
  if (items && !selected.size && commandText) setCommandText("");
  const selectedItems = useMemo(() => waiting.filter((item) => selected.has(item.id)), [waiting, selected]);
  const grouped = selectedItems.length > 1;
  const selectedClosable = useMemo(() => selectedItems.filter(canClose), [selectedItems]);
  const unmerged = selectedClosable.some(item => item.withChanges && !item.withChanges.merged);
  const showCloseScope = unmerged || (selectedClosable.length !== selected.size &&
    (selectedClosable.length > 0 || selectedItems.some(item => item.batch || isReleaseMode(item.latestWork.mode))));
  const selectedApprovals = useMemo(() => selectedItems.filter((item) => item.state === "approval" && !withPi(item)), [selectedItems]);
  const selectedStartable = startable.filter((item) => selected.has(item.id));
  const held = selectedItems.filter(withPi);
  const selectedHandoffs = held.map((item) => item.latestHandoff.id);
  const mixedOwnership = held.length > 0 && held.length < selectedItems.length;
  const piTargets = mixedOwnership ? selectedItems.filter(item => !withPi(item)) : selectedItems;
  const liveSession = !mixedOwnership && held.some(({ latestHandoff }) => latestHandoff.alive && latestHandoff.exitCode == null);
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
  const mayAutoRelease = selectedStartable.some((item) => jobs.get(item.root.jobId)?.autoRelease);
  const pointed = useMemo(() => (pointedRuns && items ? itemsOfRuns(items, pointedRuns) : new Set<number>()), [items, pointedRuns]);
  /** Closes these items at once, as Close does for one; Undo reopens them. */
  const close = useCallback(async (which: Item[]) => {
    if (busy || !which.length) return;
    setBulkError(null);
    setClosing(true);
    try {
      const { changed, skipped } = await api.closeItems(
        which.map((item) => item.latestWork.id),
        true,
      );
      if (changed.length) setUndo({ runs: changed, until: Date.now() + UNDO_MS });
      setTicked(new Map());
      if (skipped.length > 0) setBulkError(new Error(skipped.map((s) => `Run #${s.runId} was left: ${s.reason}`).join("; ")));
    } catch (err) {
      setBulkError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setClosing(false);
      await refresh();
    }
  }, [busy, refresh]);

  const selection: Selection = {
    plans: findings.plans,
    busy,
    close,
    openPi: (item, title) => setTriageTarget({ kind: "item", runId: item.latest.id, title }),
    selected,
    pointed,
    select: (which, on) =>
      setTicked((current) => {
        const next = new Map(current);
        for (const item of which) {
          if (on) next.set(item.id, selectionKey(item, jobs.get(item.root.jobId)));
          else next.delete(item.id);
        }
        return next;
      }),
  };
  const running = pick(["running"]);
  const handling = findings.handling ?? [];
  const inProgress = running.length + handling.length;
  const pending = items?.filter(isPendingRelease) ?? [];
  const hasPending = pending.length > 0;
  useLayoutEffect(() => {
    if (hash !== "#pending-releases" || !hasPending || loading) return;
    // Let the split queue render before computing where the release list starts.
    if (visit.position()?.locationKey === key) return;
    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById("pending-releases");
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "start" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [hash, key, hasPending, loading, visit]);
  const recent = foldPastFailures(pick(["released", "merged", "closed"]));
  const questions = useMemo(() => suggestedQuestions(waiting), [waiting]);
  const { setOpen: setChatOpen } = chat;
  const closeChat = useCallback(() => setChatOpen(false), [setChatOpen]);

  const reopen = async (runIds: number[]) => {
    if (busy) return;
    setClosing(true);
    setBulkError(null);
    try {
      const { skipped } = await api.closeItems(runIds, false);
      setUndo(null);
      if (skipped.length > 0) setBulkError(new Error(skipped.map((s) => `Run #${s.runId} stayed closed: ${s.reason}`).join("; ")));
    } catch (err) {
      setBulkError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setClosing(false);
      await refresh();
    }
  };

  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), Math.max(0, undo.until - Date.now()));
    return () => window.clearTimeout(timer);
  }, [undo]);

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
          const job = jobs.get(item.root.jobId);
          const guard = approvalGuard(item, job);
          if (action === "approve") {
            const isCmd = job?.kind === "command" || run.mode === "command";
            const useOverride = agentOverride && !isCmd ? agentOverride : undefined;
            await api.approveRun(run.id, isCmd ? undefined : trimmedNote, useOverride, guard);
          } else {
            await api.dismissRun(run.id, guard);
          }
        } catch (err) {
          failures.push(`#${run.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (failures.length > 0) setBulkError(new Error(failures.join("; ")));
      setTicked(new Map());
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
      const revisions = selectedItems.map(item => item.reviewRevision);
      const res = await api.batchItems(runIds, {
        job: jobs.get(selectedItems[0].root.jobId),
        ...(revisions.every(revision => revision !== undefined) && { expectedRevisions: revisions }),
        ...(commandText.trim() ? { instructions: commandText.trim() } : {}),
        ...(selectedAgent ? { agent: selectedAgent } : {}),
      });
      setBatchResult({ count, runId: res.run.id });
      setCommandText("");
      setTicked(new Map());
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
    kind: "triage", runIds: piTargets.map((item) => item.latest.id),
    note: commandText.trim(), agent: selectedAgent,
    title: mixedOwnership ? `${piTargets.length} for this session · ${held.length} already with Pi`
      : `${selectedItems.length} selected · ${sameRepoLabel ?? selectedRepos.length + " repositories"}`,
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
      setTicked(new Map());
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
        tabs={{
          label: "Inbox views",
          pages: inboxPages,
          counts: !loading && findings.ownerTotal !== undefined ? { "/inbox": findings.ownerTotal, "/work": inProgress } : undefined,
        }}
        actions={
          <>
            {!selected.size && <OpenInPi scope="inbox" />}
            {pending.length > 0 && (
              <Link to="#pending-releases" className="text-[13px] font-semibold text-amber hover:underline">
                Pending releases ({pending.length})
              </Link>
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
        {findings.attentionError && <ErrorNote error="Couldn’t check for questions. The Inbox may be incomplete." />}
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
          <p role="status" className="sticky top-[calc(8px+var(--safe-top))] z-20 -my-2 flex max-w-full items-center gap-4 justify-self-center rounded-lg border border-steel bg-inkwell px-4 text-sm shadow-md">
            Closed {closedRuns.length} {closedRuns.length === 1 ? "item" : "items"}.
            <button type="button" disabled={busy} className="min-h-11 cursor-pointer font-semibold text-amber hover:underline" onClick={() => void reopen(closedRuns)}>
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
        {!!findings.decisions?.length && <Section title="Needs your decision" count={findings.decisions.length}>
          <ul className="divide-y divide-steel/40 border-y border-steel/50">
            {findings.decisions.map(d => <li key={d.to}>
              <Link to={d.to} className="group grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-md px-1 py-2.5 text-sm hover:bg-inkwell sm:px-2.5">
                <span className="min-w-0 wrap-anywhere">
                  <span className="block font-semibold group-hover:text-amber">{d.title}</span>
                  {d.detail && <span className="mt-0.5 hidden truncate text-[13px] text-fog sm:block">{d.detail}</span>}
                </span>
                <span className="max-w-28 text-right text-[13px] text-amber wrap-anywhere">{d.messageId ? "Reply" : d.source} →</span>
              </Link>
            </li>)}
          </ul>
        </Section>}
        {loading ? (
          <Skeleton rows={4} />
        ) : !items?.length && !actionable.length && !handling.length ? (
          !error && !findings.error && noQuestions && <Empty />
        ) : (
          <>
            {waitingCount > 0 ? (
              <Section
                title={ownerCount ? (findings.decisions?.length ? "Review queue" : "Waiting for you") : "Held by Pi"}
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
                        {selected.size === waiting.length ? "Select none" : actionable.length || findings.decisions?.length ? "Select all items" : "Select all"}
                      </button>
                    )}
                    {selected.size > 0 && (
                      <button type="button" className="sr-only focus:not-sr-only focus:text-sm"
                        onClick={() => document.getElementById("selected-items")?.focus()}>Skip to selected items</button>
                    )}
                  </div>
                )}
              >
                {actionable.length > 0 && <Findings findings={actionable} jobs={jobs} refresh={findings.refresh}
                  investigate={(finding) => { closeChat(); setInvestigation({ finding, chatId: null }); }} />}
                {waiting.length > 0 && (
                  <InboxQueue visit={visit} waiting={waiting} jobs={jobs} selection={selection} onChanged={refresh} />
                )}
                {selected.size > 0 && (
                  <div id="selected-items" role="region" aria-label="Selected items" tabIndex={-1}
                    className="save-bar @container grid max-h-[70dvh] min-w-0 grid-cols-1 gap-2 overflow-y-auto rounded-[10px] border border-steel bg-inkwell px-3 pt-2 pb-2.5 wrap-anywhere shadow-lg"
                    onKeyDown={(e) => {
                      if (e.key !== "Escape" || !expanded || e.defaultPrevented || e.nativeEvent.isComposing) return;
                      setExpanded(false);
                      actionsToggle.current?.focus();
                    }}>
                    <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
                      <div className="mr-auto flex min-w-20 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
                        <span aria-live="polite" className="text-sm font-semibold whitespace-nowrap text-amber tabular-nums">{selected.size} selected</span>
                        {moreInSameRepo.length > 0 && sameRepoLabel ? (
                          <button type="button" className="min-h-7 cursor-pointer text-left text-fog hover:text-bone hover:underline" onClick={() => selection.select(moreInSameRepo, true)}>
                            +{moreInSameRepo.length} more in {sameRepoLabel}
                          </button>
                        ) : (
                          <span className="truncate text-fog">{sameRepoLabel ?? (selectedRepos.length > 1 ? `${selectedRepos.length} repositories` : null)}</span>
                        )}
                        {mayAutoRelease && (
                          <span id="auto-release-warning" className="inline-flex items-center gap-1 text-xs text-amber">
                            <AlertTriangle aria-hidden className="size-3.5 shrink-0" /> Auto-release on
                          </span>
                        )}
                      </div>
                      <button type="button" className="btn btn-primary btn-sm"
                        disabled={busy || liveSession} onClick={previewPi}
                        aria-describedby={grouped || liveSession ? "pi-selection-hint" : undefined}>
                        <Terminal aria-hidden className="size-3.5" />
                        {mixedOwnership ? `Open ${piTargets.length} in Pi` : "Open in Pi"}
                      </button>
                      {selectedHandoffs.length > 0 && (
                        <ReturnToJobs ids={selectedHandoffs} bulk onReturned={() => void refresh()} />
                      )}
                      {canCombineSelected && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm text-bone"
                          title="Start one batch run with a shared branch and checks. Review before release."
                          disabled={busy}
                          onClick={() => void combineSelected()}
                        >
                          <Layers aria-hidden className="size-3.5" />
                          {bulkActing === "combine" ? "Combining…" : `Combine ${selectedItems.length}`}
                        </button>
                      )}
                      {selectedStartable.length > 0 && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm text-bone"
                          disabled={busy}
                          aria-describedby={mayAutoRelease ? "auto-release-warning" : undefined}
                          onClick={() => void bulk("approve", selectedStartable, selectedAgent, commandText)}
                        >
                          <Check aria-hidden className="size-3.5" />
                          {bulkActing === "approve" ? "Starting…" : `Start ${selectedStartable.length}`}
                        </button>
                      )}
                      {selectedApprovals.length > 0 && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm text-bone"
                          disabled={busy}
                          onClick={() => void bulk("dismiss", selectedApprovals)}
                        >
                          {bulkActing === "dismiss" ? "Dismissing…" : `Dismiss ${selectedApprovals.length}`}
                        </button>
                      )}
                      {selectedClosable.length > 0 && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm text-bone"
                          disabled={busy}
                          aria-describedby={showCloseScope ? "close-scope" : undefined}
                          onClick={() => void close(selectedClosable)}
                        >
                          {closing ? "Closing…" : `Close ${selectedClosable.length}`}
                        </button>
                      )}
                      <button type="button" className="btn btn-sm text-fog hover:bg-channel hover:text-bone @max-sm:px-2" aria-label="Clear" title="Clear selection" onClick={() => { setTicked(new Map()); setCommandText(""); }}>
                        <X aria-hidden className="size-4" /> <span className="hidden @sm:inline">Clear</span>
                      </button>
                    </div>
                    {showCloseScope && <CloseScope items={selectedItems} jobs={jobs} unmerged={unmerged} />}
                    {selected.size > 50 && <p className="text-[12.5px] text-fog">Track up to 50 items per outcome.</p>}
                    <div className="flex flex-col gap-2 @4xl:flex-row">
                      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_min(38%,11rem)] items-center gap-2">
                        <input
                          ref={commandInputRef}
                          type="text"
                          aria-label="Note for selected items"
                          className="field min-w-0 !min-h-[34px] bg-midnight !py-1.5 !text-[13px]"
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
                          className="field !min-h-[34px] bg-midnight !py-1 !text-[13px]"
                          value={selectedAgent}
                          defaultLabel={settings ? `Default (${agentLabel(settings.defaultAgent)})` : "Default agent"}
                          settings={settings}
                          piModels={piModels}
                          disabled={busy}
                          onChange={setSelectedAgent}
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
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
                        {!busy && selected.size <= 50 && (
                          <Link className="btn btn-ghost btn-sm text-bone" to={outcomeView}
                            state={{ outcomeDraft: { goal: "", success: "", itemIds: [...selected] } }}>
                            <Target aria-hidden className="size-3.5" /> Track outcome
                          </Link>
                        )}
                        <button ref={actionsToggle} type="button" aria-expanded={expanded} aria-controls="selection-actions" className="btn btn-ghost btn-sm text-bone aria-expanded:bg-channel" onClick={() => setExpanded(!expanded)}>
                          Options <ChevronDown aria-hidden className={`size-3.5 @max-[20rem]:hidden ${expanded ? "rotate-180" : ""}`} />
                        </button>
                      </div>
                    </div>
                    {(grouped || liveSession) && (
                      <div className="flex flex-wrap gap-x-3 text-xs text-fog @4xl:justify-end">
                        <span id="pi-selection-hint" className={liveSession ? "text-amber" : undefined}>
                          {liveSession ? "Already in Pi. Return these items to use a new session." : mixedOwnership
                            ? `${held.length} already with Pi will stay in their sessions.` : "One Pi session, separate items."}
                        </span>
                        {grouped && <span id="suggestions-hint">Suggestions use read-only chat.</span>}
                      </div>
                    )}
                    <div id="selection-actions" hidden={!expanded} className="[&_.btn-ghost]:text-bone">
                      <div className="grid grid-cols-1 gap-3 border-t border-steel/50 pt-3 text-[13px]">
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
              !error && !findings.error && noQuestions && !pending.length && <p className="-mt-2 text-[14px] text-fog">No Inbox decisions waiting.</p>
            )}
            {inProgress > 0 && <Section title="Being handled" count={inProgress}
              aside={<Link to="/work" className="text-[13px] font-semibold text-amber hover:underline">View work →</Link>}>
              {handling.map(row => <Link key={row.id} to={`/?assignment=${row.id}`}
                className="flex min-h-11 items-center gap-3 text-sm hover:text-amber">
                <span className="shrink-0 text-amber">{row.queued ? "Queued" : "In progress"} · Main Chat</span>
                <span className="truncate">{row.title}</span>
              </Link>)}
              {!!running.length && <ItemList items={running.slice(0, 3)} jobs={jobs} />}
              {running.length > 3 && <details>
                <summary className="min-h-9 cursor-pointer text-sm text-fog">Show {running.length - 3} more in progress</summary>
                <ItemList items={running.slice(3)} jobs={jobs} />
              </details>}
            </Section>}
            {pending.length > 0 && (
              <div id="pending-releases" tabIndex={-1} className="scroll-mt-6">
                <Section title="Pending releases" count={pending.length}>
                  <ItemList items={pending} jobs={jobs} />
                </Section>
              </div>
            )}
            {recent.length > 0 && <details>
              <summary className="min-h-11 cursor-pointer text-sm font-semibold text-bone">Resolved &amp; closed</summary>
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
            setTicked(new Map());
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

function CloseScope({ items, jobs, unmerged }: { items: Item[]; jobs: Map<number, Job>; unmerged: boolean }) {
  const excluded = items.filter(item => !canClose(item));
  const rows = excluded.map(item => <li key={item.id}>
    <Link to={`/runs/${item.id}${item.batch?.outcome === "active" ? "#batch" : ""}`} className="hover:underline">
      <span className="font-medium text-amber">{closeBlocker(item)}:</span> {itemTitle(item, jobs.get(item.root.jobId)?.name)} (#{item.id})
    </Link>
  </li>);
  return <div id="close-scope" className="grid min-w-0 gap-1 text-[13px] text-fog">
    {unmerged && <p>Closing won’t merge or release changes.</p>}
    {rows.length === 1 ? <ul>{rows}</ul> : rows.length > 1 && <details>
      <summary className="cursor-pointer font-medium text-amber">{excluded.every(item => item.batch?.outcome === "active")
        ? `${rows.length} batches need separate review` : `${rows.length} items can’t be closed here`}</summary>
      <ul className="mt-1 grid gap-1">{rows}</ul>
    </details>}
  </div>;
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
