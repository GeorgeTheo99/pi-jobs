import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { TRIGGER_LABELS, agentLabel, api, type HandoffRecord, type Job, type Run, type RunPhase } from "@/lib/api";
import { dateTime, queuedBehind, runDelaySummary, runDuration } from "@/lib/format";
import { handoffStatus } from "@/lib/handoff";
import { useNow } from "@/lib/usePoll";

const MAX_LOG_CHARS = 2_000_000;

export function RunDetails({ run, job, handoff = null }: { run: Run; job: Job | null; handoff?: HandoffRecord | null }) {
  const now = useNow(1000);
  const delay = runDelaySummary(run, now);
  const dur = runDuration(run, now);
  const rows: [string, ReactNode][] = [
    [
      "Trigger",
      run.followUpOf !== null
        ? `${run.mode === "ask" ? "Question" : run.mode === "propose" ? "Proposal" : run.mode === "release" ? "Release" : "Follow-up"} after #${run.followUpOf}`
        : `${TRIGGER_LABELS[run.trigger]}${run.caughtUp ? " (caught up)" : ""}`,
    ],
    [
      "Agent",
      run.mode === "command"
        ? "None (command job)"
        : agentLabel(run.status === "awaiting_approval" && !run.agentOverride ? (job?.effectiveAgent ?? run.agent) : run.agent),
    ],
    ["Started by", run.decision
      ? `${run.mode === "release" && run.decision.autoRelease ? "Auto-release · " : ""}Agent: ${run.decision.profile}`
      : run.requestedBy === "autoRelease" ? "Auto-release" : (run.requestedBy ?? (run.followUpOf === null && run.trigger !== "manual" ? TRIGGER_LABELS[run.trigger] : "Manual"))],
    ...(run.scheduledFor ? [["Scheduled for", dateTime(run.scheduledFor)] as [string, ReactNode]] : []),
    ["Created", dateTime(run.createdAt)],
    [
      "Started",
      run.startedAt
        ? dateTime(run.startedAt)
        : run.status === "awaiting_approval"
          ? "Waiting for approval"
          : run.waitReason === "sleep_settle"
            ? "Waiting 1 min after sleep"
            : run.status === "queued" && run.notBefore && Date.parse(run.notBefore) > now
              ? `Retry at ${dateTime(run.notBefore)}`
              : (queuedBehind(run) ?? "Not started"),
    ],
    ...(delay ? [["Delay", <span key="delay" className="text-amber">{delay}</span>] as [string, ReactNode]] : []),
    ["Duration", dur.slept ? <span key="dur" className="text-amber">{dur.text}</span> : dur.text],
    ["Exit code", run.exitCode ?? "n/a"],
    ["Check", run.checkStatus ? (run.checkStatus === "passed" ? "Passed" : "Failed") : "n/a"],
    ...(run.failureKind ? [["Failure kind", <span key="fk" className="font-mono text-[12px] text-amber">{run.failureKind}</span>] as [string, ReactNode]] : []),
    ...(run.phases && run.phases.length > 0
      ? [["Phases", <PhaseBadges key="phases" phases={run.phases} />] as [string, ReactNode]]
      : []),
  ];
  if (run.retryOf !== null) {
    rows.push([
      "Retry of",
      <Link key="retry" to={`/runs/${run.retryOf}`} className="hover:text-bone">
        #{run.retryOf}
      </Link>,
    ]);
  }
  if (job && job.kind === "command") {
    rows.push(["Directory", <span key="dir" className="font-mono text-[12px]">{job.repoPath}</span>]);
    rows.push(["Command", <span key="cmd" className="font-mono text-[12px]">{job.command}</span>]);
  } else if (job) rows.push(["Repository", <span key="repo" className="font-mono text-[12px]">{job.repoPath}</span>]);
  if (run.worktree) rows.push([run.status === "running" ? "Worktree" : "Worktree (kept)", <span key="wt" className="font-mono text-[12px]">{run.worktree}</span>]);
  if (handoff) {
    rows.push([
      "Pi session",
      <span key="handoff" className="font-mono text-[12px]">
        Handed to Pi session · {handoff.tmuxWindowName} ({handoff.currentTarget ?? handoff.tmuxTarget}) · {handoffStatus(handoff)}
      </span>,
    ]);
  }
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-[13px]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-fog">{label}</dt>
          <dd className="min-w-0 break-words text-bone">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function PhaseBadges({ phases }: { phases: RunPhase[] }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[12px]">
      {phases.map((p, idx) => {
        const ms = p.finishedAt ? Math.max(0, Date.parse(p.finishedAt) - Date.parse(p.startedAt)) : null;
        const sec = ms === null ? "…" : ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`;
        const color =
          p.status === "succeeded"
            ? "text-green"
            : p.status === "failed" || p.status === "timed_out"
              ? "text-red"
              : p.status === "running"
                ? "text-amber"
                : "text-fog";
        return (
          <span key={`${p.name}-${idx}`} className={color} title={p.error ?? `${p.name}: ${p.status}`}>
            {idx > 0 && <span className="mr-1.5 text-fog">→</span>}
            {p.name} ({sec})
          </span>
        );
      })}
    </span>
  );
}

export function LogView({ runId, live }: { runId: number; live: boolean }) {
  const [text, setText] = useState("");
  const offsetRef = useRef(0);
  const doneRef = useRef(false);
  const boxRef = useRef<HTMLPreElement>(null);
  const followRef = useRef(true);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        for (;;) {
          const chunk = await api.log(runId, offsetRef.current);
          if (stopped) return;
          offsetRef.current = chunk.offset;
          doneRef.current = chunk.done;
          if (chunk.text) setText((current) => (current + chunk.text).slice(-MAX_LOG_CHARS));
          if (chunk.offset >= chunk.size) break;
        }
      } catch {
        // Retry on next tick.
      }
      if (!stopped && !doneRef.current) timer = window.setTimeout(() => void tick(), 1500);
    };
    void tick();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [runId, live]);

  useEffect(() => {
    const box = boxRef.current;
    if (box && followRef.current) box.scrollTop = box.scrollHeight;
  }, [text]);

  return (
    <pre
      ref={boxRef}
      onScroll={(e) => {
        const box = e.currentTarget;
        followRef.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
      }}
      className="log-view max-h-[min(62vh,640px)] min-h-24 overflow-auto rounded-[9px] px-4 py-3 whitespace-pre-wrap break-words text-bone/90"
    >
      {text || (live ? "Waiting for output…" : "No output.")}
    </pre>
  );
}
