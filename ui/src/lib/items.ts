import {
  WAITING_STATES,
  isPendingRelease,
  isWaitingState,
} from "../../../shared/release-state";
import {
  isReleaseMode,
  type HandoffRecord,
  type HandoffSummary,
  type ItemData,
  type ItemState,
  type Job,
  type RelatedChat,
  type Run,
  type Verdict,
  type VerifiedReleaseLink,
} from "./api";
import { summarizePayload } from "./format";

export { WAITING_STATES, isPendingRelease, isWaitingState };
export type { ItemState } from "./api";

/**
 * One piece of work: a run started by a trigger, with its retries, follow-ups and releases. A support
 * report's triage, the run that implements it, and its release are one item. The server groups runs
 * into items and says what each needs next; this adds the runs it points at.
 */
export interface Item {
  id: number;
  reviewRevision?: string;
  root: Run;
  /** Oldest first. */
  runs: Run[];
  /** The newest run. */
  latest: Run;
  /** The newest run that isn't a question: what closing, reopening and releasing act on. */
  latestWork: Run;
  batch?: ItemData["batch"];
  state: ItemState;
  verdict: Verdict;
  /** The newest run that left commits on a branch. */
  withChanges: Run | null;
  replied: boolean;
  /** Approve & release can start now. */
  canRelease: boolean;
  /** Most recent bespoke Pi session handoff for this item, when handed off. */
  latestHandoff?: HandoffSummary | null;
  /** Bespoke Pi session handoffs for this item (on single-item responses). */
  handoffs?: HandoffRecord[];
  /** Chats connected to this item (on single-item responses). */
  chats?: RelatedChat[];
  /** Partial releases verified as fully shipped after one of this item's runs succeeded. */
  verifiedReleases?: VerifiedReleaseLink[];
}

export const ITEM_STATE_LABELS: Record<ItemState, string> = {
  approval: "Needs approval",
  running: "Running",
  decision: "Needs your decision",
  review: "Ready to review",
  failed: "Failed",
  released: "Released",
  partial: "Partly released",
  merged: "Merged",
  closed: "Closed",
};

export function toItem(data: ItemData): Item {
  const byId = (id: number | null) => (id === null ? null : (data.runs.find((run) => run.id === id) ?? null));
  return {
    id: data.id,
    reviewRevision: data.reviewRevision ?? data.thread?.revision,
    root: data.runs[0]!,
    runs: data.runs,
    latest: data.runs.at(-1)!,
    latestWork: byId(data.latestWorkId) ?? data.runs.at(-1)!,
    batch: data.batch,
    state: data.state,
    verdict: data.verdict,
    withChanges: byId(data.withChangesId),
    replied: data.replied,
    canRelease: data.canRelease,
    latestHandoff: data.latestHandoff,
    handoffs: data.handoffs,
    chats: data.chats,
    verifiedReleases: data.verifiedReleases,
  };
}

/** What an item is about: its report's description, else the job's name. */
export function itemTitle(item: Item, jobName: string | undefined): string {
  return summarizePayload(item.root.payload).headline ?? jobName ?? `Run #${item.root.id}`;
}

/** A watch or webhook item's own fields, such as its reference (HS-E123817D) and kind. */
export function itemFields(run: Run): { reference: string | null; kind: string | null; receivedAt: string | null } {
  try {
    const value: unknown = run.payload ? JSON.parse(run.payload) : null;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const text = (key: string) => (typeof record[key] === "string" && record[key] ? (record[key] as string) : null);
      return { reference: text("reference"), kind: text("kind"), receivedAt: text("received_at") ?? text("receivedAt") };
    }
  } catch {
    // Not JSON: no fields.
  }
  return { reference: null, kind: null, receivedAt: null };
}

/** A proposal may have a higher ID than the work that started after it. */
export function activeRun(item: Pick<Item, "runs">) {
  return item.runs.find(run => run.status === "running") ?? item.runs.find(run => run.status === "queued");
}

/** The run an item's link opens: an active run first, then one waiting for approval, else the newest finished one. */
export function itemRun(item: Item): Run {
  return (
    activeRun(item) ??
    item.runs.find((run) => run.status === "awaiting_approval") ??
    item.latest
  );
}

export function approvalGuard(item: Item, job?: Job) {
  return {
    expectedRevision: item.reviewRevision, expectedRunAgent: itemRun(item).agent,
    expectedUpdatedAt: job?.updatedAt, expectedEffectiveAgent: job?.effectiveAgent,
  };
}

/** The newest read-only pre-approval proposal run for this item, if any. */
export function latestProposal(item: Item): Run | null {
  return [...item.runs].reverse().find((run) => run.mode === "propose") ?? null;
}

/** Use the same rules for the actual targets and the owner's scope preview. */
export function closeBlocker(item: Item) {
  if (item.latestHandoff && !item.latestHandoff.returnedAt) return "Return from Pi first";
  if (item.batch && (item.batch.id === item.id || item.batch.outcome !== "split")) return "Review the batch";
  if (isReleaseMode(item.latestWork.mode)) return "Check the release";
  if (item.state === "approval") return "Start or dismiss instead";
  if (item.state === "running") return "Work in progress";
  return null;
}

export const canClose = (item: Item) => !closeBlocker(item);

export function closeLabel(item: Item) {
  return item.withChanges && !item.withChanges.merged ? "Close without merging" : "Close";
}

/** A failure that no longer waits: the owner closed it, or a later run of the job's recurring work succeeded. */
export function isPastFailure(item: Item): boolean {
  return item.state === "closed" && (item.latestWork.status === "failed" || item.latestWork.status === "timed_out");
}
