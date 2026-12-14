import { Check, Play, Sparkles } from "lucide-react";
import { Disclosure } from "@/components/ui";
import type { ItemThread, Job } from "@/lib/api";
import type { Item } from "@/lib/items";

/** Decisions live beside the same composer before and after work starts. */
export function Approval({ item, thread, job, disabled, send, onDismiss }: {
  item: Item;
  thread: ItemThread;
  job: Job | null;
  disabled: boolean;
  send: (message: string, action?: ItemThread["action"]) => void;
  onDismiss?: () => void;
}) {
  const { action, choices, autoRelease, command } = thread;
  const waiting = item.latestWork.status === "awaiting_approval";
  const paused = waiting && job?.enabled === false;
  const findFix = item.state === "failed" && (item.latest.mode !== "ask" || item.latest.status !== "succeeded");
  if (!action && !waiting && !findFix) return null;
  return (
    <section aria-label="Next step" className="grid min-w-0 gap-3 text-[13px] text-fog">
      {waiting && job?.prompt && !command && (
        <Disclosure title="Job instructions">
          <pre className="log-view px-4 py-3 whitespace-pre-wrap wrap-anywhere text-bone">{job.prompt}</pre>
        </Disclosure>
      )}
      {command ? (
        <p className="wrap-anywhere">{waiting ? "Run" : "Run again with the same input:"} <code className="text-bone">{command}</code> in {job?.repoPath}</p>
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
        {action === "start" && !command && (
          <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => send("Investigate the submission and recommend a solution.")}>Propose a solution</button>
        )}
        {action === "proceed" && (choices.length ? choices : [""]).map((choice) => (
          <button key={choice} type="button" className="btn btn-primary h-auto whitespace-normal wrap-anywhere" disabled={disabled || paused}
            onClick={() => send(choice ? `${choice.replace(/[.!]$/, "")}. Proceed.` : "Proceed", action)}>
            <Check aria-hidden className="size-4" />{choice ? `${choice} · Proceed` : "Proceed"}
          </button>
        ))}
        {(action === "start" || action === "retry") && (
          <button type="button" className={`btn ${findFix ? "btn-ghost" : "btn-primary"}`} disabled={disabled || paused}
            onClick={() => send(action === "retry" ? "Run again" : "Start work", action)}>
            <Play aria-hidden className="size-4" />{action === "retry" ? "Run again" : "Start work"}
          </button>
        )}
        {onDismiss && <button type="button" className="btn btn-ghost" disabled={disabled} onClick={onDismiss}>Dismiss</button>}
      </div>
    </section>
  );
}
