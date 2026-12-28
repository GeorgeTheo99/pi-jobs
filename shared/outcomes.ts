/** Outcome tracking never changes run state or grants permission to act. */
export interface OutcomeDraft {
  goal: string;
  success: string;
  itemIds: number[];
}

export type OutcomeStatus = "open" | "verified" | "stopped";
export interface OutcomeEvent {
  status: OutcomeStatus;
  note: string;
  at: string;
  goal?: string;
  success?: string;
  runIds?: number[];
}
export interface OutcomeItem {
  itemId: number;
  jobId: number | null;
  jobName: string | null;
  headline: string | null;
  /** Latest attempt, following a combined item until it is split. Null if removed. */
  runId: number | null;
  batchId: number | null;
  status: string | null;
  /** Context for the latest attempt. An answer or proposal is not completed work. */
  mode?: string;
  needsApproval?: boolean;
  heldByPi?: boolean;
  partial?: boolean;
}

/** A more specific label than the raw execution status, when there is one. */
export function linkedProgress(link: OutcomeItem): string | null {
  if (link.heldByPi) return "Held by Pi";
  if (link.partial) return "Partly released";
  if (link.mode === "propose") {
    if (link.status === "running" || link.status === "queued") return "Preparing proposal";
    const result = link.status === "succeeded" ? "Proposal ready" : `Proposal ${link.status?.replaceAll("_", " ")}`;
    return link.needsApproval ? `${result} · Needs approval` : result;
  }
  if (link.needsApproval || link.status === "awaiting_approval") return "Needs approval";
  if (link.mode === "ask" && link.status === "succeeded") return "Question answered";
  return null;
}
export interface Outcome extends OutcomeDraft {
  id: number;
  status: OutcomeStatus;
  items: OutcomeItem[];
  history: OutcomeEvent[];
  /** Changes when the outcome or its linked work changes. */
  revision: string;
}
export type OutcomeChange = { revision: string } & (
  | { action: "edit"; draft: OutcomeDraft }
  | { action: "verify" | "stop" | "reopen"; note: string }
);
