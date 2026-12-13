import { AlertTriangle, CheckCircle2, MessagesSquare, Play, RefreshCw, Sparkles, Square, Terminal } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Changes } from "@/components/Changes";
import { HandoffBanner, HandoffDialog } from "@/components/Handoff";
import { ItemPill } from "@/components/Items";
import { CopyButton, Disclosure, ErrorNote, Skeleton } from "@/components/ui";
import { agentLabel, api, isActive, type Job } from "@/lib/api";
import { relativeTime, repoName, runDelaySummary } from "@/lib/format";
import { itemFields, itemTitle, latestProposal, toItem, type Item } from "@/lib/items";
import { splitReply } from "@/lib/report";
import { useNow, usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { Approval } from "./Approval";
import { Composer } from "./Composer";
import { Turn } from "./Conversation";
import { ReleaseBox } from "./ReleaseBox";
import { Reply } from "./Reply";
import { LogView, RunDetails } from "./RunDetails";

export function ItemPage() {
  const runId = Number(useParams().id);
  const navigate = useNavigate();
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
  const [diagnosing, setDiagnosing] = useState(false);
  const [runningAgain, setRunningAgain] = useState(false);
  const [reverifying, setReverifying] = useState(false);
  const [reverifyNote, setReverifyNote] = useState<string | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const jobId = run?.jobId;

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
  const proposal = latestProposal(item);
  const selectedActive = isActive(run.status);
  const selectedFailed = run.status === "failed" || run.status === "timed_out";
  const latestWork = item.latestWork;
  const itemFailed = latestWork.status === "failed" || latestWork.status === "timed_out";
  const failureCause = latestWork.failureSummary ?? latestWork.error;
  const resolution = itemFailed ? (latestWork.resolution ?? null) : null;
  const fixCommand = latestWork.fixCommand ?? item.root.fixCommand ?? null;
  const autoReleaseNote = latestWork.autoReleaseNote ?? null;
  const rootDelay = runDelaySummary(item.latest, now);
  const isCommandItem = job?.kind === "command" || run.mode === "command";
  const hasResumableWorktree = !isCommandItem && !(itemFailed && latestWork.failureKind === "config" && !latestWork.sessionId);

  const diagnoseInChat = async () => {
    setDiagnosing(true);
    setActionError(null);
    try {
      const prompt = itemFailed
        ? `What went wrong in run #${latestWork.id} and what is the cleanest fix? Only propose a pi-jobs change or retry if that is the right fix (if the real fix belongs in the repo or on this machine, say so first).`
        : `What does run #${latestWork.id} need from me?`;
      const chat = await api.createChat(prompt, { runId: latestWork.id });
      navigate(`/chats/${chat.id}`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      setDiagnosing(false);
    }
  };

  const reverifyRelease = async (manual = false) => {
    setReverifying(true);
    setActionError(null);
    setReverifyNote(null);
    try {
      const res = await api.reverify(latestWork.id, manual);
      if (res.error) setActionError(`Checked again: ${res.error}`);
      else if (res.stillToShip.length === 0) setReverifyNote("Verified: everything is now shipped.");
      else setReverifyNote(`Still to ship: ${res.stillToShip.join("; ")}`);
      await poll.refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setReverifying(false);
    }
  };

  const runJobAgain = async () => {
    if (!job) return;
    setRunningAgain(true);
    setActionError(null);
    try {
      const started = await api.runJob(job.id);
      navigate(`/runs/${started.id}`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      setRunningAgain(false);
    }
  };

  return (
    <article className="grid max-w-[880px] gap-7">
      <ItemHeader
        item={item}
        job={job}
        actions={
          <>
            {activeRun && (
              <button type="button" className="btn btn-danger" onClick={() => void act(() => api.cancelRun(activeRun.id))}>
                <Square aria-hidden className="size-3.5" />
                {activeRun.status === "queued" ? "Cancel" : "Stop"}
              </button>
            )}
            <button type="button" className="btn btn-ghost" onClick={() => setHandoffOpen(true)}>
              <Terminal aria-hidden className="size-3.5" />
              Prompt &amp; Pi handoff
            </button>
            <Link to={`/chats?runId=${item.latest.id}`} className="btn btn-ghost">
              <MessagesSquare aria-hidden className="size-3.5" />
              Chat about it
            </Link>
            {!withPi && itemFinished && isCommandItem && !itemFailed && (
              <button type="button" className="btn btn-primary" disabled={runningAgain} onClick={() => void runJobAgain()}>
                <Play aria-hidden className="size-3.5" />
                {runningAgain ? "Starting…" : "Run again"}
              </button>
            )}
            {!inBatch && itemFinished && item.state !== "merged" && item.state !== "released" && item.state !== "partial" && (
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

      <ErrorNote error={actionError} />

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
                    Mark released
                  </button>
                </>
              )}
              <button type="button" className="btn btn-ghost btn-sm" disabled={diagnosing} onClick={() => void diagnoseInChat()}>
                <Sparkles aria-hidden className="size-3.5" />
                {diagnosing ? "Opening chat…" : "Diagnose in Chat"}
              </button>
              {!withPi && isCommandItem && (
                <button type="button" className="btn btn-primary btn-sm" disabled={runningAgain} onClick={() => void runJobAgain()}>
                  <Play aria-hidden className="size-3.5" />
                  {runningAgain ? "Starting…" : "Run again"}
                </button>
              )}
            </div>
          </div>
          {resolution && (
            <dl className="grid gap-x-3 gap-y-1.5 text-[13px] leading-relaxed sm:grid-cols-[auto_1fr]">
              <dt className="text-fog">By itself</dt>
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
              <dt className="text-fog">Next</dt>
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
                  <li key={line}>{line}</li>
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
          {reverifyNote && <p className="text-[12px] text-fog">{reverifyNote}</p>}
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

      {waiting && (
        <Approval
          withPi={withPi}
          run={waiting}
          job={job}
          proposal={proposal}
          onApprove={(instructions, agent) => void act(() => api.approveRun(waiting.id, instructions, agent))}
          onDismiss={() => void act(() => api.cancelRun(waiting.id))}
          onPropose={(agent, instructions) => void act(() => api.proposeRun(waiting.id, agent, instructions))}
          onChangeAgent={(agent) => void act(() => api.setRunAgent(waiting.id, agent))}
          onHandoff={() => setHandoffOpen(true)}
        />
      )}

      {!held && !waiting && (
        <section aria-label="Conversation" className="grid gap-7">
          {item.runs.map((r) => (
            <Turn key={r.id} run={r} selected={r.id === run.id} latest={r.id === item.latest.id} />
          ))}
        </section>
      )}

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

      {!withPi && item.canRelease && job && <ReleaseBox key={`release-${item.latest.id}`} item={item} job={job} onReleased={() => void poll.refresh()} />}

      {item.withChanges && itemFinished && (
        <Changes
          key={`changes-${item.withChanges.id}`}
          run={item.withChanges}
          job={job}
          wholeBranch
          shipped={item.state === "released" || item.state === "partial" || item.state === "merged"}
        />
      )}

      {!held && !waiting && !withPi && (
        hasResumableWorktree ? (
          <Composer key={`composer-${item.root.id}`} item={item} job={job} busy={activeRun} onStarted={() => void poll.refresh()} />
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-steel/30 bg-inkwell/35 px-4 py-3 text-[13px]">
            <span className="text-fog">
              {isCommandItem ? "Command runs have no worktree session to resume." : "Setup failed before an agent session started."}
            </span>
            <Link to={`/chats?runId=${item.latest.id}`} className="btn btn-ghost btn-sm">
              <MessagesSquare aria-hidden className="size-3.5" />
              Ask or edit job in Chat
            </Link>
          </div>
        )
      )}

      <Disclosure
        key={`inspect-${run.id}`}
        title={`Details & log · Run #${run.id}${item.runs.length > 1 ? " (selected)" : ""}`}
        defaultOpen={selectedActive || selectedFailed}
      >
        <div className="grid gap-4 px-4 py-4">
          <RunDetails run={run} job={job} handoff={item.handoffs?.find((h) => h.runId === run.id) ?? null} />
          {run.payload && (
            <details className="text-[12.5px]">
              <summary className="cursor-pointer font-semibold text-fog hover:text-bone">
                {item.root.trigger === "watch" ? "Raw report payload" : "Raw payload"}
              </summary>
              <pre className="log-view mt-2 overflow-x-auto rounded-[9px] px-4 py-3 whitespace-pre-wrap text-bone">{run.payload}</pre>
            </details>
          )}
          {item.chats && item.chats.length > 0 && (
            <div className="grid gap-1.5 text-[12.5px]">
              <span className="font-semibold text-fog">Related chats</span>
              <ul className="grid gap-1">
                {item.chats.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-baseline justify-between gap-2">
                    <Link to={`/chats/${c.id}`} className="font-semibold text-bone hover:text-amber">
                      Chat #{c.id}: {c.title}
                    </Link>
                    <span className="text-fog">{relativeTime(c.updatedAt, now)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="grid gap-1.5">
            <span className="text-[12px] font-semibold text-fog">Log</span>
            <LogView key={run.id} runId={run.id} live={selectedActive} />
          </div>
        </div>
      </Disclosure>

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

function ItemHeader({ item, job, actions }: { item: Item; job: Job | null; actions: ReactNode }) {
  const { reference, kind } = itemFields(item.root);
  const agents = [...new Set(item.runs.filter((r) => r.status !== "awaiting_approval" && r.mode !== "command").map((r) => r.agent))];
  return (
    <header className="grid gap-2.5">
      <Link to="/" className="justify-self-start text-[13px] text-fog hover:text-bone">
        ← Inbox
      </Link>
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-fog">
        {reference && <span className="chip chip-mono">{reference}</span>}
        {kind && <span className="chip capitalize">{kind}</span>}
        {job && (
          <Link to={`/jobs/${job.id}`} className="hover:text-bone">
            {job.name}
          </Link>
        )}
        {item.root.sourceChatId !== null && item.root.sourceChatId !== undefined && (
          <Link to={`/chats/${item.root.sourceChatId}`} className="chip hover:text-bone">
            Chat #{item.root.sourceChatId}
          </Link>
        )}
      </div>
      <h1 className="run-title break-words">{itemTitle(item, job?.name)}</h1>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-fog">
          <ItemPill item={item} />
          <span>
            {item.runs.length} run{item.runs.length === 1 ? "" : "s"}
            {job?.kind === "command" ? (
              ` · Command in ${repoName(job.repoPath)}`
            ) : (
              <>
                {agents.length > 0 && ` · ${agents.map(agentLabel).join(", ")}`}
                {job && ` · ${repoName(job.repoPath)}`}
              </>
            )}
          </span>
        </div>
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>
    </header>
  );
}
