import { AlertTriangle, CheckCircle2, MessagesSquare, RefreshCw, Square, Target, Terminal } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { Changes } from "@/components/Changes";
import { FlowLink } from "@/components/flow/FlowLink";
import { HandoffBanner, HandoffDialog } from "@/components/Handoff";
import { ItemPill, ReleaseChecks } from "@/components/Items";
import type { MarkdownFileNav } from "@/components/Markdown";
import { RelatedChats } from "@/components/RelatedChats";
import { SideChat } from "@/components/SideChat";
import { useSideChat } from "@/lib/useSideChat";
import { CopyButton, Disclosure, ErrorNote, Skeleton, StatusPill } from "@/components/ui";
import { agentLabel, api, isActive, type ChangedFile, type Job, type ReleasePreview, type Run } from "@/lib/api";
import { dateTime, relativeTime, repoName, runDelaySummary, summarizePayload } from "@/lib/format";
import { isPendingRelease, itemFields, itemTitle, latestProposal, toItem, type Item } from "@/lib/items";
import { outcomeView } from "@/lib/outcomeProposal";
import { splitReply } from "@/lib/report";
import { useNow, usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { Submission } from "@/components/Submission";
import { Composer } from "./Composer";
import { Turn } from "./Conversation";
import { ReleaseBox } from "./ReleaseBox";
import { Reply } from "./Reply";
import { LogView, RunDetails } from "./RunDetails";

export function ItemPage() {
  const runId = Number(useParams().id);
  return <RunPage key={runId} runId={runId} />;
}

function RunPage({ runId }: { runId: number }) {
  const { hash } = useLocation();
  const panel = useSideChat();

  const now = useNow(30_000);
  const poll = usePoll(
    () => api.item(runId),
    (latest) => (latest?.runs.some((r) => isActive(r.status)) ? 2000 : 8000),
    [runId],
  );
  useRefreshOnChange(poll.refresh);
  const item = useMemo(() => (poll.data ? toItem(poll.data) : null), [poll.data]);
  const run = item?.runs.find((r) => r.id === runId) ?? null;
  const [job, setJob] = useState<Job | null>(null);

  const [actionError, setActionError] = useState<string | null>(null);
  const [reverifying, setReverifying] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [changedFiles, setChangedFiles] = useState<ChangedFile[]>([]);
  const [releasePreview, setReleasePreview] = useState<ReleasePreview | null>(null);
  const [focusFile, setFocusFile] = useState<{ path: string; seq: number } | null>(null);
  const jobId = run?.jobId;
  const loaded = !!run;

  const handleFilesLoaded = useCallback((files: ChangedFile[]) => setChangedFiles(files), []);
  const handlePreviewLoaded = useCallback((preview: ReleasePreview | null) => setReleasePreview(preview), []);

  const repoPath = job?.repoPath ?? null;
  const fileNav = useMemo<MarkdownFileNav | undefined>(() => {
    if (changedFiles.length === 0) return undefined;
    const paths = changedFiles.map((f) => f.path);
    const repoPrefix = repoPath ? `${repoPath.replace(/\/+$/, "")}/` : null;
    const matchFile = (rawPath: string): string | null => {
      const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
      if (paths.includes(normalized)) return normalized;
      if (repoPrefix && normalized.startsWith(repoPrefix)) {
        const rel = normalized.slice(repoPrefix.length);
        if (paths.includes(rel)) return rel;
      }
      // Suffix match for worktree paths (e.g., .../worktrees/job-1/item-2/ui/src/foo.ts -> ui/src/foo.ts).
      let best: string | null = null;
      for (const candidate of paths) {
        if (normalized.endsWith(`/${candidate}`) && (!best || candidate.length > best.length)) {
          best = candidate;
        }
      }
      return best;
    };
    return {
      matchFile,
      onOpenFile: (matchedPath) => setFocusFile((prev) => ({ path: matchedPath, seq: (prev?.seq ?? 0) + 1 })),
    };
  }, [changedFiles, repoPath]);
  useEffect(() => {
    if (!loaded || !hash) return;
    const target = document.getElementById(hash.slice(1));
    if (target?.id === "log") {
      const details = target.querySelector("details");
      if (details) details.open = true;
    }
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "start" });
  }, [loaded, hash, runId]);

  useEffect(() => {
    if (jobId === undefined) return;
    let stale = false;
    api.job(jobId).then(
      (loaded) => !stale && setJob(loaded),
      () => !stale && setJob(null),
    );
    return () => {
      stale = true;
    };
  }, [jobId]);

  const act = async (action: () => Promise<unknown>) => {
    setActionError(null);
    try {
      await action();
      await poll.refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  if (poll.error && !run) return <ErrorNote error={poll.error} />;
  if (!run || !item) return <Skeleton rows={4} />;

  const activeRun = item.runs.find((r) => isActive(r.status) && r.status !== "awaiting_approval") ?? null;
  const batch = item.batch;
  const inBatch = !!batch && (batch.id === item.id || batch.outcome !== "split");
  const held = inBatch && (batch.id !== item.id || batch.outcome !== "active");
  const withPi = Boolean(item.latestHandoff && !item.latestHandoff.returnedAt);
  const waiting = held ? null : item.runs.find((r) => r.status === "awaiting_approval") ?? null;
  const itemFinished = !item.runs.some((r) => isActive(r.status));
  let replyIndex = -1;
  item.runs.forEach((r, index) => {
    if (!isActive(r.status) && splitReply(r.summary ?? "").reply !== null) replyIndex = index;
  });
  const replyRun = replyIndex === -1 ? null : item.runs[replyIndex]!;
  const reply = replyRun ? splitReply(replyRun.summary ?? "").reply : null;
  const replyStale =
    replyRun !== null &&
    item.runs.slice(replyIndex + 1).some((r) => r.mode !== "ask" && r.mode !== "propose" && r.status === "succeeded");

  const selectedActive = isActive(run.status);
  const selectedFailed = run.status === "failed" || run.status === "timed_out";
  const latestWork = item.latestWork;
  const itemFailed = latestWork.status === "failed" || latestWork.status === "timed_out";
  const failureCause = latestWork.failureSummary ?? latestWork.error;
  const resolution = itemFailed ? (latestWork.resolution ?? null) : null;
  const fixCommand = latestWork.fixCommand ?? item.root.fixCommand ?? null;
  const autoReleaseNote = latestWork.autoReleaseNote ?? null;
  const rootDelay = runDelaySummary(item.latest, now);
  // The work run may be allocated before its proposals. Order by execution,
  // not ID, and anchor the active response even when it has a lower ID.
  const turns = item.runs.filter((r) => r.status !== "awaiting_approval").sort((a, b) => {
    if (a.mode === "propose" && b.id === a.followUpOf) return -1;
    if (b.mode === "propose" && a.id === b.followUpOf) return 1;
    return a.id - b.id;
  });
  const timeline = [
    ...turns.map((entry, index) => ({
      key: `run-${entry.id}`,
      time: entry.startedAt ?? entry.finishedAt ?? (isActive(entry.status) ? "pending" : entry.createdAt),
      content: <Turn run={entry} selected={entry.id === run.id} latest={index === turns.length - 1} fileNav={fileNav} />,
    })),
    ...(poll.data?.reports ?? []).map((report) => ({
      key: `report-${report.id}`, time: report.createdAt,
      content: <div className="turn-agent">
        <p className="turn-label">Pi report · Handoff #{report.handoffId} · {relativeTime(report.createdAt, now)}</p>
        <p className="whitespace-pre-wrap text-bone">{report.message}</p>
        <p className="text-[12px] text-fog">Reported by Pi, not a verified release.</p>
      </div>,
    })),
  ].sort((a, b) => a.time.localeCompare(b.time));
  const thread = poll.data?.thread;

  const reverifyRelease = async (manual = false) => {
    setReverifying(true);
    setActionError(null);
    try {
      const res = await api.reverify(latestWork.id, manual);
      if (res.error) setActionError(`Checked again: ${res.error}`);
      await poll.refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setReverifying(false);
    }
  };

  const showChanges = Boolean(item.withChanges && itemFinished);
  const showRelease = Boolean(!withPi && !poll.error && item.canRelease && job);
  const showReviewSummary = Boolean(
    itemFinished && (showChanges || showRelease || waiting || item.state === "review" || item.state === "decision"),
  );
  const checkRun = item.withChanges ?? item.latestWork;
  const diffTotals = changedFiles.reduce(
    (sum, f) => ({ additions: sum.additions + (f.additions ?? 0), deletions: sum.deletions + (f.deletions ?? 0) }),
    { additions: 0, deletions: 0 },
  );
  const touchedHooks = releasePreview?.touchedHooks ?? [];

  return (
    <article className="grid max-w-[880px] grid-cols-1 gap-6">
      <ItemHeader
        run={run}
        reviewNav={showReviewSummary}
        openChat={panel.setChatId}
        item={item}
        job={job}
        actions={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => panel.setChatId(null)}>
              <MessagesSquare aria-hidden className="size-3.5" />
              New chat
            </button>
            {activeRun && (
              <button type="button" className="btn btn-danger" onClick={() => void act(() => api.cancelRun(activeRun.id))}>
                <Square aria-hidden className="size-3.5" />
                {activeRun.status === "queued" ? "Cancel" : "Stop"}
              </button>
            )}
            {!withPi && !activeRun && !held && <button type="button" className="btn btn-pi" onClick={() => setHandoffOpen(true)}>
              <Terminal aria-hidden className="size-3.5" />
              Open in Pi
            </button>}
            {!showReviewSummary && !withPi && !held && thread && <Link to="#decision" className="btn btn-ghost">
              {waiting ? "Jump to decision" : "Latest activity"} ↓
            </Link>}
            {!withPi && !inBatch && itemFinished && item.latestWork.mode !== "release" && item.state !== "merged" && item.state !== "released" && item.state !== "partial" && (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void act(() => api.markClosed(item.latestWork.id, item.latestWork.closedAt === null))}
              >
                {item.latestWork.closedAt === null ? "Close item" : "Reopen item"}
              </button>
            )}
          </>
        }
      />

      {showReviewSummary && (
        <section
          aria-label="Review summary"
          className="grid gap-3 rounded-[12px] border border-steel/45 bg-inkwell/55 px-4 py-3.5 text-[13px]"
        >
          <div className="grid gap-2.5 sm:grid-cols-3">
            <div className="grid content-start gap-0.5">
              <span className="section-label">Executed check</span>
              <span
                className={
                  checkRun.checkStatus === "passed"
                    ? "font-semibold text-green"
                    : checkRun.checkStatus === "failed"
                      ? "font-semibold text-red"
                      : "font-semibold text-amber"
                }
              >
                {checkRun.checkStatus === "passed"
                  ? "Passed (run by pi-jobs)"
                  : checkRun.checkStatus === "failed"
                    ? "Failed (run by pi-jobs)"
                    : job?.checkCommand
                      ? "Did not run (agent report only)"
                      : "None configured (agent report only)"}
              </span>
            </div>
            <div className="grid content-start gap-0.5">
              <span className="section-label">Changed files</span>
              <span className="text-bone">
                {changedFiles.length > 0 ? (
                  <>
                    {changedFiles.length} file{changedFiles.length === 1 ? "" : "s"} (
                    <span className="text-green">+{diffTotals.additions}</span>{" "}
                    <span className="text-red">−{diffTotals.deletions}</span>)
                  </>
                ) : item.withChanges ? (
                  `${item.withChanges.commits ?? 0} commit${(item.withChanges.commits ?? 0) === 1 ? "" : "s"} on branch`
                ) : (
                  "No repository diff"
                )}
              </span>
            </div>
            <div className="grid content-start gap-0.5">
              <span className="section-label">Release scope</span>
              <span className="text-bone">
                {showRelease
                  ? `Manual release onto ${releasePreview?.base ?? job?.baseRef ?? "base branch"}`
                  : item.state === "released"
                    ? "Released"
                    : item.state === "partial"
                      ? "Partly released"
                      : waiting
                        ? "Waiting for start approval"
                        : job?.releaseInstructions
                          ? job.autoRelease
                            ? "Auto-release on passing check"
                            : `Manual release onto ${job.baseRef}`
                          : "Branch only (no release step)"}
              </span>
            </div>
          </div>
          {touchedHooks.length > 0 && (
            <p className="flex items-center gap-1.5 text-[12.5px] font-semibold text-amber">
              <AlertTriangle aria-hidden className="size-3.5 shrink-0" />
              Touches check/hook files ({touchedHooks.join(", ")}). Review those diffs before releasing.
            </p>
          )}
          <nav aria-label="Jump to review sections" className="flex flex-wrap items-center gap-1.5 border-t border-steel/35 pt-2.5">
            {timeline.length > 0 && (
              <a href="#report" className="btn btn-ghost btn-sm">
                Agent report ↓
              </a>
            )}
            {showChanges && (
              <>
                <a href="#checks" className="btn btn-ghost btn-sm">
                  Executed checks ↓
                </a>
                <a href="#changes" className="btn btn-ghost btn-sm">
                  Changed files{changedFiles.length > 0 ? ` (${changedFiles.length})` : ""} ↓
                </a>
              </>
            )}
            {showRelease && (
              <a href="#release" className="btn btn-primary btn-sm">
                Release decision ↓
              </a>
            )}
            {!showRelease && !held && !withPi && thread && (
              <a href="#decision" className="btn btn-primary btn-sm">
                Decision ↓
              </a>
            )}
            <a href="#log" className="btn btn-ghost btn-sm">
              Details &amp; log ↓
            </a>
          </nav>
        </section>
      )}

      {panel.chatId !== undefined && (
        <SideChat key={panel.chatId ?? "new"} scope={{ runId }} suggestedDir={job?.repoPath} chatId={panel.chatId}
          setChatId={panel.setChatId} onClose={panel.onClose} onItemsChanged={poll.refresh} />
      )}
      {(item.runs.length > 1 || !!item.chats?.length) && (
        <section aria-label="Item history" className="grid min-w-0 grid-cols-1 gap-3 border-t border-steel/35 pt-3">
          {item.runs.length > 1 && (
            <nav aria-label="Runs in this item" className="grid max-h-52 gap-0.5 overflow-y-auto">
              {item.runs.map((entry) => (
                <Link key={entry.id} aria-current={entry.id === runId ? "page" : undefined}
                  to={`/runs/${entry.id}${entry.status === "awaiting_approval" ? "#latest" : "#report"}`}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-1.5 text-[13px] hover:bg-channel/60 aria-[current=page]:bg-channel">
                  <span className={entry.id === runId ? "font-bold text-amber" : "font-semibold"}>Run #{entry.id}</span>
                  <span className="grow text-fog">{runRelation(entry)}</span>
                  <StatusPill run={entry} />
                </Link>
              ))}
            </nav>
          )}
          {!!item.chats?.length && (
            <div className="min-w-0">
              <h2 className="text-[13px] font-semibold text-fog">Related chats ({item.chats.length})</h2>
              <RelatedChats chats={item.chats} selected={panel.chatId} onOpen={panel.setChatId} />
            </div>
          )}
        </section>
      )}

      {item.root.payload && (
        <div id="submission" tabIndex={-1} className="min-w-0 border-y border-steel/30 py-5">
          <Submission payload={item.root.payload} />
        </div>
      )}
      <ErrorNote error={actionError} />
      {poll.error && <p role="alert" className="text-red">Couldn't refresh this item. Showing the last known activity.</p>}

      {item.handoffs && item.handoffs.length > 0 && (
        <HandoffBanner onReturned={() => void poll.refresh()} handoffs={item.handoffs} onNewHandoff={() => setHandoffOpen(true)} />
      )}

      {rootDelay && (
        <section aria-label="Schedule delay" className="rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5 text-[13px] text-amber">
          {rootDelay}
        </section>
      )}

      {batch && (
        <section aria-label="Batch membership" className="grid gap-2 text-[13px]">
          <p>
            <Link className="font-semibold text-amber hover:underline" to={`/runs/${batch.id}`}>Batch #{batch.id}</Link>
            {` (${batch.outcome}) · Items: `}
            {batch.members.map(({ itemId }) => (
              <Link key={itemId} to={`/runs/${itemId}`} className="mr-2 text-amber hover:underline">#{itemId}</Link>
            ))}
          </p>
          {!held && batch.id === item.id && itemFinished && !item.runs.some((r) => r.mode === "release") && (
            <>
              <p>Review every member before releasing. Splitting restores the originals and keeps the combined branch.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn btn-ghost" onClick={() => void act(() => api.decideBatch(item.id, item.latest.id, "split"))}>Split batch</button>
                {item.latestWork.status === "succeeded" && (
                  <button type="button" className="btn btn-ghost" onClick={() => {
                    if (window.confirm("Resolve all members without releasing the combined branch?")) void act(() => api.decideBatch(item.id, item.latest.id, "accept"));
                  }}>Accept without release</button>
                )}
              </div>
            </>
          )}
        </section>
      )}

      {itemFailed && itemFinished && (
        <section aria-label="Why it failed" className="grid gap-3 rounded-[12px] border border-red/45 bg-red/10 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="grid min-w-0 gap-1">
              <p className="flex items-center gap-2 text-[14px] font-semibold text-red">
                <AlertTriangle aria-hidden className="size-4 shrink-0" />
                {resolution?.title ?? (latestWork.status === "timed_out" ? "Timed out" : "Run failed")}
              </p>
              <p className="text-[13px] leading-relaxed break-words text-bone">
                {failureCause ?? "No error line captured; check the log below."}
              </p>
              {isPendingRelease(item) && <ReleaseChecks item={item} job={job} now={now} />}
            </div>
            <div className="flex flex-wrap gap-2">
              {resolution?.recheck && (
                <>
                  <button type="button" className="btn btn-primary btn-sm" disabled={reverifying} onClick={() => void reverifyRelease(false)}>
                    <RefreshCw aria-hidden className="size-3.5" />
                    {reverifying ? "Checking…" : "Re-check"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={reverifying}
                    title="Counts it as released if its result is on the base branch, without running the verify command"
                    onClick={() => void reverifyRelease(true)}
                  >
                    <CheckCircle2 aria-hidden className="size-3.5" />
                    Mark released without verification
                  </button>
                </>
              )}

            </div>
          </div>
          {resolution && (
            <dl className="grid gap-x-3 gap-y-1.5 text-[13px] leading-relaxed sm:grid-cols-[auto_1fr]">
              <dt className="text-fog">Automatic action</dt>
              <dd className="text-bone">
                {resolution.automatic}
                {resolution.retryRunId !== null && (
                  <>
                    {" "}
                    <Link to={`/runs/${resolution.retryRunId}`} className="font-semibold underline decoration-steel hover:text-amber">
                      Open run #{resolution.retryRunId}
                    </Link>
                  </>
                )}
              </dd>
              <dt className="text-fog">Next step</dt>
              <dd className="text-bone">{resolution.next}</dd>
              {resolution.sameCause.length > 0 && (
                <>
                  <dt className="text-fog">Same cause</dt>
                  <dd className="text-bone">
                    {resolution.sameCause.map((other, index) => (
                      <span key={other.runId}>
                        {index > 0 && ", "}
                        <Link to={`/runs/${other.runId}`} className="font-semibold underline decoration-steel hover:text-amber">
                          run #{other.runId}
                        </Link>
                        {other.jobId !== latestWork.jobId && ` (${other.jobName})`}
                      </span>
                    ))}
                    {" "}failed for the same reason: fixing it once settles them together.
                  </dd>
                </>
              )}
            </dl>
          )}
          {fixCommand && (
            <div className="flex items-center justify-between gap-2 rounded-[8px] border border-steel/40 bg-inkwell/70 px-3 py-2">
              <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[12px] text-bone">{fixCommand}</code>
              <CopyButton value={fixCommand} label="Copy command" />
            </div>
          )}
        </section>
      )}

      {!itemFailed && fixCommand && itemFinished && (
        <section aria-label="Suggested command" className="flex items-center justify-between gap-2 rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5">
          <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[12px] text-bone">{fixCommand}</code>
          <CopyButton value={fixCommand} label="Copy command" />
        </section>
      )}

      {autoReleaseNote && item.state === "review" && (
        <section aria-label="Automatic release skipped" className="rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5 text-[13px] text-amber">
          {autoReleaseNote}
        </section>
      )}

      {item.state === "partial" && item.latestWork.stillToShip && (
        <section aria-label="Still to ship" className="grid gap-2.5 rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5 text-[13px]">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="grid min-w-0 gap-1">
              <p className="font-semibold text-amber">Partly released: still to ship</p>
              <ul className="list-disc pl-5">
                {item.latestWork.stillToShip.split("\n").map((line) => (
                  <li key={line} className="break-words">{line}</li>
                ))}
              </ul>
            </div>
            <div className="flex flex-wrap gap-2">
              {Boolean(job?.verifyCommand) && (
                <button type="button" className="btn btn-primary btn-sm" disabled={reverifying} onClick={() => void reverifyRelease(false)}>
                  <RefreshCw aria-hidden className="size-3.5" />
                  {reverifying ? "Checking…" : "Re-check"}
                </button>
              )}
              <button type="button" className="btn btn-ghost btn-sm" disabled={reverifying} onClick={() => void reverifyRelease(true)}>
                <CheckCircle2 aria-hidden className="size-3.5" />
                Mark released
              </button>
            </div>
          </div>
          <ReleaseChecks item={item} job={job} now={now} />
        </section>
      )}

      {item.state === "released" && item.latestWork.verifiedAt && (
        <section aria-label="Release verified" className="flex flex-wrap items-center gap-2 rounded-[10px] border border-green/35 bg-green/10 px-3.5 py-2.5 text-[13px] text-green">
          <CheckCircle2 aria-hidden className="size-4 shrink-0" />
          <span>
            Verified {relativeTime(item.latestWork.verifiedAt, now)}
            {item.latestWork.verifiedByRunId !== null && item.latestWork.verifiedByRunId !== undefined && (
              <>
                {" "}
                after{" "}
                <Link to={`/runs/${item.latestWork.verifiedByRunId}`} className="font-semibold text-bone underline decoration-steel hover:text-amber">
                  run #{item.latestWork.verifiedByRunId}
                </Link>
              </>
            )}
          </span>
        </section>
      )}

      {item.verifiedReleases && item.verifiedReleases.length > 0 && (
        <section aria-label="Completed releases" className="grid gap-1 rounded-[10px] border border-green/35 bg-green/10 px-3.5 py-2.5 text-[13px]">
          <p className="flex items-center gap-2 font-semibold text-green">
            <CheckCircle2 aria-hidden className="size-4 shrink-0" />
            Completed release for {item.verifiedReleases.length === 1 ? "1 partly-released item" : `${item.verifiedReleases.length} partly-released items`}
          </p>
          <ul className="list-disc pl-6 text-bone">
            {item.verifiedReleases.map((v) => (
              <li key={v.runId}>
                <Link to={`/runs/${v.runId}`} className="underline decoration-steel hover:text-amber">
                  {v.jobName} · item #{v.itemId}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      {timeline.length > 0 && (
        <section aria-label="Conversation" className="grid min-w-0 gap-7">
          {timeline.map(({ key, content }, index) => (
            <div key={key} id={index === timeline.length - 1 ? "latest" : undefined} tabIndex={-1} className="min-w-0 wrap-anywhere">
              <div id={key === `run-${run.id}` ? "report" : undefined} tabIndex={-1}>{content}</div>
            </div>
          ))}
        </section>
      )}
      {!timeline.length && <div id="latest" tabIndex={-1} />}
      {reply && replyRun && (
        <Reply
          reply={reply}
          runId={replyRun.id}
          stale={replyStale}
          replied={item.replied}
          onChange={(value) =>
            void act(async () => {
              if (value) await api.markReplied(replyRun.id, true);
              else await Promise.all(item.runs.filter((r) => r.repliedAt).map((r) => api.markReplied(r.id, false)));
            })
          }
        />
      )}

      {showChanges && item.withChanges && (
        <Changes
          key={`changes-${item.withChanges.id}`}
          run={item.withChanges}
          job={job}
          wholeBranch
          shipped={item.state === "released" || item.state === "partial" || item.state === "merged"}
          touchedHooks={touchedHooks}
          focusFile={focusFile}
          onFilesLoaded={handleFilesLoaded}
        />
      )}

      {showRelease && job && (
        <ReleaseBox
          key={`release-${item.latest.id}`}
          item={item}
          job={job}
          onReleased={() => void poll.refresh()}
          onPreviewLoaded={handlePreviewLoaded}
        />
      )}

      {!held && !withPi && thread && (
        <div id="decision" tabIndex={-1} className="scroll-mt-6">
          <Composer key={item.id} item={item} job={job} thread={thread} busy={activeRun} stale={!!poll.error}
            onStarted={poll.refresh} onDismiss={waiting ? () => void act(() => api.cancelRun(waiting.id)) : undefined} />
        </div>
      )}
      {item.root.payload && <Link to="#submission" className="justify-self-start text-[13px] text-fog hover:text-bone">↑ Original submission</Link>}

      <div id="log" tabIndex={-1}>
        <Disclosure
          key={`inspect-${run.id}`}
          title={`Details & log · Run #${run.id}${item.runs.length > 1 ? " (selected)" : ""}`}
          defaultOpen={selectedActive || selectedFailed}
        >
          <div className="grid gap-4 px-4 py-4">
            <RunDetails run={run} job={job} handoff={item.handoffs?.find((h) => h.runId === run.id) ?? null} />

            <div className="grid gap-1.5">
              <span className="text-[12px] font-semibold text-fog">Log</span>
              <LogView key={run.id} runId={run.id} live={selectedActive} />
            </div>
          </div>
        </Disclosure>
      </div>

      {handoffOpen && (
        <HandoffDialog
          target={{ kind: "item", runId: item.latest.id, title: itemTitle(item, job?.name) }}
          onClose={() => setHandoffOpen(false)}
          onHandedOff={() => void poll.refresh()}
        />
      )}
    </article>
  );
}

function runRelation(run: Run) {
  if (run.retryOf) return `Retry of #${run.retryOf}`;
  if (run.followUpOf) {
    const label = { change: "Follow-up to", propose: "Proposal for", release: "Release of", ask: "Question about", command: "Follow-up to" };
    return `${label[run.mode]} #${run.followUpOf}`;
  }
  return { feedback: "Feedback", watch: "Watch", webhook: "Webhook", schedule: "Scheduled", manual: "Manual" }[run.trigger];
}

function RelatedOutcomes({ item }: { item: Item }) {
  const { data, error } = usePoll(api.outcomes, 30_000);
  if (error) return <Link className="text-sm text-fog underline" to={outcomeView}>Review outcomes</Link>;
  if (!data) return null;
  const linked = data.filter(row => row.items.some(i => i.itemId === item.id || i.batchId === item.id));
  if (!linked.length) return <Link className="inline-flex min-h-9 items-center gap-2 justify-self-start text-sm font-medium text-fog hover:text-amber"
    state={{ outcomeDraft: { goal: "", success: "", itemIds: [item.id] } }} to={outcomeView}>
    <Target aria-hidden className="size-4" />Track outcome
  </Link>;
  return <section aria-label="Linked outcomes" className="grid gap-3 border-t border-steel/40 pt-3">
    {linked.map(o => <div key={o.id} className="grid gap-1">
      <Link className="inline-flex min-h-8 items-center gap-2 justify-self-start text-sm font-semibold text-amber hover:underline" to={`/outcomes?id=${o.id}`}>
        <Target aria-hidden className="size-4 shrink-0" /><span className="wrap-anywhere">{o.goal}</span>
      </Link>
      {o.status === "open" ? <p className="max-w-prose text-sm whitespace-pre-wrap text-fog wrap-anywhere">Success criteria: {o.success}</p> :
        <span className="text-sm text-fog">{o.status === "verified" ? "Owner verified" : "Stopped"}</span>}
    </div>)}
  </section>;
}

function ItemHeader({ run, item, job, actions, openChat, reviewNav }: {
  reviewNav: boolean;
  run: Run; item: Item; job: Job | null; actions: ReactNode; openChat: (id: number) => void;
}) {
  const { reference, kind } = itemFields(item.root);
  const submission = summarizePayload(item.root.payload).headline;
  const proposal = item.state === "approval" && (!item.latestHandoff || item.latestHandoff.returnedAt) ? latestProposal(item) : null;
  const sourceChat = run.sourceChatId;
  return (
    <header className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-fog">
        <Link to="/inbox" className="hover:text-bone">Inbox</Link>
        <span aria-hidden>/</span>
        <Link to={`/jobs/${run.jobId}`} className="wrap-anywhere hover:text-bone">Job #{run.jobId}{job && submission && ` · ${job.name}`}</Link>
        <span aria-hidden>/</span>
        <Link to={`/runs/${item.id}`} className="hover:text-bone">Item #{item.id}</Link>
        <ItemPill item={item} />
        {reference && <span className="chip chip-mono">{reference}</span>}
        {kind && <span className="chip capitalize">{kind}</span>}
      </div>
      <h1 className="run-title wrap-anywhere">
        {submission ?? job?.name ?? `Run #${run.id}`}
        {(submission || job) && <span className="ml-3 inline-block align-middle font-mono text-sm font-medium tracking-normal text-fog">Run #{run.id}</span>}
      </h1>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-fog">
        {item.runs.length === 1 && <span>{runRelation(run)}</span>}
        <span>{dateTime(run.startedAt ?? run.createdAt)}</span>
        <FlowLink run={run} />
        {sourceChat && <button type="button" onClick={() => openChat(sourceChat)} className="hover:text-bone">Started by chat #{sourceChat}</button>}
        <span>{run.mode === "command" ? "Command" : agentLabel(run.agent)}{job && ` · ${repoName(job.repoPath)}`}</span>
        {!reviewNav && run.status !== "awaiting_approval" && <Link to="#report" className="hover:text-bone">Report ↓</Link>}
        {!reviewNav && <Link to="#log" className="hover:text-bone">Details &amp; log ↓</Link>}
      </div>
      {proposal?.status === "succeeded" && proposal.summaryHeadline && proposal.summaryHeadline !== submission && (
        <p className="max-w-prose text-sm leading-relaxed wrap-anywhere">
          <span className="font-semibold text-amber">Proposal: </span>{proposal.summaryHeadline.replace(/^(?:proposal|recommendation):\s+(?=\S)/i, "")}
        </p>
      )}
      <div className="flex flex-wrap gap-2">{actions}</div>
      <RelatedOutcomes item={item} />
    </header>
  );
}
