import { directoryKey } from "./git.ts";
import { checkedAgain } from "./items.ts";
import { classifyFailureKind, type FailureKind } from "./result.ts";
import { ACTIVE_STATUSES, INTERRUPTED, NON_WORK_MODES, RELEASE_MODES, type Job, type Run, type Store } from "./store.ts";

/**
 * What a failed run needs, for whoever opens it: which kind of problem it is (the run's error has the
 * detail), what pi-jobs did or will do about it by itself, and what is left for the owner. Worked out
 * from the run as it is now, so it changes when a retry finishes or the job's settings do.
 */
export interface Resolution {
  kind: FailureKind;
  title: string;
  /** What pi-jobs did about the failure by itself, or will. */
  automatic: string;
  /** What is left for the owner to do. */
  next: string;
  /** The run retrying this one by itself, while it is queued or running. */
  retryRunId: number | null;
  /** A failed release that can be checked again (git and the verify command) without releasing again. */
  recheck: boolean;
  /** Other failures still open with the same cause, newest first: fixing the cause once settles them all. */
  sameCause: { runId: number; itemId: number; jobId: number; jobName: string }[];
}

type FailedRun = Pick<
  Run,
  "id" | "jobId" | "mode" | "status" | "agent" | "attempt" | "branch" | "baseCommit" | "error" | "summary" | "exitCode" | "checkStatus" | "failureKind" | "phases"
>;

/** A failed run's kind as recorded, or worked out the same way for runs from before kinds were. */
export function failureKindOf(run: FailedRun): FailureKind {
  return (
    run.failureKind ??
    classifyFailureKind({
      output: run.summary,
      error: run.error,
      exitCode: run.exitCode,
      checkFailed: run.checkStatus === "failed",
      pushFailed: /^Could not push /.test(run.error ?? ""),
      release: RELEASE_MODES.includes(run.mode),
      timedOut: run.status === "timed_out",
    })
  );
}

/** Whether a failed release is known to be out: its verify command ran (it only does once the result is on the base branch), or its error says so. */
const knownOut = (run: FailedRun) => (run.phases ?? []).some((phase) => phase.name === "verify") || /\bresult is on \S+/.test(run.error ?? "");

/**
 * What identifies a failure's cause across runs: its kind and its error with what differs from run to
 * run taken out (commit ids, numbers, temporary paths). A release's error is the agent's own wording
 * unless the verify command failed, whose last line is the same for every release it stops.
 */
export function causeKey(run: FailedRun): string | null {
  const error = run.error?.trim();
  // A stop or a timeout says when it ended, not why.
  if (!error || error.startsWith(INTERRUPTED) || error.startsWith("Timed out after ")) return null;
  const verify = /the verify command failed.*$/is.exec(error)?.[0];
  if (RELEASE_MODES.includes(run.mode) && !verify) return null;
  const text = (verify ?? error)
    .toLowerCase()
    .replace(/\/(?:private\/)?(?:tmp|var\/folders)\/\S+/g, "<tmp>")
    .replace(/\b[0-9a-f]{7,40}\b/g, "<id>")
    .replace(/\d+(?:\.\d+)*/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
  // Only a cause was left to compare, not just "the command exited with code <n>".
  if (/^the (?:command|agent) exited with (?:code <n>|a signal)$/.test(text)) return null;
  return `${failureKindOf(run)}|${text}`;
}

function automatic(run: FailedRun, kind: FailureKind, job: Job | null, retry: Run | null, auto: boolean): string {
  if (retry) {
    const attempt = `attempt ${retry.attempt} of ${Math.max(retry.attempt, (job?.retries ?? 0) + 1)}`;
    if (retry.status === "queued") return `pi-jobs retries it by itself: run #${retry.id} (${attempt}) is waiting to start.`;
    if (retry.status === "running") return `pi-jobs is retrying it by itself: run #${retry.id} (${attempt}) is running.`;
    return `pi-jobs retried it as run #${retry.id} (${attempt}), which ${retry.status === "succeeded" ? "succeeded" : retry.status === "canceled" ? "was canceled" : "failed too"}.`;
  }
  if (RELEASE_MODES.includes(run.mode)) {
    const never = "A release is never started again by itself: part of it may already be out.";
    if (auto && job?.enabled && job.autoReverify && run.status === "failed") {
      return `${never} pi-jobs checks again every 15 minutes and after a successful release or command in the same directory.`;
    }
    return auto ? `${never} pi-jobs checks this one again when another release or command job in the same directory succeeds, and counts it as released once the verify command passes.` : never;
  }
  if (run.mode === "propose") return "A first look isn't retried.";
  if (kind === "auth") return `Not retried: it would fail the same way until ${run.mode === "command" ? "that" : "the agent"} is signed in.`;
  if (kind === "config") return "Not retried: it would fail the same way until what it names is fixed.";
  if (kind === "check" && checkedAgain(run)) return "pi-jobs ran the check a second time, because only timeouts failed at first. That failed too.";
  if (kind === "check" || kind === "push") return "Not retried: starting over would discard the work the agent committed.";
  if (!job) return "Not retried: its job was deleted.";
  if (job.retries === 0) return "Not retried: the job's Retries is 0.";
  if (run.attempt > job.retries) return `Not retried again: this was the last of the job's ${job.retries + 1} attempts.`;
  if (!job.enabled) return "Not retried: the job is paused.";
  return "Not retried.";
}

/**
 * The resolution of a failed or timed-out run, or null for any other. `retry` is the run retrying it
 * (`Store.retryFor`), `latest` whether it is still its item's newest work, and `others` the open
 * failures to compare its cause with (`Store.openFailures`), left out where only the run itself matters.
 */
export function resolutionOf(
  run: Run,
  job: Job | null,
  context: { retry?: Run | null; latest?: boolean; others?: Run[]; jobName?: (jobId: number) => string; repoOf?: (jobId: number) => string | null } = {},
): Resolution | null {
  if (run.status !== "failed" && run.status !== "timed_out") return null;
  const kind = failureKindOf(run);
  const retry = context.retry ?? null;
  const release = RELEASE_MODES.includes(run.mode);
  const command = run.mode === "command";
  const interrupted = (run.error ?? "").startsWith(INTERRUPTED);
  const out = release && knownOut(run);
  const recheck = release && context.latest !== false && job !== null && run.baseCommit !== null;
  const verifyFailed = release && (run.phases ?? []).some((phase) => phase.name === "verify" && phase.status === "failed");
  const again = command ? "run the job again" : "send a message on the item: the agent continues from what it left";

  let title: string;
  let next: string;
  if (release) {
    title = out ? "The release went out, but isn't confirmed" : interrupted ? "pi-jobs stopped during the release" : run.status === "timed_out" ? "The release ran out of time" : "The release didn't finish";
    const check = job?.verifyCommand
      ? "Re-check asks git and the verify command whether it is out, without releasing again"
      : "Re-check asks git whether its result is on the base branch, without releasing again";
    next = context.latest === false
      ? "A later run of the item took over from this release: what the item needs now is on that run."
      : !recheck
      ? "Send a message on the item to have the agent fix what stopped it, or release again once the cause is gone."
      : out
      ? `Fix what the error names if it is still wrong, then ${check[0]!.toLowerCase()}${check.slice(1)}. Release again only if something still has to be deployed.`
      : `${check}. If it isn't out, send a message on the item to have the agent fix what stopped it, or release again once the cause is gone.`;
  } else if (interrupted) {
    title = "pi-jobs stopped while it was running";
    next = `Nothing says the run itself was wrong. To pick it up, ${again}.`;
  } else if (kind === "auth" && command) {
    title = "Something the command uses isn't signed in";
    next = "Sign in to the tool or service the error names, as the user and in the environment the pi-jobs service runs in, then run the job again.";
  } else if (kind === "auth") {
    title = `The agent (${run.agent}) isn't signed in`;
    next = "Sign it in on this Mac the way Settings runs it (the same command and environment), then run it again. Every run that uses this agent fails the same way until then.";
  } else if (kind === "config") {
    title = "Something the run needs is missing or set up wrong";
    next = `Fix what the error names (a missing program or file, the setup command, the agent in Settings), then ${again}. Preflight on the job's page tests its settings without starting a run.`;
  } else if (kind === "check") {
    title = "Its check command failed";
    next = `The work is committed${run.branch ? ` on ${run.branch}` : ""}. Send a message on the item to have the agent fix it and check again; if the check itself is wrong, fix the job's check command first.`;
  } else if (kind === "push") {
    title = "Its branch couldn't be pushed";
    next = `The work is committed${run.branch ? ` on ${run.branch}` : ""} in the repository. Fix what the push error names, then send a message on the item to push again.`;
  } else if (kind === "timeout") {
    title = `It ran out of time${job ? ` (${job.timeoutMinutes} min)` : ""}`;
    next = command
      ? "See the log for where it hung. Raise the job's timeout if the command needs longer, then run it again."
      : "What it did so far is kept. Send a message on the item to continue from there, and raise the job's timeout if the work needs longer.";
  } else {
    title = command ? "The command failed" : "The agent stopped with an error";
    next = command
      ? "Fix what the error names, then run the job again. If it was passing trouble (a network, a service), running it again is enough."
      : "Send a message on the item to continue from what it left, or see the log for what stopped it.";
  }

  const key = context.others ? causeKey(run) : null;
  const repo = context.repoOf?.(run.jobId) ?? null;
  const sameCause =
    key === null
      ? []
      : context
          .others!.filter((other) => other.id !== run.id && (context.repoOf?.(other.jobId) ?? null) === repo && causeKey(other) === key)
          .slice(0, 10)
          .map((other) => ({ runId: other.id, itemId: other.itemId, jobId: other.jobId, jobName: context.jobName?.(other.jobId) ?? `Job #${other.jobId}` }));

  return {
    kind,
    title,
    automatic: automatic(run, kind, job, retry, verifyFailed && Boolean(job?.verifyCommand) && context.latest !== false),
    next,
    retryRunId: retry && ACTIVE_STATUSES.includes(retry.status) ? retry.id : null,
    recheck,
    sameCause,
  };
}

/** A failed run's resolution with what the store knows: its retry, whether it is still the item's newest work, and the open failures that share its cause. */
export function resolve(store: Store, run: Run, itemRuns: Run[] = store.itemRuns(run.itemId)): Resolution | null {
  if (run.status !== "failed" && run.status !== "timed_out") return null;
  const latest = itemRuns.filter((r) => !NON_WORK_MODES.includes(r.mode)).at(-1)?.id === run.id && !itemRuns.some((r) => ACTIVE_STATUSES.includes(r.status));
  return resolutionOf(run, store.getJob(run.jobId), {
    retry: store.retryFor(run.id),
    latest,
    others: latest ? store.openFailures(run.id) : undefined,
    jobName: (jobId) => store.getJob(jobId)?.name ?? `Job #${jobId}`,
    repoOf: (jobId) => {
      const job = store.getJob(jobId);
      return job ? directoryKey(job.repoPath) : null;
    },
  });
}
