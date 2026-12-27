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
