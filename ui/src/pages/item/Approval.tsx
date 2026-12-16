import { Check, Play, Sparkles, Wrench } from "lucide-react";
import { Disclosure } from "@/components/ui";
import type { ItemThread, Job } from "@/lib/api";
import { describeSchedule } from "@/lib/format";
import type { Item } from "@/lib/items";

/** Decisions live beside the same composer before and after work starts. */
export function Approval({ item, thread, job, disabled, send, onFix, fixed, onDismiss }: {
  item: Item;
  thread: ItemThread;
  job: Job | null;
  disabled: boolean;
  send: (message: string, action?: ItemThread["action"]) => void;
  onFix?: () => void;
  fixed?: boolean;
  onDismiss?: () => void;
}) {
  const { action, choices, autoRelease, command } = thread;
  const waiting = item.latestWork.status === "awaiting_approval";
  const retry = action === "retry" || (action === "proceed" && !!command);
  const paused = waiting && job?.enabled === false;
  const findFix = item.state === "failed" && (item.latest.mode !== "ask" || item.latest.status !== "succeeded");
  const fix = !fixed && onFix ? thread.jobFix : null;
  const suggest = command && action === "retry" && !findFix && !fix && !fixed && !item.latestWork.closedAt &&
    item.latestWork.mode === "command" && item.runs.some((r) => r.mode === "command" && ["failed", "timed_out"].includes(r.status));
  if (!action && !waiting && !findFix) return null;
  return (
    <section aria-label="Next step" className="grid min-w-0 gap-3 text-[13px] text-fog">
      {waiting && job?.prompt && !command && (
        <Disclosure title="Job instructions">
          <pre className="log-view px-4 py-3 whitespace-pre-wrap wrap-anywhere text-bone">{job.prompt}</pre>
        </Disclosure>
      )}
      {fixed && <p role="status" className="text-bone">Job #{item.root.jobId} updated for future runs. The command wasn’t rerun.</p>}
      {fix && (
        <div className="grid justify-items-start gap-2 wrap-anywhere">
          <strong className="text-bone">Recommended change for job #{item.root.jobId}</strong>
          <ul className="grid gap-1">
            {fix.changes.schedule !== undefined && <li>Schedule (server time): {describeSchedule(fix.before.schedule)} → <strong className="text-bone">{describeSchedule(fix.changes.schedule)}</strong></li>}
            {fix.changes.timeoutMinutes !== undefined && <li>Timeout: {fix.before.timeoutMinutes} min → <strong className="text-bone">{fix.changes.timeoutMinutes} min</strong></li>}
            {fix.changes.retries !== undefined && <li>Automatic retries: {fix.before.retries} → <strong className="text-bone">{fix.changes.retries}</strong></li>}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="btn btn-primary" disabled={disabled} onClick={onFix}>
              <Wrench aria-hidden className="size-4" /> Fix job
            </button>
            <span>Updates future runs only.</span>
          </div>
        </div>
      )}
      {command ? (
        <>
          {action === "proceed" && <p><strong className="text-bone">Proceed</strong> prepares and tests a fix on a separate branch. It won’t merge, publish or rerun the command.</p>}
          {item.latestWork.mode === "change" && <p>Use Continue in Pi to apply the fix. Check what already shipped before running again.</p>}
          <p className="wrap-anywhere">{waiting ? "Run" : "Run again uses the same input:"} <code className="text-bone">{command}</code> in {job?.repoPath}</p>
        </>
      ) : action ? (
        <p>{action === "proceed" ? "Proceed with the proposed solution." : "Start work using the job instructions."}{" "}
          {autoRelease ? <strong className="text-amber">This job can release automatically after checks pass.</strong> : "Changes return here for review."}
        </p>
      ) : null}
      {paused && <p>Resume the paused job before starting work.</p>}
      <div className="flex flex-wrap items-center gap-2">
        {findFix && (
          <button type="button" className="btn btn-primary" disabled={disabled} onClick={() => send(`Investigate why run #${item.latestWork.id} failed. Recommend a fix and how you'll verify it.`)}>
            <Sparkles aria-hidden className="size-4" /> Find a fix
          </button>
        )}
        {suggest && (
          <button type="button" className="btn btn-ghost" disabled={disabled}
            onClick={() => send("Review the failed command and any retries. If a job setting could prevent this failure, propose a specific job fix here for me to review.")}>
            <Sparkles aria-hidden className="size-4" /> Suggest job fix
          </button>
        )}
        {action === "start" && !command && (
          <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => send("Investigate the submission and recommend a solution.")}>Propose a solution</button>
        )}
        {action === "proceed" && (choices.length ? choices : [""]).map((choice) => (
          <button key={choice} type="button" className="btn btn-primary h-auto whitespace-normal wrap-anywhere" disabled={disabled || paused}
            onClick={() => send(choice ? `${choice.replace(/[.!]$/, "")}. Proceed.` : "Proceed", action)}>
            <Check aria-hidden className="size-4" />{choice ? `${choice} · Proceed` : "Proceed"}
          </button>
        ))}
        {(action === "start" || retry) && (
          <button type="button" className={`btn ${findFix || fix || action === "proceed" || item.latestWork.mode === "change" ? "btn-ghost" : "btn-primary"}`} disabled={disabled || paused}
            onClick={() => retry ? send("Run again", "retry") : send("Start work", "start")}>
            <Play aria-hidden className="size-4" />{retry ? "Run again" : "Start work"}
          </button>
        )}
        {onDismiss && <button type="button" className="btn btn-ghost" disabled={disabled} onClick={onDismiss}>Dismiss</button>}
      </div>
    </section>
  );
}
