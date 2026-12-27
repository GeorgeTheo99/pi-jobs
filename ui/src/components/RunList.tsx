import { GitBranch } from "lucide-react";
import { Link } from "react-router-dom";
import { agentLabel, TRIGGER_LABELS, type Run } from "@/lib/api";
import { relativeTime, runDelaySummary, runDuration, summarizePayload } from "@/lib/format";
import { useNow } from "@/lib/usePoll";
import { StatusPill } from "./ui";
import { FlowLink } from "./flow/FlowLink";

/** `compact` drops the branch column for narrow side panels. */
export function RunList({ runs, jobNames, compact = false }: { runs: Run[]; jobNames?: Map<number, string>; compact?: boolean }) {
  const now = useNow(1000);
  return (
    <ul className="divide-y divide-steel/35 border-y border-steel/40">
      {runs.map((run) => {
        // What a webhook or watch run is about, so a list of them (or of runs to approve) says more than "Watch".
        const { headline } = summarizePayload(run.payload);
        const titledByTrigger = !jobNames && !headline;
        const failed = run.status === "failed" || run.status === "timed_out";
        const delay = runDelaySummary(run, now);
        const dur = runDuration(run, now);
        const failText = run.failureSummary ?? run.error ?? "";
        return (
          <li key={run.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center">
            <Link
              to={`/runs/${run.id}`}
              className={`grid items-center gap-x-4 gap-y-1.5 px-4 py-3 transition-colors duration-150 hover:bg-inkwell/70 ${
                compact
                  ? "grid-cols-[auto_minmax(0,1fr)_auto]"
                  : "sm:grid-cols-[136px_minmax(0,1.4fr)_minmax(0,1fr)_auto] sm:px-5"
              }`}
            >
              <span className="justify-self-start">
                <StatusPill run={run} />
              </span>
              <div className="min-w-0">
                <div className="line-clamp-2 text-[14px] font-semibold wrap-anywhere">
                  <span className="font-mono text-fog">#{run.id}</span>{" "}
                  {/* What the run was about leads; the job's name follows below. */}
                  {headline ?? (jobNames ? (jobNames.get(run.jobId) ?? "Deleted job") : TRIGGER_LABELS[run.trigger])}
                </div>
                <div className="break-words text-[12.5px] text-fog">
                  {jobNames && headline && `${jobNames.get(run.jobId) ?? "Deleted job"} · `}
                  {!titledByTrigger && `${TRIGGER_LABELS[run.trigger]} · `}
                  {run.mode === "command" ? "Command" : agentLabel(run.agent)} · {relativeTime(run.createdAt, now)}
                  {delay && <span className="text-amber"> · {delay}</span>}
                  {run.followUpOf !== null && ` · ${run.mode === "ask" ? "question" : run.mode === "propose" ? "proposal" : run.mode === "release" ? "release" : "follow-up"} after #${run.followUpOf}`}
                  {run.attempt > 1 && ` · attempt ${run.attempt}`}
                  {compact && (run.commits ?? 0) > 0 && <span className="text-bone"> · +{run.commits}</span>}
                </div>
              </div>
              <div className={`min-w-0 break-words font-mono max-sm:empty:hidden text-[12.5px] text-fog ${compact ? "hidden" : ""}`}>
                {failed && failText && failText !== headline ? (
                  <span className="line-clamp-2 font-sans text-red" title={failText}>
                    {failText}
                  </span>
                ) : run.summaryHeadline && run.summaryHeadline !== headline && !compact && run.mode !== "command" ? (
                  <span className="line-clamp-2 font-sans text-bone/90" title={run.summaryHeadline}>
                    {run.summaryHeadline}
                  </span>
                ) : run.branch ? (
                  <span className="inline-flex max-w-full flex-wrap items-center gap-1.5" title={run.branch}>
                    <GitBranch aria-hidden className="size-3.5 shrink-0" />
                    <span className="break-all">{run.branch}</span>
                    {run.commits !== null && <span className="shrink-0 text-bone">+{run.commits}</span>}
                  </span>
                ) : run.status === "succeeded" ? (
                  run.mode === "command" ? (run.summaryHeadline && run.summaryHeadline !== headline && <span className="line-clamp-2 font-sans text-bone/90">{run.summaryHeadline}</span>) : "No changes"
                ) : (
                  failText !== headline && failText
                )}
              </div>
              <div className={`text-[12.5px] tabular-nums ${dur.text === "—" ? "max-sm:hidden" : ""} sm:text-right ${dur.slept ? "text-amber" : "text-fog"}`}>
                {dur.text}
              </div>
            </Link>
            {!compact && run.flowInfo && <div className="pr-4"><FlowLink run={run} compact /></div>}
          </li>
        );
      })}
    </ul>
  );
}
