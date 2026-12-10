import { MessageSquare, Rocket } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { LiveActivity } from "@/components/LiveActivity";
import { Markdown } from "@/components/Markdown";
import { StatusPill } from "@/components/ui";
import { isActive, isReleaseMode, type Run, type Verdict } from "@/lib/api";
import { dateTime, relativeTime, runDelaySummary, runDuration } from "@/lib/format";
import { VERDICT_LABELS, splitReply } from "@/lib/report";
import { useNow } from "@/lib/usePoll";

const RUN_PILL: Record<Verdict, string> = {
  implemented: "pill-green",
  fixed: "pill-green",
  needs_decision: "pill-amber",
  cant_reproduce: "pill-muted",
  duplicate: "pill-muted",
  not_actionable: "pill-muted",
  unknown: "pill-green",
};

/** A run's outcome: its verdict when a change run succeeded, "Answered" for a question, else its status. */
export function RunPill({ run }: { run: Run }) {
  if (run.status !== "succeeded") return <StatusPill status={run.status} />;
  const verdict = run.verdict ?? "unknown";
  const [label, tone] =
    run.mode === "command"
      ? ["Succeeded", "pill-green"]
      : isReleaseMode(run.mode)
      ? ["Released", "pill-violet"]
      : run.mode === "ask"
      ? ["Answered", "pill-muted"]
      : run.mode === "propose"
      ? ["Proposal", "pill-muted"]
      : run.merged
        ? ["Merged", "pill-violet"]
        : verdict !== "unknown"
          ? [VERDICT_LABELS[verdict], RUN_PILL[verdict]]
          : (run.commits ?? 0) > 0
            ? ["Changes on branch", "pill-green"]
            : ["No changes", "pill-muted"];
  return (
    <span className={`pill ${tone}`}>
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {label}
    </span>
  );
}

const STARTED_BY: Record<Run["trigger"], string> = {
  watch: "The job's watch found this report",
  webhook: "The job's webhook received this",
  schedule: "The job's schedule started this",
  manual: "Started with Run now",
};

/** Honest explanation for why a queued run has not started yet. */
function queuedMessage(run: Run, now: number): string {
  if (run.waitReason === "sleep_settle") {
    return "Waiting for the Mac to stay awake for 1 min — paused during brief sleep wakes.";
  }
  if (run.notBefore && Date.parse(run.notBefore) > now) {
    return `Retrying at ${dateTime(run.notBefore)} (attempt ${run.attempt}).`;
  }
  return "Waiting for a free slot. It starts as soon as another run finishes.";
}

/** One exchange: what the owner asked or asked for (or what started the item), then the agent's reply. */
export function Turn({ run, selected, latest }: { run: Run; selected: boolean; latest: boolean }) {
  const now = useNow(1000);
  const active = isActive(run.status);
  const { report } = splitReply(run.summary ?? "");
  // Short replies show whole; long reports fold unless they are the newest or selected.
  const long = report.length > 280 || report.split("\n").length > 4;
  const [expanded, setExpanded] = useState(selected || latest || !long);
  const release = run.mode === "release";
  if (run.mode === "ship") return <ScriptReleaseTurn run={run} selected={selected} />;
  if (run.mode === "command") return <CommandTurn run={run} selected={selected} />;
  const delay = runDelaySummary(run, now);
  const dur = runDuration(run, now);
  return (
    <div className="grid gap-3">
      {run.instructions !== null && run.retryOf === null ? (
        <div className="turn-you">
          <div className="turn-label">
            {release ? <Rocket aria-hidden className="size-3.5" /> : <MessageSquare aria-hidden className="size-3.5" />}
            {/* A release may come from the job's Release automatically, not the owner. */}
            {release
              ? `${run.stage === "production" ? "Promotion" : run.stage === "staging" ? "Release to staging" : "Release"}${releasedBy(run)}`
              : run.followUpOf === null
                ? "Approved with note"
                : "You"}{" "}
            · {relativeTime(run.createdAt, now)}
          </div>
          <p className="text-[15px] leading-relaxed whitespace-pre-wrap text-bone">{run.instructions}</p>
        </div>
      ) : (
        <p className="text-[12px] text-fog">
          {run.mode === "propose"
            ? `Read-only proposal before approval · ${relativeTime(run.createdAt, now)}`
            : run.retryOf !== null
              ? `Retry of #${run.retryOf} (attempt ${run.attempt})`
              : `${STARTED_BY[run.trigger]} · ${relativeTime(run.createdAt, now)}`}
          {delay && <span className="ml-2 text-amber">· {delay}</span>}
        </p>
      )}

      <div className={`turn-agent ${selected ? "turn-selected" : ""}`} aria-current={selected ? "true" : undefined}>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[12px] text-fog">
          <span className="turn-label">Agent</span>
          <RunPill run={run} />
          <Link to={`/runs/${run.id}`} className="font-mono hover:text-bone" title="Select this run for its details and log">
            #{run.id}
          </Link>
          {run.startedAt && <span className={dur.slept ? "text-amber" : undefined}>{dur.text}</span>}
          {(run.commits ?? 0) > 0 && (
            <span className="text-bone">
              +{run.commits} commit{run.commits === 1 ? "" : "s"}
            </span>
          )}
        </div>
        {run.status === "queued" ? (
          <p className="text-[14px] text-fog">{queuedMessage(run, now)}</p>
        ) : run.status === "running" ? (
          <div className="grid gap-3">
            <LiveActivity
              live={run.live}
              phases={run.phases}
              fallback={release ? (run.stage === "production" ? "Promoting…" : "Releasing…") : "Working on it…"}
              now={now}
            />
            {report && (
              <div className="grid gap-1.5 border-t border-steel/30 pt-3">
                <span className="section-label">Agent report</span>
                <Markdown text={report} />
              </div>
            )}
            {!selected && (
              <Link to={`/runs/${run.id}`} className="justify-self-start text-[12.5px] font-semibold text-amber hover:underline">
                Watch full log
              </Link>
            )}
          </div>
        ) : report ? (
          <>
            {(run.status === "failed" || run.status === "timed_out") && (run.failureSummary ?? run.error) && (
              <p className="text-[14px] text-red">{run.failureSummary ?? run.error}</p>
            )}
            <div className={expanded ? "" : "turn-collapsed"}>
              <Markdown text={report} />
            </div>
          </>
        ) : run.failureSummary ?? run.error ? (
          <p className="text-[14px] text-red">{run.failureSummary ?? run.error}</p>
        ) : (
          <p className="text-[14px] text-fog">{active ? "" : "The agent printed no report."}</p>
        )}
        {report && long && !active && (
          <button type="button" className="justify-self-start text-[12px] font-semibold text-fog hover:text-bone" onClick={() => setExpanded((e) => !e)}>
            {expanded ? "Show less" : "Show the whole report"}
          </button>
        )}
      </div>
    </div>
  );
}

/** How many of a release script's last lines its turn shows; the whole output is in the log. */
const SHIP_TAIL_LINES = 30;

/** A release by script: the job's release script ran; what it printed (the end) instead of an agent's report. */
function ScriptReleaseTurn({ run, selected }: { run: Run; selected: boolean }) {
  const now = useNow(1000);
  const active = isActive(run.status);
  const output = (run.summary ?? "").split("\n").slice(-SHIP_TAIL_LINES).join("\n");
  const dur = runDuration(run, now);
  return (
    <div className="grid gap-3">
      <div className="turn-you">
        <div className="turn-label">
          <Rocket aria-hidden className="size-3.5" />
          {run.stage === "staging" ? "Release to staging" : "Release"}{releasedBy(run)} · {relativeTime(run.createdAt, now)}
        </div>
        <p className="font-mono text-[13px] break-all text-bone">{run.instructions}</p>
      </div>
      <div className={`turn-agent ${selected ? "turn-selected" : ""}`} aria-current={selected ? "true" : undefined}>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[12px] text-fog">
          <span className="turn-label">Release script</span>
          <RunPill run={run} />
          <Link to={`/runs/${run.id}`} className="font-mono hover:text-bone" title="Select this run for its details and log">
            #{run.id}
          </Link>
          {run.startedAt && <span className={dur.slept ? "text-amber" : undefined}>{dur.text}</span>}
          {run.baseCommit && <span className="font-mono">{run.baseCommit.slice(0, 12)}</span>}
        </div>
        {run.status === "queued" ? (
          <p className="text-[14px] text-fog">{queuedMessage(run, now)}</p>
        ) : run.status === "running" ? (
          <div className="grid gap-2">
            <LiveActivity live={run.live} phases={run.phases} fallback="Releasing…" now={now} />
            {!selected && (
              <Link to={`/runs/${run.id}`} className="justify-self-start text-[12.5px] font-semibold text-amber hover:underline">
                Watch full log
              </Link>
            )}
          </div>
        ) : (
          <>
            {(run.failureSummary ?? run.error) && <p className="text-[14px] text-red">{run.failureSummary ?? run.error}</p>}
            {output ? (
              <pre className="log-view max-h-80 overflow-auto px-4 py-3 whitespace-pre-wrap text-bone">{output}</pre>
            ) : (
              !active && <p className="text-[14px] text-fog">The release script printed nothing.</p>
            )}
            {run.status !== "succeeded" && (
              <p className="text-[13px] text-fog">Send a change below and the agent gets this output as context; then release again.</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** Who started a release: " · automatic", " · by <token name>", or nothing when not recorded. */
function releasedBy(run: Run): string {
  if (run.requestedBy === "autoRelease") return " · automatic";
  return run.requestedBy ? ` · by ${run.requestedBy}` : "";
}

/** A command job's run: what started it, then the end of what its command printed. */
function CommandTurn({ run, selected }: { run: Run; selected: boolean }) {
  const now = useNow(1000);
  const active = isActive(run.status);
  const output = (run.summary ?? "").split("\n").slice(-SHIP_TAIL_LINES).join("\n");
  const delay = runDelaySummary(run, now);
  const dur = runDuration(run, now);
  const cause = run.failureSummary ?? run.error;
  return (
    <div className="grid gap-3">
      <p className="text-[12px] text-fog">
        {run.retryOf !== null ? `Retry of #${run.retryOf} (attempt ${run.attempt})` : `${STARTED_BY[run.trigger]} · ${relativeTime(run.createdAt, now)}`}
        {delay && <span className="ml-2 text-amber">· {delay}</span>}
      </p>
      <div className={`turn-agent ${selected ? "turn-selected" : ""}`} aria-current={selected ? "true" : undefined}>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[12px] text-fog">
          <span className="turn-label">Command</span>
          <RunPill run={run} />
          <Link to={`/runs/${run.id}`} className="font-mono hover:text-bone" title="Select this run for its details and log">
            #{run.id}
          </Link>
          {run.startedAt && <span className={dur.slept ? "text-amber" : undefined}>{dur.text}</span>}
          {run.exitCode !== null && <span className="font-mono">exit {run.exitCode}</span>}
        </div>
        {run.status === "queued" ? (
          <p className="text-[14px] text-fog">{queuedMessage(run, now)}</p>
        ) : run.status === "running" ? (
          <div className="grid gap-2">
            <LiveActivity live={run.live} phases={run.phases} fallback="Running…" now={now} />
            {!selected && (
              <Link to={`/runs/${run.id}`} className="justify-self-start text-[12.5px] font-semibold text-amber hover:underline">
                Watch full log
              </Link>
            )}
          </div>
        ) : (
          <>
            {cause && <p className="text-[14px] text-red">{cause}</p>}
            {output ? (
              <pre className="log-view max-h-80 overflow-auto px-4 py-3 whitespace-pre-wrap text-bone">{output}</pre>
            ) : (
              !active && <p className="text-[14px] text-fog">The command printed nothing.</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
