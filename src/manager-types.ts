/** Wire types shared with the browser. No Pi protocol records or tool arguments leave the server. */
export interface ManagerMessage {
  id: number;
  assignmentId?: number;
  role: "user" | "assistant" | "review" | "notice" | "notification" | "report" | "decision";
  text: string;
  at: number;
  /** Server-sourced reference for an agent report or owner notification. */
  relatedRun?: number;
  /** Optional draft replies to a held plan. Never answers a live tool dialog. */
  suggestions?: { planId: number; choices: string[] };
}

/** A finished message asking for a reply, never a live confirmation or an execution decision. */
export interface ReplyNeeded {
  messageId: number;
  /** The latest wording can change; the original reply target never does. */
  reminderId?: number;
  /** Context for grouping and rechecking only, never an action target. */
  runIds?: number[];
  assignmentId?: number;
  title: string;
  detail: string;
  at: number;
}

export interface QuestionThread {
  id: number;
  text: string;
  at: number;
  assignmentId?: number;
  dismissed: boolean;
  /** The requested work already started. This is evidence, not an inferred answer. */
  handledByRun?: number;
  response?: { id: number; status: ManagerAssignment["status"] };
}

export interface DiscussionTurn {
  id: number;
  question: string;
  answer: string | null;
  status: "running" | "completed" | "failed" | "interrupted" | "stopped";
  at: number;
}

export interface DecisionDiscussion {
  revision: string;
  agent: string;
  turns: DiscussionTurn[];
}

export interface ManagerQuestion {
  id: string;
  /** Unique to this display of a live prompt, even when Pi reuses an RPC ID. */
  binding?: string;
  method: "select" | "confirm" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  allowCustom?: boolean;
  placeholder?: string;
  prefill?: string;
}

export interface ManagerLive {
  id: string;
  review: boolean;
  text: string;
  activity: string;
  /** Public checklist title only, never tool arguments or command output. */
  step?: string;
  waitingSince?: number;
  /** Transcript IDs accepted for this turn but not yet consumed by Pi. */
  queued?: number[];
  question: ManagerQuestion | null;
}

export interface WorkDecision {
  jobId: number; jobName: string; repo: string; agent: string;
  instructions: string; success?: string; push: boolean; runId?: number; head?: string | null;
  revision: string;
}

export interface ManagerAssignment {
  decision?: WorkDecision;
  success?: string;
  /** Actual dispatch receipts from native Pi tools, never guessed from a reply. */
  runs?: { id: number; itemId: number; status: string }[];
  /** Current item evidence is independent from the status of the original chat turn. */
  itemId?: number;
  latestRun?: { id: number; mode: string; status: string; check: string | null; pending: boolean };
  runId?: number;
  id: number;
  title: string;
  status: "queued" | "running" | "waiting" | "interrupted" | "failed" | "completed" | "stopped";
  createdAt: number;
  updatedAt: number;
  live?: ManagerLive;
}

/** Follow-up is independent of the originating conversation or worker process. */
export interface BackgroundTask {
  key: string;
  title: string;
  runId?: number;
  jobId?: number;
  messageId?: number;
  next: string;
  /** null while a dispatched run is still in flight. */
  nextAt: number | null;
  attempts: number;
  blocked?: boolean;
}

export interface ManagerState {
  assignments?: ManagerAssignment[];
  background?: BackgroundTask[];
  name?: string;
  /** Present only on a named agent's owner channel. */
  channel?: { key: string; name: string; hasTerminal?: boolean };
  agent: string | null;
  defaultAgent: string;
  heartbeat: boolean;
  autonomous?: boolean;
  fullAuto?: boolean;
  fixReleaseJobs?: string[];
  followUp?: { key: string; name: string; enabled: boolean; pending: number; read: number; answered: boolean }[];
  lastCheck: number | null;
  lastReview: number | null;
  reviewError: string | null;
  live: ManagerLive | null;
}

export interface ManagerHistory {
  messages: ManagerMessage[];
  hasEarlier: boolean;
}

export interface ManagerFrame extends ManagerState {
  /** The latest page on connect, then only newly committed messages. */
  messages: ManagerMessage[];
  hasEarlier?: boolean;
}

export type ManagerAnswer = { value: string } | { confirmed: boolean } | { cancelled: true };
