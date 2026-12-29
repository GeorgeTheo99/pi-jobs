import {
  WAITING_STATES,
  isPendingRelease,
  isWaitingState,
  type ItemState,
  type PendingReleaseRun,
  type PendingReleaseTarget,
} from "../shared/release-state.ts";
import type { RepoState } from "./changes.ts";
import type { HandoffSummary } from "./handoff.ts";
import { ACTIVE_STATUSES, NON_WORK_MODES, RELEASE_MODES, type Job, type Run, type Store } from "./store.ts";
import { RELEASABLE_VERDICTS, explicitVerdict, extractFailureReason, extractFixCommand, parseVerdict, summaryHeadline, summaryVerdict, type Verdict } from "./report.ts";
import type { Resolution } from "./resolution.ts";
import type { LiveStatus } from "./stream.ts";

export { WAITING_STATES, isPendingRelease, isWaitingState, type ItemState, type PendingReleaseRun, type PendingReleaseTarget };

/** Whether a run's check ran twice, because at first only timeouts failed. */
export function checkedAgain(run: { phases?: Run["phases"] }): boolean {
  return (run.phases ?? []).filter((phase) => phase.name === "check").length > 1;
}

/**
 * Why a run that succeeded with changes isn't released automatically, or null when it is: its check
 * must have passed, and its report's "Verdict:" line must say implemented or fixed. A headline alone
 * isn't enough: the agent wrote it, after reading untrusted reports.
 */
export function autoReleaseBlocker(
  job: Pick<Job, "checkCommand" | "verifyCommand">,
  run: Pick<Run, "checkStatus" | "summary"> & { structuredResult?: Run["structuredResult"]; phases?: Run["phases"] },
): string | null {
  if (!job.checkCommand || run.checkStatus !== "passed") return "its check didn't pass";
  if (checkedAgain(run)) return "its check timed out at first and passed on the second try";
  // Without one, nothing checks that the release reached the people it is for.
  if (!job.verifyCommand) return "the job has no verify command";
  const structured = run.structuredResult?.verdict;
  const verdict = structured && structured !== "answered" ? structured : explicitVerdict(run.summary);
  if (verdict === null) return "its report has no Verdict: line";
  if (!RELEASABLE_VERDICTS.includes(verdict)) return `its report's verdict is ${verdict.replace("_", " ")}`;
  return null;
}

/**
 * Why a queued run hasn't started: the Mac just woke, its retry isn't due, another run of its item or
 * (for a command or a release) another run in its directory is going, or every runner slot is taken.
 */
export type WaitReason = "sleep_settle" | "retry_backoff" | "item" | "directory" | "slot";

/** Why a queued run waits, and the run in progress it waits for, when it is one run. */
export interface Wait {
  reason: WaitReason;
  runId: number | null;
}

/** A run as the API shows it: with its report's headline, verdict line and verdict, failure diagnosis, live wait reason, and whether it is merged. */
export type RunView = Run & {
  /** Small list hint; no step is inferred when an agent omits its report. */
  flowInfo?: { last: string | null };
  summaryHeadline: string | null;
  summaryVerdict: string | null;
  verdict: Verdict;
  merged: boolean;
  /** Extracted root-cause line for failed runs (computed live from summary when error is generic). */
  failureSummary: string | null;
  /** Copyable shell command to resolve the failure or decision, if one was found in the output or payload. */
  fixCommand: string | null;
  /** Why a currently queued run has not started yet; null when not queued. */
  waitReason: WaitReason | null;
  /** The run in progress a queued run waits for (`waitReason` "item" or "directory"); null otherwise. */
  waitingForRunId: number | null;
  /** For a failed run: what pi-jobs did about it and what is left to do. Only on a run's or an item's own page. */
  resolution?: Resolution | null;
  /** Live in-memory progress snapshot while the run is actively executing; null/omitted otherwise. */
  live?: LiveStatus | null;
};

/** Whether a persisted error string is only the generic exit-code placeholder, so an extracted cause is more informative. */
const isGenericExitError = (error: string | null) =>
  !error || /^(?:The command exited with (?:code \d+|a signal)|Command failed \(exit \d+\))$/.test(error);

export function failureCause(run: Run): string | null {
  if (run.status !== "failed" && run.status !== "timed_out") return null;
  const reason = run.mode === "command"
    ? run.error?.replace(/^The command exited with (?:code \d+|a signal):\s+(?=\S)/, "") ?? null
    : run.error;
  return isGenericExitError(reason) ? extractFailureReason(run.summary) ?? reason : reason;
}

export function runView(run: Run, merged: boolean, wait: Wait | null = null, live: LiveStatus | null = null): RunView {
  const failureSummary = failureCause(run);
  const fixCommand = extractFixCommand(run.checkStatus === "failed" ? run.error : (run.summary ?? run.error), run.payload);
  const structuredVerdict = run.structuredResult?.verdict && run.structuredResult.verdict !== "answered" ? run.structuredResult.verdict : null;
  const rawHeadline = run.structuredResult?.headline ?? summaryHeadline(run.summary);
  const headline = rawHeadline ?? (run.mode === "command" && run.status === "succeeded" ? "Command succeeded" : null);
  const last = run.structuredResult?.flowReport?.path.at(-1);
  return {
    ...run,
    ...(run.flowSnapshot && { flowInfo: { last: run.flowSnapshot.steps.find((s) => s.id === last)?.label ?? null } }),
    summaryHeadline: headline,
    summaryVerdict: summaryVerdict(run.summary) ?? (structuredVerdict ? `Verdict: ${structuredVerdict.replaceAll("_", " ")}` : null),
    // A command prints output, not a verdict.
    verdict: run.mode === "command" ? "unknown" : (structuredVerdict ?? parseVerdict(run.summary)),
    merged,
    failureSummary,
    fixCommand,
    waitReason: wait?.reason ?? null,
    waitingForRunId: wait?.runId ?? null,
    ...(live ? { live } : {}),
  };
}

/** A run for lists: the report itself left out (its headline, verdict line, failure summary and verdict stay). */
export function listRunView(run: Run, merged: boolean, wait: Wait | null = null, live: LiveStatus | null = null): Omit<RunView, "summary"> {
  const { summary: _summary, flowSnapshot: _flow, ...view } = runView(run, merged, wait, live);
  if (view.structuredResult?.flowReport) {
    const { flowReport: _report, ...other } = view.structuredResult;
    view.structuredResult = other;
  }
  return view;
}

/** The commit a release of the item would release (as the runner finds it), from its runs, oldest first. */
export function itemHeadCommit(runs: Pick<Run, "mode" | "headCommit" | "commits">[]): string | null {
  for (const run of [...runs].reverse()) {
    if (run.mode === "release" && run.headCommit) return run.headCommit;
    if (run.headCommit && (run.commits ?? 0) > 0) return run.headCommit;
  }
  return null;
}

export type ListedRun = Omit<RunView, "summary">;

export interface ItemView<R extends Omit<RunView, "summary">> {
  /** The id of its first run. */
  id: number;
  jobId: number;
  state: ItemState;
  batch?: import("./store.ts").Batch;
  /** What its newest finished work concluded. */
  verdict: Verdict;
  /** Oldest first. */
  runs: R[];
  /** The newest run that isn't a question: what closing, reopening and releasing act on. */
  latestWorkId: number;
  /** The newest run that left commits on a branch, or null. */
  withChangesId: number | null;
  replied: boolean;
  /** Approve & release can start now. */
  canRelease: boolean;
  /** Most recent bespoke Pi session handoff for this item, when handed off. */
  latestHandoff?: HandoffSummary | null;
}

/** An answer or local-only follow-up doesn't make a previous release shippable again. */
export function alreadyReleased(runs: Pick<Run, "mode" | "status" | "commits">[]): boolean {
  const result = runs.findLast((run) => RELEASE_MODES.includes(run.mode) || (run.commits ?? 0) > 0);
  return !!result && RELEASE_MODES.includes(result.mode) && result.status === "succeeded";
}

const isOpen = (run: Pick<Run, "status">) => ACTIVE_STATUSES.includes(run.status);

/**
 * An item from its runs (oldest first) and its job. `succeededItem` is the job's newest item whose own
 * run succeeded (`Store.succeededItems`): a failed run of the job's recurring work (from the schedule
 * or Run now, with its retries) that left no commits stops waiting for the owner once a later one
 * succeeded, since the job works again. A failed follow-up still waits: it was the owner's own request.
 */
export function itemView<R extends Omit<RunView, "summary">>(runs: R[], job: Job | null, succeededItem: number | null = null, batch: import("./store.ts").Batch | null = null): ItemView<R> {
  const latest = runs.at(-1)!;
  // Questions and pre-approval proposals don't produce commits or change what the item's work concluded.
  const work = runs.filter((run) => !NON_WORK_MODES.includes(run.mode));
  const latestWork = work.at(-1) ?? latest;
  // The verdict is what the work concluded; a release's report says how the release went.
  const finished = [...work].reverse().find((run) => !isOpen(run) && !RELEASE_MODES.includes(run.mode)) ?? null;
  const withChanges = [...runs].reverse().find((run) => (run.commits ?? 0) > 0) ?? null;
  const verdict = finished?.verdict ?? "unknown";
  const releasable = Boolean(job?.releaseInstructions);
  const view: ItemView<R> = {
    id: runs[0]!.itemId,
    jobId: runs[0]!.jobId,
    state: stateOf(
      runs,
      latestWork,
      verdict,
      withChanges,
      succeededItem !== null && succeededItem > runs[0]!.itemId && RECURRING.includes(runs[0]!.trigger) && latestWork.followUpOf === null && withChanges === null,
    ),
    verdict,
    runs,
    latestWorkId: latestWork.id,
    withChangesId: withChanges?.id ?? null,
    replied: runs.some((run) => run.repliedAt !== null),
    canRelease:
      releasable && (latestWork.closedAt === null || RELEASE_MODES.includes(latestWork.mode)) &&
      !runs.some(isOpen) &&
      withChanges !== null && itemHeadCommit(runs) !== null &&
      (RELEASE_MODES.includes(latestWork.mode)
        ? latestWork.status !== "succeeded"
        : latestWork.status === "succeeded" && !withChanges.merged && !alreadyReleased(runs)),
  };
  if (!batch) return view;
  view.batch = batch;
  if (batch.id !== view.id && batch.outcome === "split") return view;
  if (batch.id !== view.id || batch.outcome !== "active") {
    view.state = batch.outcome === "released" ? "released" : batch.outcome === "active" ? "decision" : "closed";
    view.canRelease = false;
  } else if (view.state === "closed" || view.state === "merged") {
    // Cancellation, a no-change verdict or a later scheduled success must not hide an open batch.
    view.state = "decision";
  }
  return view;
}

/** Triggers that repeat the job's own work; a webhook's or a watch's run is about its own report. */
const RECURRING: readonly Run["trigger"][] = ["schedule", "manual"];

function stateOf(runs: ListedRun[], latestWork: ListedRun, verdict: Verdict, withChanges: ListedRun | null, superseded: boolean): ItemState {
  // While a pre-approval proposal (or any run) is queued or running, show the item as in progress.
  if (runs.some((run) => run.status === "queued" || run.status === "running")) return "running";
  if (runs.some((run) => run.status === "awaiting_approval")) return "approval";
  if (RELEASE_MODES.includes(latestWork.mode) && latestWork.status === "succeeded") {
    // Out, but not everywhere: its report or verify command named what is still to ship (a package, say).
    return latestWork.stillToShip ? "partial" : "released";
  }
  // A release that failed after it pushed (its verify command, a timeout) still needs the owner.
  if (RELEASE_MODES.includes(latestWork.mode) && latestWork.status !== "canceled") return "failed";
  // A repair branch isn't proof that the original command now works.
  if (runs[0]?.mode === "command" && withChanges && !latestWork.closedAt) {
    if (latestWork.mode === "command") return latestWork.status === "succeeded" ? "closed" : "failed";
    if (withChanges.merged) return latestWork.status === "succeeded" ? "decision" : "failed";
  }
  if (withChanges?.merged) return "merged";
  if (latestWork.closedAt !== null) return "closed";
  if (latestWork.status === "failed" || latestWork.status === "timed_out") return superseded ? "closed" : "failed";
  if (latestWork.status === "canceled") return "closed";
  if (verdict === "needs_decision") return "decision";
  if (verdict === "cant_reproduce" || verdict === "duplicate" || verdict === "not_actionable") return "closed";
  if (withChanges && !alreadyReleased(runs)) return "review";
  return "closed";
}

/**
 * The release Re-check acts on, from an item's runs (oldest first) and the run it was called with:
 * the item's newest work when that is a release that failed (is it out after all?), else its newest
 * succeeded release (is what it left to ship out now?).
 */
export function reverifyTarget(runs: Run[], run: Run): Run | null {
  const work = runs.filter((r) => !NON_WORK_MODES.includes(r.mode)).at(-1);
  if (work && RELEASE_MODES.includes(work.mode) && (work.status === "failed" || work.status === "timed_out")) return work;
  if (RELEASE_MODES.includes(run.mode) && run.status === "succeeded") return run;
  return [...runs].reverse().find((r) => RELEASE_MODES.includes(r.mode) && r.status === "succeeded") ?? null;
}

/** The newest 500 items plus older pending releases, as lists show them: without reports. */
export async function listItems(
  store: Store,
  repos: Pick<RepoState, "mergedRuns">,
  jobId?: number,
  waitOf?: (run: Run) => Wait | null,
  liveStatusOf?: (run: Run) => LiveStatus | null,
  summarizeHandoffs?: (itemIds: number[]) => Promise<Map<number, HandoffSummary>>,
): Promise<ItemView<ListedRun>[]> {
  const ids = [...new Set([
    ...store.itemIds({ jobId, limit: 500 }),
    ...store.db.prepare("SELECT DISTINCT item_id FROM runs WHERE status IN ('queued','running','awaiting_approval') AND (? IS NULL OR job_id=?)")
      .all(jobId ?? null, jobId ?? null).map(row => Number(row.item_id)),
    ...store.pendingReleases(jobId).map((run) => run.itemId),
  ])];
  const runs = store.runsOfItems(ids);
  const [merged, latestHandoffs] = await Promise.all([
    repos.mergedRuns(runs),
    summarizeHandoffs ? summarizeHandoffs(ids) : Promise.resolve(new Map<number, HandoffSummary>()),
  ]);
  const byItem = new Map<number, ListedRun[]>();
  for (const run of runs) {
    byItem.set(run.itemId, [...(byItem.get(run.itemId) ?? []), listRunView(run, merged.has(run.id), waitOf?.(run) ?? null, liveStatusOf?.(run) ?? null)]);
  }
  const succeeded = store.succeededItems();
  return ids.flatMap((id) => {
    const itemRuns = byItem.get(id);
    if (!itemRuns) return [];
    const batch = store.batchFor(id);
    if (batch?.outcome === "active" && batch.id !== id) return [];
    const view = itemView(itemRuns, store.getJob(itemRuns[0]!.jobId), succeeded.get(itemRuns[0]!.jobId) ?? null, batch);
    const handoff = latestHandoffs.get(id) ?? null;
    return [handoff ? { ...view, latestHandoff: handoff } : view];
  });
}

/** Items closed or reopened in one request, or one chat action, at most. */
export const MAX_BULK_ITEMS = 200;

/**
 * The run that closing an item acts on (its newest work, as on the item's page), from its runs, oldest
 * first; or why the item can't be closed in bulk: it is still going, or it ended with a release, whose
 * outcome closing wouldn't settle.
 */
export function closableWork<R extends Pick<Run, "mode" | "status">>(runs: R[]): { work: R } | { reason: string } {
  if (runs.some(isOpen)) return { reason: "It has a run in progress or waiting for approval" };
  const work = runs.filter((run) => !NON_WORK_MODES.includes(run.mode)).at(-1) ?? runs.at(-1)!;
  if (RELEASE_MODES.includes(work.mode)) return { reason: "It ended with a release: open the item" };
  return { work };
}
