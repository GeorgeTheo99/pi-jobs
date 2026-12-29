import { MessageSquare, Rocket } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { LiveActivity } from "@/components/LiveActivity";
import { Markdown, type MarkdownFileNav } from "@/components/Markdown";
import { StatusPill } from "@/components/ui";
import { isActive, isReleaseMode, type Run, type Verdict } from "@/lib/api";
import { dateTime, queuedBehind, relativeTime, runDelaySummary, runDuration } from "@/lib/format";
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

export function RunPill({ run }: { run: Run }) {
  if (run.status !== "succeeded" || isReleaseMode(run.mode)) return <StatusPill run={run} />;
  const verdict = run.verdict ?? "unknown";
  const [label, tone] =
    run.mode === "command"
      ? ["Succeeded", "pill-green"]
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
  feedback: "Feedback",
  watch: "Watch trigger",
  webhook: "Webhook trigger",
  schedule: "Scheduled run",
  manual: "Manual run",
};

function queuedMessage(run: Run, now: number): string {
  if (run.waitReason === "sleep_settle") {
    return "Waiting 1 min after sleep to confirm the Mac stays awake.";
  }
  if (run.notBefore && Date.parse(run.notBefore) > now) {
    return `Retrying at ${dateTime(run.notBefore)} (attempt ${run.attempt}).`;
  }
  return queuedBehind(run) ?? "Queued for an available runner slot.";
}

export function Turn({
  run,
  selected,
  latest,
  fileNav,
}: {
  run: Run;
  selected: boolean;
  latest: boolean;
  fileNav?: MarkdownFileNav;
}) {
  const now = useNow(1000);
  const active = isActive(run.status);
  const { report } = splitReply(run.summary ?? "");
  const long = report.length > 280 || report.split("\n").length > 4;
  const [expanded, setExpanded] = useState(selected || latest || !long);
  const release = run.mode === "release";
  if (run.mode === "command") return <CommandTurn run={run} selected={selected} />;
  const delay = runDelaySummary(run, now);
  const dur = runDuration(run, now);
  return (
    <div className="grid gap-3">
      {run.instructions !== null && run.retryOf === null ? (
        <div className="turn-you">
          <div className="turn-label">
            {release ? <Rocket aria-hidden className="size-3.5" /> : <MessageSquare aria-hidden className="size-3.5" />}
            {release ? `Release${releasedBy(run)}` : run.decision ? `Approved by ${run.decision.profile}` : run.followUpOf === null ? "You approved" : "You"} · {relativeTime(run.followUpOf === null && run.startedAt ? run.startedAt : run.createdAt, now)}
          </div>
          <p className="text-[15px] leading-relaxed whitespace-pre-wrap text-bone">{run.instructions}</p>
        </div>
      ) : (
        <p className="text-[12px] text-fog">
          {run.mode === "propose"
            ? `Proposed solution · ${relativeTime(run.createdAt, now)}`
            : run.retryOf !== null
              ? `Retry of #${run.retryOf} (attempt ${run.attempt})`
              : `${STARTED_BY[run.trigger]} · ${relativeTime(run.createdAt, now)}`}
          {run.decision?.action === "approve" && ` · Approved by ${run.decision.profile}`}
          {delay && <span className="ml-2 text-amber">· {delay}</span>}
        </p>
      )}

      <div className={`turn-agent ${selected ? "turn-selected" : ""}`} aria-current={selected ? "true" : undefined}>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[12px] text-fog">
          <Link to={`/runs/${run.id}#report`} className="text-[15px] font-bold text-bone hover:text-amber" title="Select this run for details and log">
            Run #{run.id}
          </Link>
          {selected && <span className="rounded bg-amber/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber">Selected</span>}
          <RunPill run={run} />
          <span className="chip" title="Written by the agent; compare with Executed checks and Changed files below">
            Agent-reported
          </span>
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
              fallback={release ? "Releasing…" : "Working on it…"}
              now={now}
            />
            {report && (
              <div className="grid gap-1.5 border-t border-steel/30 pt-3">
                <span className="section-label">Agent report</span>
                <Markdown text={report} fileNav={fileNav} />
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
            <div className={expanded ? "" : "turn-collapsed"} inert={!expanded}>
              <Markdown text={report} fileNav={fileNav} />
            </div>
          </>
        ) : run.failureSummary ?? run.error ? (
          <p className="text-[14px] text-red">{run.failureSummary ?? run.error}</p>
        ) : (
          <p className="text-[14px] text-fog">{active ? "" : "No report output."}</p>
        )}
        {report && long && !active && (
          <button type="button" className="justify-self-start text-[12px] font-semibold text-fog hover:text-bone" aria-expanded={expanded} onClick={() => setExpanded((e) => !e)}>
            {expanded ? "Show less" : "Show full report"}
          </button>
        )}
      </div>
    </div>
  );
}

const TAIL_LINES = 30;

function releasedBy(run: Run): string {
  if (run.decision) return ` · ${run.decision.autoRelease ? "automatic, authorized" : "authorized"} by ${run.decision.profile}`;
  if (run.requestedBy === "autoRelease") return " · automatic";
  return run.requestedBy ? ` · by ${run.requestedBy}` : "";
}

function CommandTurn({ run, selected }: { run: Run; selected: boolean }) {
  const now = useNow(1000);
  const active = isActive(run.status);
  const output = (run.summary ?? "").split("\n").slice(-TAIL_LINES).join("\n");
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
          <Link to={`/runs/${run.id}#report`} className="text-[15px] font-bold text-bone hover:text-amber" title="Select this run for details and log">
            Run #{run.id}
          </Link>
          {selected && <span className="rounded bg-amber/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber">Selected</span>}
          <RunPill run={run} />
          <span>Command</span>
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
              !active && <p className="text-[14px] text-fog">Command printed no output.</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
