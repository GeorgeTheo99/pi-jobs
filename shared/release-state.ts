/**
 * An item is one piece of work: a run started by a trigger, with its retries, follow-ups and releases
 * (a support report's triage, the run that implements it, and its release). Its state says what it
 * needs next.
 */
export type ItemState =
  | "approval"
  | "running"
  | "decision"
  | "review"
  | "failed"
  | "released"
  | "partial"
  | "merged"
  | "closed";

/** States that wait on the owner: they head the Inbox and count in its badge. */
export const WAITING_STATES: readonly ItemState[] = ["approval", "decision", "review", "failed"];

/** Whether an item state waits on the owner. */
export function isWaitingState(state: ItemState): boolean {
  return WAITING_STATES.includes(state);
}

export interface PendingReleaseRun {
  mode: string;
  status: string;
  closedAt: string | null;
  phases?: readonly { name: string; status: string }[] | null;
}

export type PendingReleaseTarget =
  | { state: ItemState; latestWork: PendingReleaseRun }
  | { state: ItemState; latestWorkId: number; runs: readonly (PendingReleaseRun & { id: number })[] };

/**
 * Failed verification can still settle, unlike a release that never made it out.
 * Accepts either a hydrated UI item (`latestWork`) or a server item view (`latestWorkId` + `runs`).
 */
export function isPendingRelease(item: PendingReleaseTarget): boolean {
  if (item.state === "partial") return true;
  if (item.state !== "failed") return false;
  const run =
    "latestWork" in item
      ? item.latestWork
      : (item.runs.find((candidate) => candidate.id === item.latestWorkId) ?? item.runs.at(-1));
  return Boolean(
    run &&
      run.mode === "release" &&
      run.status === "failed" &&
      !run.closedAt &&
      run.phases?.some((phase) => phase.name === "verify" && phase.status === "failed"),
  );
}
