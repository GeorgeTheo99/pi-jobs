import { AlertTriangle, ArrowUpCircle, CheckCircle2, MessagesSquare, Play, RefreshCw, Rocket, Sparkles, Square } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Changes } from "@/components/Changes";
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
import { PromoteBox } from "./PromoteBox";
import { ReleaseBox } from "./ReleaseBox";
import { Reply } from "./Reply";
import { LogView, RunDetails } from "./RunDetails";

/**
 * An item's page, like a pull request: the conversation of its runs (what started it, the owner's
 * questions and change requests, the agent's reports), its changes, the release, and a composer for
 * the next message. The run in the URL is the selected one, whose details and log are at the bottom.
 */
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
  const waiting = item.runs.find((r) => r.status === "awaiting_approval") ?? null;
  const itemFinished = !item.runs.some((r) => isActive(r.status));
  let replyIndex = -1;
  item.runs.forEach((r, index) => {
    if (!isActive(r.status) && splitReply(r.summary ?? "").reply !== null) replyIndex = index;
  });
  const replyRun = replyIndex === -1 ? null : item.runs[replyIndex]!;
  const reply = replyRun ? splitReply(replyRun.summary ?? "").reply : null;
  // A reply written before later changes or a release may no longer say what happened.
  const replyStale =
    replyRun !== null &&
    item.runs.slice(replyIndex + 1).some((r) => r.mode !== "ask" && r.mode !== "propose" && r.status === "succeeded");
  const proposal = latestProposal(item);
  const selectedActive = isActive(run.status);
  const selectedSilent = (run.status === "failed" || run.status === "timed_out") && !run.summary;
  const latestWork = item.latestWork;
  const itemFailed = latestWork.status === "failed" || latestWork.status === "timed_out";
  const failureCause = latestWork.failureSummary ?? latestWork.error;
  const fixCommand = latestWork.fixCommand ?? item.root.fixCommand ?? null;
  const autoReleaseNote = latestWork.autoReleaseNote ?? null;
  const rootDelay = runDelaySummary(item.latest, now);

  const diagnoseInChat = async () => {
    setDiagnosing(true);
    setActionError(null);
    try {
      const prompt = itemFailed
        ? `What went wrong in run #${latestWork.id} and what's the cleanest way to fix it? Only propose a pi-jobs change or retry if that's actually the right fix (if the real fix belongs in the repo or on this machine, say so first).`
        : `What does run #${latestWork.id} need from me and how should I handle it?`;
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
      if (res.error) setActionError(res.error);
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
    <article className="grid max-w-[880px] gap-8">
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
            {itemFinished && job?.kind === "command" && (
              <button type="button" className="btn btn-primary" disabled={runningAgain} onClick={() => void runJobAgain()}>
                <Play aria-hidden className="size-3.5" />
                {runningAgain ? "Starting…" : "Run again"}
              </button>
            )}
            {item.canPromote && (
              <a href="#promote" className="btn btn-ghost">
                <ArrowUpCircle aria-hidden className="size-3.5" />
                Promote…
              </a>
            )}
            {item.canRelease && (
              <a href="#release" className="btn btn-ghost">
                <Rocket aria-hidden className="size-3.5" />
                Release…
              </a>
            )}
            <Link to={`/chats?runId=${item.latest.id}`} className="btn btn-ghost">
              <MessagesSquare aria-hidden className="size-3.5" />
              Chat about it
            </Link>
            {itemFinished && item.state !== "merged" && item.state !== "released" && item.state !== "partial" && (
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

      {rootDelay && (
        <section aria-label="Schedule delay" className="rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5 text-[13px] text-amber">
          {rootDelay}
        </section>
      )}

      {itemFailed && itemFinished && (
        <section aria-label="Why it failed" className="grid gap-3 rounded-[12px] border border-red/45 bg-red/10 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="grid min-w-0 gap-1">
              <p className="flex items-center gap-2 text-[14px] font-semibold text-red">
                <AlertTriangle aria-hidden className="size-4 shrink-0" />
                {latestWork.status === "timed_out" ? "Timed out" : "Why this run failed"}
              </p>
              <p className="text-[13px] leading-relaxed break-words text-bone">
                {failureCause ?? "No error line was captured — check the log below or ask Chat to diagnose it."}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn btn-ghost btn-sm" disabled={diagnosing} onClick={() => void diagnoseInChat()}>
                <Sparkles aria-hidden className="size-3.5" />
                {diagnosing ? "Opening chat…" : "Diagnose & fix"}
              </button>
              {job?.kind === "command" && (
                <button type="button" className="btn btn-primary btn-sm" disabled={runningAgain} onClick={() => void runJobAgain()}>
                  <Play aria-hidden className="size-3.5" />
                  {runningAgain ? "Starting…" : "Run again"}
                </button>
              )}
            </div>
          </div>
          {fixCommand && (
            <div className="grid gap-1.5 rounded-[8px] border border-steel/40 bg-inkwell/70 px-3 py-2">
              <span className="text-[11px] font-semibold tracking-wide text-fog uppercase">Suggested command to run locally</span>
              <div className="flex items-center justify-between gap-2">
                <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[12px] text-bone">{fixCommand}</code>
                <CopyButton value={fixCommand} label="Copy command" />
              </div>
            </div>
          )}
        </section>
      )}

      {!itemFailed && fixCommand && itemFinished && (
        <section aria-label="Suggested command" className="grid gap-1.5 rounded-[12px] border border-amber/40 bg-amber/10 p-4">
          <span className="text-[12px] font-semibold text-amber">Suggested command to resolve this</span>
          <div className="flex items-center justify-between gap-2 rounded-[8px] border border-steel/40 bg-inkwell/70 px-3 py-2">
            <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[12px] text-bone">{fixCommand}</code>
            <CopyButton value={fixCommand} label="Copy command" />
          </div>
        </section>
      )}

      {autoReleaseNote && item.state === "review" && (
        <section aria-label="Automatic release skipped" className="rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5 text-[13px]">
          <p className="font-semibold text-amber">{autoReleaseNote}</p>
          <p className="mt-1 text-fog">
            Release it by hand below, or{" "}
            {job ? (
              <Link to={`/jobs/${job.id}`} className="text-bone underline hover:text-amber">
                update the job settings
              </Link>
            ) : (
              "update the job settings"
            )}{" "}
            so future runs can release automatically.
          </p>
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
              {Boolean(item.latestWork.stage === "production" ? job?.promoteVerifyCommand : job?.verifyCommand) && (
                <button type="button" className="btn btn-primary btn-sm" disabled={reverifying} onClick={() => void reverifyRelease(false)}>
                  <RefreshCw aria-hidden className="size-3.5" />
                  {reverifying ? "Checking…" : "Re-check now"}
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
            Fully released · verified {relativeTime(item.latestWork.verifiedAt, now)}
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
          run={waiting}
          job={job}
          proposal={proposal}
          onApprove={(instructions, agent) => void act(() => api.approveRun(waiting.id, instructions, agent))}
          onDismiss={() => void act(() => api.cancelRun(waiting.id))}
          onPropose={(agent) => void act(() => api.proposeRun(waiting.id, agent))}
          onChangeAgent={(agent) => void act(() => api.setRunAgent(waiting.id, agent))}
        />
      )}

      {!waiting && (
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

      {item.withChanges && itemFinished && (
        <Changes key={`changes-${item.withChanges.id}`} run={item.withChanges} job={job} wholeBranch shipped={item.state === "released" || item.state === "partial" || item.state === "merged"} />
      )}

      {item.canPromote && <PromoteBox key={`promote-${item.latest.id}`} item={item} onPromoted={() => void poll.refresh()} />}

      {item.canRelease && job && <ReleaseBox key={`release-${item.latest.id}`} item={item} job={job} onReleased={() => void poll.refresh()} />}

      {!waiting && job?.kind !== "command" && run.mode !== "command" && (
        <Composer
          key={`composer-${item.root.id}`}
          item={item}
          job={job}
          busy={activeRun}
          onStarted={() => void poll.refresh()}
        />
      )}

      {item.chats && item.chats.length > 0 && (
        <section aria-label="Related chats" className="grid gap-2">
          <h2 className="section-label">Related chats</h2>
          <ul className="grid gap-1.5">
            {item.chats.map((c) => (
              <li key={c.id} className="flex flex-wrap items-baseline justify-between gap-2 rounded-[10px] border border-steel/30 bg-inkwell/40 px-3.5 py-2 text-[13px]">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                  <Link to={`/chats/${c.id}`} className="font-semibold text-bone hover:text-amber">
                    Chat #{c.id}: {c.title}
                  </Link>
                  {c.actions.length > 0 && <span className="text-[12px] text-fog">· {c.actions.join(" · ")}</span>}
                </div>
                <span className="shrink-0 text-[12px] text-fog">{relativeTime(c.updatedAt, now)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-label={`Run #${run.id}`} className="grid gap-2">
        <h2 className="section-label">
          Run #{run.id}
          {item.runs.length > 1 && " (selected above)"}
        </h2>
        <RunDetails run={run} job={job} />
        {run.payload && (
          <Disclosure title={item.root.trigger === "watch" ? "Raw report" : "Raw payload"}>
            <pre className="log-view overflow-x-auto px-4 py-3 whitespace-pre-wrap text-bone">{run.payload}</pre>
          </Disclosure>
        )}
        <Disclosure key={`log-${run.id}`} title="Log" defaultOpen={selectedActive || selectedSilent || (itemFailed && run.mode === "command")}>
          <LogView key={run.id} runId={run.id} live={selectedActive} />
        </Disclosure>
      </section>
    </article>
  );
}

function ItemHeader({ item, job, actions }: { item: Item; job: Job | null; actions: ReactNode }) {
  const { reference, kind } = itemFields(item.root);
  // The agents that actually ran its runs (a release script runs none), not the job's current one.
  const agents = [...new Set(item.runs.filter((r) => r.mode !== "ship" && r.status !== "awaiting_approval").map((r) => r.agent))];
  return (
    <header className="grid gap-3">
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
            From Chat #{item.root.sourceChatId}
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
                {job && ` on ${repoName(job.repoPath)}`}
              </>
            )}
          </span>
        </div>
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>
    </header>
  );
}

