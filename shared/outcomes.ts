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
  /** This link is a scheduled command, not an unrelated item from the same job. */
  scheduled?: boolean;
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
export interface OutcomeSchedule {
  jobId: number;
  jobName: string;
  /** Newest scheduled occurrences first. Retries belong to one occurrence. */
  checks: { itemId: number; runId: number; at: string; status: string }[];
}

export interface Outcome extends OutcomeDraft {
  id: number;
  status: OutcomeStatus;
  items: OutcomeItem[];
  history: OutcomeEvent[];
  schedules?: OutcomeSchedule[];
  /** Personal UI only. Commentary is not evidence of verification. */
  discussion?: { at: string; text: string };
  /** Changes when the outcome or its linked work changes. */
  revision: string;
}
/** Never let an older scheduled failure override the current observation. */
export function outcomeSignal(row: Outcome) {
  const schedules = row.schedules ?? [];
  const failed = (status: string | null) => status === "failed" || status === "timed_out";
  if (row.items?.some(link => !link.scheduled && failed(link.status))) return { label: "Linked run failed", failed: true };
  if (!schedules.length) return null;
  const latest = schedules.map(s => s.checks[0]!.status);
  if (latest.some(failed)) return { label: "Latest scheduled check failed", failed: true };
  if (latest.includes("running")) return { label: "Scheduled check running", failed: false };
  if (latest.includes("queued")) return { label: "Scheduled check queued", failed: false };
  if (!latest.every(s => s === "succeeded")) return { label: "Check interrupted", failed: false };
  if (schedules.length > 1) return { label: "Latest scheduled checks passed", failed: false };
  const checks = schedules[0]!.checks;
  const streak = checks.findIndex(check => check.status !== "succeeded");
  return { label: streak === 1 || checks.length === 1 ? "Latest scheduled check passed"
    : `Last ${streak < 0 ? checks.length : streak} scheduled checks passed`, failed: false };
}

export type OutcomeChange = { revision: string } & (
  | { action: "edit"; draft: OutcomeDraft }
  | { action: "verify" | "stop" | "reopen"; note: string }
);
