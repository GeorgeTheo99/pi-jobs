import { Check, LoaderCircle, MessagesSquare, RefreshCw, Sparkles, Terminal } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { AgentSelect } from "@/components/AgentSelect";
import { LiveActivity } from "@/components/LiveActivity";
import { Markdown } from "@/components/Markdown";
import { Disclosure } from "@/components/ui";
import { agentLabel, isActive, type AgentId, type Job, type Run } from "@/lib/api";
import { duration, repoName, summarizePayload } from "@/lib/format";
import { useNow } from "@/lib/usePoll";

export function Approval({
  run,
  job,
  proposal = null,
  withPi = false,
  onApprove,
  onDismiss,
  onPropose,
  onChangeAgent,
  onHandoff,
}: {
  run: Run;
  job: Job | null;
  proposal?: Run | null;
  withPi?: boolean;
  onApprove: (instructions?: string, agent?: AgentId | null) => void;
  onDismiss: () => void;
  onPropose?: (agent?: AgentId | null, instructions?: string) => void;
  onChangeAgent?: (agent: AgentId | null) => void;
  onHandoff?: () => void;
}) {
  const { fields } = summarizePayload(run.payload);
  const paused = job?.enabled === false;
  const isCommand = run.mode === "command" || job?.kind === "command";
  const proposalRunning = proposal !== null && isActive(proposal.status);
  const now = useNow(proposalRunning ? 1000 : 30_000);
  const proposalReady = proposal !== null && proposal.status === "succeeded" && Boolean(proposal.summary?.trim());
  const proposalFailed = proposal !== null && (proposal.status === "failed" || proposal.status === "timed_out");
  const [note, setNote] = useState("");
  const serverOverride = run.agentOverride ? run.agent : null;
  const [prevServerAgent, setPrevServerAgent] = useState(`${run.id}:${serverOverride ?? ""}`);
  const [selectedOverride, setSelectedOverride] = useState<AgentId | null>(serverOverride);
  const serverKey = `${run.id}:${serverOverride ?? ""}`;
  if (serverKey !== prevServerAgent) {
    setPrevServerAgent(serverKey);
    setSelectedOverride(serverOverride);
  }
  const jobDefaultAgent = job?.effectiveAgent ?? run.agent;
  const effectiveAgent = selectedOverride ?? jobDefaultAgent;
  const agentChanged = selectedOverride !== null || Boolean(run.agentOverride);
  const chatRunId = proposal?.id ?? run.id;

  const handlePropose = () => {
    if (!onPropose) return;
    const trimmed = note.trim() || undefined;
    if (agentChanged && trimmed) onPropose(selectedOverride, trimmed);
    else if (agentChanged) onPropose(selectedOverride);
    else if (trimmed) onPropose(undefined, trimmed);
    else onPropose();
  };

  const handleApprove = () => {
    const trimmed = note.trim() || undefined;
    if (agentChanged) onApprove(trimmed, selectedOverride);
    else onApprove(trimmed);
  };

  return (
    <section aria-labelledby="approval-title" className="grid gap-4 border-t border-steel/40 pt-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="approval-title" className="section-heading">
          {withPi ? "With Pi" : "Start this run?"}
        </h2>
        <p className="text-[13px] text-fog">
          {withPi ? "Return this item to pi-jobs before starting a run." : isCommand ? (
            <>
              Approving runs <span className="font-mono text-bone">{job?.command ?? "command"}</span>
              {job && (
                <>
                  {" "}
                  in <span className="font-mono text-bone">{job.repoPath}</span>
                </>
              )}
            </>
          ) : (
            <>
              Approving starts {agentLabel(effectiveAgent)}
              {job && (
                <>
                  {" "}
                  on <span className="font-mono text-bone">{repoName(job.repoPath)}</span> @ <span className="font-mono text-bone">{job.baseRef}</span>
                </>
              )}
              {job?.autoRelease ? <span className="text-amber"> · auto-releases on passing check</span> : null}
            </>
          )}
        </p>
      </div>

      {proposalRunning && proposal && (
        <div className="grid gap-2.5 rounded-[12px] border border-amber/40 bg-amber/10 px-4 py-3 text-[13.5px]">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="flex items-center gap-2 font-semibold text-amber">
              <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
              {proposal.status === "queued" ? "Queued for read-only proposal…" : "Preparing read-only proposal…"}
            </span>
            <Link to={`/runs/${proposal.id}`} className="text-[12.5px] font-semibold text-bone underline hover:text-amber">
              Log #{proposal.id}
            </Link>
          </div>
          {proposal.status === "running" && proposal.live && (
            <LiveActivity live={proposal.live} phases={proposal.phases} fallback="Reviewing item…" compact now={now} />
          )}
        </div>
      )}

      {proposalReady && proposal && (
        <div className="grid gap-3 rounded-[12px] border border-amber/35 bg-amber/5 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-fog">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 font-bold tracking-wider text-amber uppercase">
                <Sparkles aria-hidden className="size-3.5" />
                Agent proposal
              </span>
              <span>{agentLabel(proposal.agent)}</span>
              {proposal.startedAt && <span>· {duration(proposal.startedAt, proposal.finishedAt)}</span>}
              <Link to={`/runs/${proposal.id}`} className="font-mono hover:text-bone" title="Inspect proposal run log">
                #{proposal.id}
              </Link>
            </div>
            {!withPi && onPropose && (
              <button type="button" className="inline-flex items-center gap-1 font-semibold text-fog hover:text-bone" onClick={handlePropose}>
                <RefreshCw aria-hidden className="size-3" />
                Re-run proposal
              </button>
            )}
          </div>
          <Markdown text={proposal.summary!} />
        </div>
      )}

      {proposalFailed && proposal && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-red/40 bg-red/10 px-3.5 py-2.5 text-[13px] text-red">
          <span>
            Proposal failed: {proposal.error ?? "check log"}.{" "}
            <Link to={`/runs/${proposal.id}`} className="underline">
              Log #{proposal.id}
            </Link>
          </span>
          {!withPi && onPropose && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={handlePropose}>
              <RefreshCw aria-hidden className="size-3" />
              Retry proposal
            </button>
          )}
        </div>
      )}

      {fields.length > 0 && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-1.5 text-[13px]">
          {fields.map((field) => (
            <div key={field.label} className="contents">
              <dt className="text-fog">{field.label}</dt>
              <dd className="min-w-0 break-words whitespace-pre-wrap text-bone">{field.value}</dd>
            </div>
          ))}
        </dl>
      )}

      <div className="grid gap-2">
        {run.payload && (
          <Disclosure title="Raw payload">
            <pre className="log-view max-h-72 overflow-auto px-4 py-3 whitespace-pre-wrap text-bone">{run.payload}</pre>
          </Disclosure>
        )}
        {job && !isCommand && (
          <Disclosure title="Job instructions">
            <pre className="log-view max-h-72 overflow-auto px-4 py-3 whitespace-pre-wrap text-bone">{job.prompt}</pre>
          </Disclosure>
        )}
      </div>

      {!withPi && !isCommand && (
        <div className="grid gap-3 sm:grid-cols-[minmax(220px,300px)_minmax(0,1fr)]">
          <div className="grid content-start gap-1.5">
            <label htmlFor="approval-agent" className="text-[12px] font-semibold text-fog">
              Model for this run
            </label>
            <AgentSelect
              id="approval-agent"
              ariaLabel="Model for this run"
              className="field text-[13px]"
              value={selectedOverride}
              defaultLabel={`Job default (${agentLabel(jobDefaultAgent)})`}
              onChange={(next) => {
                setSelectedOverride(next);
                onChangeAgent?.(next);
              }}
            />
          </div>
          <label className="grid content-start gap-1.5">
            <span className="text-[12px] font-semibold text-fog">Optional note when starting</span>
            <input
              type="text"
              className="field text-[13px]"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Optional guidance for this run…"
            />
          </label>
        </div>
      )}

      <div className="sticky-actions flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <Link to={`/chats?runId=${chatRunId}`} className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-fog hover:text-bone">
            <MessagesSquare aria-hidden className="size-3.5" />
            Chat about it
          </Link>
          {onHandoff && (
            <button
              type="button"
              className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-fog hover:text-bone"
              onClick={onHandoff}
            >
              <Terminal aria-hidden className="size-3.5" />
              Prompt &amp; Pi handoff
            </button>
          )}
          {paused && <span className="text-[12px] text-fog">Job is paused. Resume it to start.</span>}
        </div>
        <div className="flex w-full flex-wrap justify-end gap-2 sm:w-auto">
          <button type="button" className="btn btn-ghost" onClick={onDismiss}>
            Dismiss
          </button>
          {!withPi && !isCommand && onPropose && !proposalRunning && !proposalReady && (
            <button type="button" className="btn btn-ghost" onClick={handlePropose}>
              <Sparkles aria-hidden className="size-3.5" />
              Review &amp; propose first
            </button>
          )}
          {!withPi && (
            <button type="button" className="btn btn-primary" disabled={paused} onClick={handleApprove}>
              <Check aria-hidden className="size-3.5" />
              Start
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
