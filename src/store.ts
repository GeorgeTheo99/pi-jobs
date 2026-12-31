import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { checkLaunchers, jobProfile, recordTeam, registry } from "./team.ts";
import type { ProfileRef, SessionProfile } from "../shared/team.ts";
import { HttpError } from "./http.ts";
import { initAgentEvents } from "./agent-events.ts";
import { initReports } from "./workspace-reports.ts";
import { initWorkspaces } from "./workspace.ts";
import { AGENT_ID_PATTERN, AGENT_PRESETS, BUILTIN_AGENT_IDS, agentCommand, type AgentId } from "./agents.ts";
import { parseStructuredResult, type FailureKind, type RunPhase, type StructuredRunResult } from "./result.ts";
import { parseJobFlow, type JobFlow } from "../shared/job-flow.ts";

export type Trigger = "manual" | "schedule" | "webhook" | "watch" | "feedback";
/**
 * A change run may commit to a branch; an ask run only answers, and its checkout is discarded. A
 * propose run reviews an item read-only before approval and writes a proposal of what Start will do;
 * its checkout is discarded. A release run has the agent release the item's result by the job's
 * release instructions. A command run runs a command job's shell command in its directory: no agent,
 * worktree or branch.
 */
export type RunMode = "change" | "ask" | "propose" | "release" | "command";
/** Read-only auxiliary runs that never produce work commits or change an item's verdict. */
export const NON_WORK_MODES: readonly RunMode[] = ["ask", "propose"];
/** Runs that release an item. */
export const RELEASE_MODES: readonly RunMode[] = ["release"];
export type RunStatus = "awaiting_approval" | "queued" | "running" | "succeeded" | "failed" | "canceled" | "timed_out";
/** Runs that haven't finished: one waiting for approval counts, so it holds back the schedule too. */
export const ACTIVE_STATUSES: readonly RunStatus[] = ["awaiting_approval", "queued", "running"];
/** Runs that haven't started, which the per-job queue limit counts. */
export const WAITING_STATUSES: readonly RunStatus[] = ["awaiting_approval", "queued"];

/** An agent job runs a coding agent in a worktree; a command job runs a shell command in a directory. */
export type JobKind = "agent" | "command";

export interface JobInput {
  name: string;
  /** Owner-facing context. Never part of the executable prompt. */
  description?: string | null;
  /** Optional folder name for organizing jobs in the UI; null means unfiled. */
  folder?: string | null;
  kind: JobKind;
  /** The git repository an agent job works on, or the directory a command job runs in. */
  repoPath: string;
  baseRef: string;
  /** An agent job's instructions; "" for a command job. */
  prompt: string;
  /** Optional advisory step graph for an agent job; null for none or command jobs. */
  flow?: JobFlow | null;
  /** A command job's shell command (run with /bin/sh -c); null for an agent job. */
  command: string | null;
  /** Null means "use the default agent from settings". */
  agent: AgentId | null;
  /** Cron expression, or null for manual/webhook-only jobs. */
  schedule: string | null;
  timeoutMinutes: number;
  /** Optional shell command run in a fresh worktree before the agent (or preflight check) starts, e.g. dependency setup. */
  setupCommand?: string | null;
  checkCommand: string | null;
  /** Optional separate timeout (in awake minutes) for `checkCommand`, independent of the agent's `timeoutMinutes`. */
  checkTimeoutMinutes?: number | null;
  /** Push a succeeded run's branch to the repo's `origin` remote. */
  pushBranch: boolean;
  /** Run once after scheduled fires were missed while the server was down or asleep. */
  catchUp: boolean;
  /** Times a failed or timed-out run is retried. */
  retries: number;
  /**
   * Shell command run in the repository on each schedule fire instead of an agent: every JSON
   * line it prints with an `id` not seen before starts one run with that line as its payload.
   */
  watchCommand: string | null;
  /** Runs started by the schedule, webhook, watch or feedback wait for approval; manual runs never do. */
  approveRuns: boolean;
  /** When approveRuns is on, run the agent read-only first to write a proposal of what Start will do. */
  proposeBeforeApproval: boolean;
  /**
   * Instructions for the agent to release an item's result (merge, push, deploy, publish).
   * The agent may push in that run only; the owner starts it, or autoRelease does.
   */
  releaseInstructions: string | null;
  /**
   * Shell command run in a clean base checkout after a release exits 0 (a health check, say); it must
   * exit 0 too, or the release fails.
   */
  verifyCommand: string | null;
  /** Release an item as soon as a run of it succeeds with changes, without waiting for the owner. */
  autoRelease: boolean;
  /** Periodically retry verification (never the release itself) while shipping is incomplete. */
  autoReverify?: boolean;
  enabled: boolean;
}

export interface Job extends JobInput {
  profile?: ProfileRef;
  id: number;
  folder: string | null;
  /** Null means the webhook trigger is off. */
  webhookToken: string | null;
  /** When the schedule last fired (or a missed fire was handled). */
  lastFiredAt: string | null;
  /** When the watch command last finished, and what went wrong if it did. */
  watchCheckedAt: string | null;
  watchError: string | null;
  /** Consecutive failed watch checks (0 when healthy). */
  watchFailures?: number;
  createdAt: string;
  updatedAt: string;
}

export interface WatchRunRecord {
  id: number;
  jobId: number;
  status: "succeeded" | "failed";
  seenCount: number;
  startedCount: number;
  attempts: number;
  durationMs: number;
  error: string | null;
  stderr: string | null;
  checkedAt: string;
}

/** A delegated decision survives queueing and retries. Never infer rights from display names. */
export interface AgentDecision {
  profile: string;
  product: string | null;
  epoch: number;
  action: "approve" | "release";
  /** Separate, exact-diff local deployment grant. Never enables general auto-release. */
  fixDigest?: string;
  autoRelease: boolean;
  discussion: string;
  base: string | null;
  workId: number;
  jobUpdatedAt: string;
  runtime: string;
  head: string | null;
}

export interface Run {
  decision?: AgentDecision;
  profileSnapshot?: ProfileRef & { runtime: string; jobUpdatedAt: string };
  id: number;
  jobId: number;
  trigger: Trigger;
  status: RunStatus;
  agent: AgentId;
  /** True when the owner explicitly chose an agent/model for this run, overriding the job's agent. */
  agentOverride?: boolean;
  payload: string | null;
  /** 1 for the first try; retries count up from there. */
  attempt: number;
  /** The run this one retries. */
  retryOf: number | null;
  /** A queued retry waits until this time. */
  notBefore: string | null;
  /** The finished run this one follows up on: it starts from that run's result with new instructions. */
  followUpOf: number | null;
  /** A follow-up's instructions, which take the place of the job's. */
  instructions: string | null;
  mode: RunMode;
  /** The first run of this one's item: a triggered run, with its retries and follow-ups. */
  itemId: number;
  /** The agent session the run used, which its item's later runs resume; null for agents without sessions. */
  sessionId: string | null;
  /** What the agent printed (its final report), saved when the run finishes; "" when it printed nothing. */
  summary: string | null;
  /** Who started or approved it (an API token's name, or "autoRelease"); null when not recorded. */
  requestedBy: string | null;
  /** When the owner marked the item replied to, or closed it; null otherwise. */
  repliedAt: string | null;
  closedAt: string | null;
  branch: string | null;
  worktree: string | null;
  baseCommit: string | null;
  headCommit: string | null;
  commits: number | null;
  exitCode: number | null;
  checkStatus: "passed" | "failed" | null;
  /** Remote the branch was pushed to, or null. */
  pushedTo: string | null;
  /** What a release left for later, by its report's or verify command's "Still to ship:" lines; null when nothing. */
  stillToShip: string | null;
  /** Basis for the last successful release assessment, including partial releases. Unknown for legacy runs. */
  releaseEvidence?: "verified" | "manual" | "base" | null;
  /** When a partial release was later re-verified (or marked) as fully shipped; null otherwise. */
  verifiedAt: string | null;
  recheckedAt: string | null;
  recheckError: string | null;
  /** Another run whose completion triggered the re-verification that cleared `stillToShip`; null otherwise. */
  verifiedByRunId: number | null;
  /** Chat whose applied action started this run; null for runs not started from Chat. */
  sourceChatId: number | null;
  /** When a scheduled run was originally due to fire (before a sleep/downtime delay); null for non-scheduled runs. */
  scheduledFor: string | null;
  /** True when a scheduled run caught up after the Mac was asleep or the server was down. */
  caughtUp: boolean;
  /** Why a run started late or waited before starting (e.g. "server_down", "sleep", "sleep_settle", "directory", "item", "slot"). */
  delayedReason: string | null;
  /** How many milliseconds the run spent running while the Mac was awake (null for legacy runs). */
  awakeMs: number | null;
  /** Why autoRelease did not run automatically after this run succeeded with changes; null otherwise. */
  autoReleaseNote: string | null;
  /** Recorded execution phases with exact byte offsets into the run log. */
  phases?: RunPhase[];
  /** Classified failure category (`auth`, `config`, `check`, `push`, `release`, `timeout`, `transient`, `unknown`), or null. */
  failureKind?: FailureKind | null;
  /** Structured sideband JSON written by the agent to `$PI_JOBS_RESULT_FILE`, when present. */
  structuredResult?: StructuredRunResult | null;
  /** Per-run snapshot of the job's advisory step graph captured when preparing the agent; null when none. */
  flowSnapshot?: JobFlow | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type RunPatch = Partial<
  Omit<Run, "id" | "jobId" | "trigger" | "payload" | "attempt" | "retryOf" | "notBefore" | "followUpOf" | "itemId" | "createdAt">
>;

export const DEFAULT_RETRIES = 2;
export const MAX_RETRIES = 5;

export type ChatMode = "manage" | "directory";

/** A conversation with an agent: managing pi-jobs (optionally about one job, item or Inbox), or a normal session in one or more directories. */
export interface Chat {
  id: number;
  title: string;
  /** The job or item (any of its runs) the chat started from, for context; null for a general chat. */
  jobId: number | null;
  runId: number | null;
  /** Selected items (one run id per item) a multi-item chat is focused on; empty otherwise. */
  runIds: number[];
  /** About the Inbox: the agent sees everything waiting for the owner. */
  inbox: boolean;
  /** "manage" includes pi-jobs state & action cards; "directory" runs a normal standalone agent session. */
  mode: ChatMode;
  /** Primary working directory (`allowedDirs[0] ?? null`) when folder access is granted; null when read-only. */
  cwd: string | null;
  /** Directories granted for direct read/write/command access; empty for read-only management chats. */
  allowedDirs: string[];
  agent: AgentId;
  /** The agent session every turn continues; null for agents without sessions. */
  sessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ChatTurnStatus = "running" | "succeeded" | "failed" | "canceled";
export type ChatActionStatus = "proposed" | "applied" | "failed" | "dismissed" | "invalid";

/** A change the chat's agent proposed; it happens only when the owner applies it. */
export interface ChatAction {
  /** The action's type and arguments, as the agent proposed them. */
  type: string;
  args: Record<string, unknown>;
  /** What it does, in a sentence. */
  title: string;
  /** Optional plain-English summary written by the agent for the owner. */
  summary?: string;
  /** Exact before/after values for the fields it changes, shown on its card. */
  changes: { field: string; before: unknown; after: unknown }[];
  /** Shown in full and applied one at a time, never with Apply all. */
  risky: boolean;
  /** What the target looked like when proposed; applying refuses if it has changed since. */
  basis: string | null;
  status: ChatActionStatus;
  /** What applying it did, without secrets. */
  result: string | null;
  /** Run created or started by applying this action, when applicable. */
  resultRunId?: number;
  /** Job created or changed by applying this action, when applicable. */
  resultJobId?: number;
  /** Chat started by applying this action, when applicable. */
  resultChatId?: number;
  error: string | null;
}

/** A chat connected to a job or item (started from it, or applied actions touching it). */
export interface RelatedChat {
  id: number;
  title: string;
  updatedAt: string;
  /** Applied actions from this chat that touched the target job or item. */
  actions: string[];
  /** Runs in this view that the chat concerns, started or acted on. */
  linkedRunIds?: number[];
  /** Parent chat whose applied action started this session. */
  viaChatId?: number;
}

export type HandoffKind = "item" | "job";

/** An interactive Pi session link. Global management sessions have no job. */
export interface Handoff {
  profile?: SessionProfile & { runtime: string };
  id: number;
  jobId: number | null;
  itemId: number | null;
  runId: number | null;
  kind: HandoffKind;
  agent: AgentId;
  cwd: string;
  branch: string | null;
  worktree: string | null;
  handoffFile: string;
  returnedAt: string | null;
  resumeBlocked?: boolean;
  sessionId: string | null;
  tmuxSession: string;
  tmuxWindowId: string;
  tmuxTarget: string;
  tmuxWindowName: string;
  note: string | null;
  requestedBy: string | null;
  createdAt: string;
}

export type HandoffInput = Omit<Handoff, "id" | "createdAt" | "returnedAt">;

/** One message from the owner and the agent's reply, with the actions it proposed. */
export interface ChatTurn {
  id: number;
  chatId: number;
  message: string;
  reply: string | null;
  actions: ChatAction[];
  status: ChatTurnStatus;
  error: string | null;
  exitCode: number | null;
  /** The chat session id this turn executed under, so cwd changes that rotate the session don't falsely resume. */
  sessionId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type ChatTurnPatch = Partial<Pick<ChatTurn, "reply" | "actions" | "status" | "error" | "exitCode" | "sessionId" | "startedAt" | "finishedAt">>;

export interface Settings {
  defaultAgent: AgentId;
  /** The built-in agents (pi, claude, codex) first, then any added in Settings, by id. */
  agents: Record<AgentId, { command: string }>;
  /** Runs at the same time, 1 to MAX_CONCURRENT. */
  maxConcurrent: number;
  /** Shell command run on events that need the owner (PI_JOBS_EVENT, _TITLE, _MESSAGE, _URL in its environment); null for none. */
  notifyCommand: string | null;
  /** Where the owner opens the UI (behind a proxy, say), for links in notifications; null to use the local address. */
  publicUrl: string | null;
  /** tmux session name where bespoke Pi handoff windows are opened (default "0"). */
  handoffTmuxSession: string;
  /** Optional web terminal URL (e.g. "/terminal/" or "https://host/terminal/") opened when clicking a Pi session handoff link. */
  handoffTerminalUrl: string | null;
}

export const DEFAULT_HANDOFF_TMUX_SESSION = "0";

export const MAX_CONCURRENT = 10;

/** The older macOS desktop notify command (osascript only; clicking it opens Script Editor, not pi-jobs). */
export const LEGACY_DESKTOP_NOTIFY_COMMAND = `/usr/bin/osascript -e 'on run {t, m}' -e 'display notification m with title "pi-jobs" subtitle t' -e 'end run' -- "$PI_JOBS_TITLE" "$PI_JOBS_MESSAGE"`;

/**
 * A Notification Center banner on macOS. Prefers terminal-notifier when installed so clicking the
 * banner opens PI_JOBS_URL in the browser (the osascript fallback opens Script Editor instead);
 * message goes on stdin so leading brackets don't need escaping, and arguments are never script text.
 */
export const DESKTOP_NOTIFY_COMMAND = `if command -v terminal-notifier >/dev/null 2>&1; then printf '%s' "\${PI_JOBS_MESSAGE:-\$PI_JOBS_TITLE}" | terminal-notifier -title "pi-jobs" -subtitle "$PI_JOBS_TITLE" \${PI_JOBS_URL:+-open "$PI_JOBS_URL"} -group "pi-jobs-\${PI_JOBS_RUN_ID:-\${PI_JOBS_JOB_ID:-test}}"; else ${LEGACY_DESKTOP_NOTIFY_COMMAND}; fi`;

export const DEFAULT_SETTINGS: Settings = {
  defaultAgent: "pi",
  agents: Object.fromEntries(BUILTIN_AGENT_IDS.map((id) => [id, { command: AGENT_PRESETS[id].command }])),
  maxConcurrent: 2,
  // A failure nobody hears about repeats for days: on a Mac, say so on the desktop until the owner picks something else.
  notifyCommand: process.platform === "darwin" ? DESKTOP_NOTIFY_COMMAND : null,
  publicUrl: null,
  handoffTmuxSession: DEFAULT_HANDOFF_TMUX_SESSION,
  handoffTerminalUrl: null,
};

/** How a job's scheduled runs went just before one of them: the failures in a row, oldest first by time. */
export interface Streak {
  /** Scheduled runs in a row that failed (after their retries) before this one. */
  failed: number;
  /** When the first and the newest of them finished; null when none failed. */
  since: string | null;
  last: string | null;
}

const SCHEMA = `
-- AUTOINCREMENT: run ids name log files and branches, so they must never be reused.
CREATE TABLE IF NOT EXISTS team_revisions (
  version INTEGER PRIMARY KEY,
  config TEXT NOT NULL
);
-- Per-profile revocation barrier. Removing and restoring a grant must not revive old authority.
CREATE TABLE IF NOT EXISTS agent_epochs (
  profile TEXT PRIMARY KEY,
  version INTEGER NOT NULL
);
-- Keep Manager's old transcript physically separate, including on downgrade.
CREATE TABLE IF NOT EXISTS agent_messages (
  profile TEXT NOT NULL,
  id INTEGER NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL,
  scope TEXT,
  PRIMARY KEY (profile, id)
);
CREATE TABLE IF NOT EXISTS peer_messages (
  id INTEGER PRIMARY KEY,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  recipient_scope TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS peer_inbox ON peer_messages(recipient, recipient_scope, id DESC);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  base_ref TEXT NOT NULL,
  prompt TEXT NOT NULL,
  agent TEXT,
  schedule TEXT,
  webhook_token TEXT,
  timeout_minutes INTEGER NOT NULL,
  check_command TEXT,
  enabled INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- Preserve the intended outcome and the evidence for each decision even if a job is deleted.
CREATE TABLE IF NOT EXISTS factory_outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goal TEXT NOT NULL,
  success TEXT NOT NULL,
  item_ids TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','verified','stopped')),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS factory_outcome_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  outcome_id INTEGER NOT NULL REFERENCES factory_outcomes(id),
  status TEXT NOT NULL,
  note TEXT NOT NULL,
  at TEXT NOT NULL,
  snapshot TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS outcome_events ON factory_outcome_events(outcome_id, id);
CREATE TABLE IF NOT EXISTS factory_plans (
  from_job INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  to_job INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  PRIMARY KEY (from_job, to_job), CHECK (from_job <> to_job)
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  agent TEXT NOT NULL,
  payload TEXT,
  branch TEXT,
  worktree TEXT,
  base_commit TEXT,
  head_commit TEXT,
  commits INTEGER,
  exit_code INTEGER,
  check_status TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS runs_by_job ON runs(job_id, id DESC);
CREATE INDEX IF NOT EXISTS runs_by_status ON runs(status);
CREATE TABLE IF NOT EXISTS batch_members (
  batch_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  work_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  original_head TEXT,
  outcome TEXT NOT NULL DEFAULT 'active',
  resolved_by INTEGER REFERENCES runs(id) ON DELETE CASCADE,
  PRIMARY KEY(batch_id, member_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS active_batch ON batch_members(member_id) WHERE outcome = 'active';
CREATE INDEX IF NOT EXISTS member_history ON batch_members(member_id, batch_id DESC);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Items a job's watch command printed, so each starts one run.
CREATE TABLE IF NOT EXISTS watch_items (
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  run_id INTEGER,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (job_id, item_id)
);
-- The one Job Manager conversation. Pi owns the resumable session; only visible messages go here.
CREATE TABLE IF NOT EXISTS manager_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  session TEXT NOT NULL,
  parent INTEGER REFERENCES manager_assignments(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  launcher TEXT NOT NULL,
  source TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(owner, request_id)
);
CREATE TABLE IF NOT EXISTS manager_assignment_runs (
  assignment_id INTEGER NOT NULL REFERENCES manager_assignments(id),
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  PRIMARY KEY (assignment_id,run_id)
);
CREATE INDEX IF NOT EXISTS assignment_state ON manager_assignments(status, id);
-- Explanations never enter the executable assignment or decision transcripts.
CREATE TABLE IF NOT EXISTS manager_discussions (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL,
  owner INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(owner, request_id)
);
CREATE INDEX IF NOT EXISTS discussion_history ON manager_discussions(scope, id);
CREATE TABLE IF NOT EXISTS manager_messages (
  id INTEGER PRIMARY KEY,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL
);
-- Owner reminders, not permission to act. A reply is a normal Main Chat assignment.
CREATE TABLE IF NOT EXISTS manager_questions (
  message_id INTEGER PRIMARY KEY REFERENCES manager_messages(id) ON DELETE CASCADE,
  answered_by INTEGER UNIQUE REFERENCES manager_assignments(id),
  dismissed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  agent TEXT NOT NULL,
  session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- AUTOINCREMENT: turn ids name log files.
CREATE TABLE IF NOT EXISTS chat_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  reply TEXT,
  actions TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  error TEXT,
  exit_code INTEGER,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS chat_turns_by_chat ON chat_turns(chat_id, id);
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS watch_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  seen_count INTEGER NOT NULL DEFAULT 0,
  started_count INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 1,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  stderr TEXT,
  checked_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS watch_runs_by_job ON watch_runs(job_id, id DESC);
CREATE TABLE IF NOT EXISTS handoffs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER REFERENCES jobs(id) ON DELETE CASCADE,
  item_id INTEGER,
  run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  agent TEXT NOT NULL,
  cwd TEXT NOT NULL,
  branch TEXT,
  worktree TEXT,
  handoff_file TEXT NOT NULL,
  tmux_session TEXT NOT NULL,
  tmux_window_id TEXT NOT NULL,
  tmux_target TEXT NOT NULL,
  tmux_window_name TEXT NOT NULL,
  note TEXT,
  requested_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS handoffs_by_item ON handoffs(item_id, id DESC);
CREATE INDEX IF NOT EXISTS handoffs_by_job ON handoffs(job_id, id DESC);
CREATE TABLE IF NOT EXISTS handoff_reports (
  id INTEGER PRIMARY KEY,
  handoff_id INTEGER NOT NULL REFERENCES handoffs(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_by_handoff ON handoff_reports(handoff_id);
`;

/** Columns added after the first release; ALTER TABLE adds them to existing databases. */
const ADDED_COLUMNS: [table: string, column: string, definition: string][] = [
  ["jobs", "description", "TEXT"],
  ["jobs", "push_branch", "INTEGER NOT NULL DEFAULT 0"],
  ["runs", "pushed_to", "TEXT"],
  ["jobs", "catch_up", "INTEGER NOT NULL DEFAULT 1"],
  ["jobs", "retries", `INTEGER NOT NULL DEFAULT ${DEFAULT_RETRIES}`],
  ["jobs", "last_fired_at", "TEXT"],
  ["runs", "attempt", "INTEGER NOT NULL DEFAULT 1"],
  ["runs", "retry_of", "INTEGER"],
  ["runs", "not_before", "TEXT"],
  ["jobs", "watch_command", "TEXT"],
  ["jobs", "approve_runs", "INTEGER NOT NULL DEFAULT 0"],
  ["jobs", "watch_checked_at", "TEXT"],
  ["jobs", "watch_error", "TEXT"],
  ["runs", "follow_up_of", "INTEGER"],
  ["runs", "instructions", "TEXT"],
  ["runs", "summary", "TEXT"],
  ["runs", "replied_at", "TEXT"],
  ["runs", "closed_at", "TEXT"],
  ["runs", "mode", "TEXT NOT NULL DEFAULT 'change'"],
  ["runs", "item_id", "INTEGER"],
  ["runs", "session_id", "TEXT"],
  ["handoffs", "session_id", "TEXT"],
  ["handoffs", "returned_at", "TEXT"],
  ["handoffs", "resume_blocked", "INTEGER NOT NULL DEFAULT 0"],
  ["jobs", "ship_command", "TEXT"],
  ["jobs", "release_instructions", "TEXT"],
  ["jobs", "auto_release", "INTEGER NOT NULL DEFAULT 0"],
  ["jobs", "auto_reverify", "INTEGER NOT NULL DEFAULT 0"],
  ["jobs", "verify_command", "TEXT"],
  ["runs", "requested_by", "TEXT"],
  ["jobs", "kind", "TEXT NOT NULL DEFAULT 'agent'"],
  ["jobs", "command", "TEXT"],
  ["jobs", "promote_instructions", "TEXT"],
  ["jobs", "promote_verify_command", "TEXT"],
  ["runs", "stage", "TEXT"],
  ["runs", "still_to_ship", "TEXT"],
  ["runs", "release_evidence", "TEXT"],
  ["chats", "inbox", "INTEGER NOT NULL DEFAULT 0"],
  ["runs", "scheduled_for", "TEXT"],
  ["runs", "caught_up", "INTEGER NOT NULL DEFAULT 0"],
  ["runs", "delayed_reason", "TEXT"],
  ["runs", "awake_ms", "INTEGER"],
  ["runs", "auto_release_note", "TEXT"],
  ["jobs", "propose_before_approval", "INTEGER NOT NULL DEFAULT 0"],
  ["chats", "cwd", "TEXT"],
  ["runs", "verified_at", "TEXT"],
  ["runs", "rechecked_at", "TEXT"],
  ["runs", "recheck_error", "TEXT"],
  ["runs", "verified_by_run_id", "INTEGER"],
  ["runs", "source_chat_id", "INTEGER"],
  ["chats", "allowed_dirs", "TEXT NOT NULL DEFAULT '[]'"],
  ["chats", "mode", "TEXT"],
  ["chat_turns", "session_id", "TEXT"],
  ["jobs", "setup_command", "TEXT"],
  ["jobs", "check_timeout_minutes", "INTEGER"],
  ["jobs", "watch_failures", "INTEGER NOT NULL DEFAULT 0"],
  ["runs", "phases", "TEXT NOT NULL DEFAULT '[]'"],
  ["runs", "failure_kind", "TEXT"],
  ["runs", "result_json", "TEXT"],
  ["runs", "agent_override", "INTEGER NOT NULL DEFAULT 0"],
  ["jobs", "folder", "TEXT"],
  ["chats", "run_ids", "TEXT NOT NULL DEFAULT '[]'"],
  ["jobs", "flow", "TEXT"],
  ["runs", "flow_snapshot", "TEXT"],
  ["runs", "profile_snapshot", "TEXT"],
  ["runs", "agent_decision", "TEXT"],
  ["handoffs", "profile_snapshot", "TEXT"],
  ["manager_questions", "reminder_id", "INTEGER REFERENCES manager_messages(id) ON DELETE SET NULL"],
  ["manager_questions", "superseded_by", "INTEGER REFERENCES manager_messages(id) ON DELETE SET NULL"],
  ["manager_messages", "suggestions", "TEXT"],
  ["manager_messages", "assignment_id", "INTEGER"],
  ["manager_assignments", "decision", "TEXT"],
  ["manager_assignments", "run_id", "INTEGER"],
  ["manager_assignments", "success", "TEXT"],
  ["manager_assignments", "declined_run", "INTEGER"],
  ["manager_assignments", "connect_retries", "INTEGER NOT NULL DEFAULT 0"],
  ["agent_messages", "owner_read", "INTEGER NOT NULL DEFAULT 0"],
  ["agent_messages", "source_run", "INTEGER"],
  ["agent_messages", "related_run", "INTEGER"],
  ["team_revisions", "homes", "TEXT NOT NULL DEFAULT '{}'"],
];

type Row = Record<string, SQLInputValue>;

const RUN_COLUMNS: Record<keyof RunPatch, string> = {
  status: "status",
  mode: "mode",
  agent: "agent",
  agentOverride: "agent_override",
  instructions: "instructions",
  requestedBy: "requested_by",
  summary: "summary",
  sessionId: "session_id",
  repliedAt: "replied_at",
  closedAt: "closed_at",
  branch: "branch",
  worktree: "worktree",
  baseCommit: "base_commit",
  headCommit: "head_commit",
  commits: "commits",
  exitCode: "exit_code",
  checkStatus: "check_status",
  pushedTo: "pushed_to",
  stillToShip: "still_to_ship",
  releaseEvidence: "release_evidence",
  verifiedAt: "verified_at",
  recheckedAt: "rechecked_at",
  recheckError: "recheck_error",
  verifiedByRunId: "verified_by_run_id",
  sourceChatId: "source_chat_id",
  scheduledFor: "scheduled_for",
  caughtUp: "caught_up",
  delayedReason: "delayed_reason",
  awakeMs: "awake_ms",
  autoReleaseNote: "auto_release_note",
  phases: "phases",
  failureKind: "failure_kind",
  structuredResult: "result_json",
  flowSnapshot: "flow_snapshot",
  profileSnapshot: "profile_snapshot",
  decision: "agent_decision",
  error: "error",
  startedAt: "started_at",
  finishedAt: "finished_at",
};

const now = () => new Date().toISOString();

/** The error of a run a server stop cut off. */
export const INTERRUPTED = "The server stopped while this run was in progress";

const hashToken = (secret: string) => createHash("sha256").update(secret).digest("hex");

/**
 * An owner-chosen token (a password, say) may be anything an HTTP header can carry intact: 1 to 200
 * printable ASCII characters, with spaces allowed inside but not at the ends, where headers drop them.
 */
export const TOKEN_PATTERN = /^[\x21-\x7e](?:[\x20-\x7e]{0,198}[\x21-\x7e])?$/;
export const TOKEN_RULE = "Use 1 to 200 letters, digits, symbols or spaces, not starting or ending with a space";

export interface ApiToken {
  id: number;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

function serializeFlow(flow: JobFlow | null | undefined): string | null {
  const normalized = parseJobFlow(flow);
  return normalized ? JSON.stringify(normalized) : null;
}

function readStoredFlow(raw: SQLInputValue | undefined): JobFlow | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return parseJobFlow(JSON.parse(raw));
  } catch {
    return null;
  }
}

function toJob(row: Row): Job {
  const kind = row.kind === "command" ? "command" : "agent";
  return {
    id: Number(row.id),
    name: String(row.name),
    description: (row.description as string | null) ?? null,
    folder: typeof row.folder === "string" && row.folder ? row.folder : null,
    kind,
    repoPath: String(row.repo_path),
    baseRef: String(row.base_ref),
    prompt: String(row.prompt),
    flow: kind === "command" ? null : readStoredFlow(row.flow),
    command: (row.command as string | null) ?? null,
    agent: typeof row.agent === "string" && row.agent ? row.agent : null,
    schedule: (row.schedule as string | null) ?? null,
    webhookToken: (row.webhook_token as string | null) ?? null,
    timeoutMinutes: Number(row.timeout_minutes),
    setupCommand: (row.setup_command as string | null) ?? null,
    checkCommand: (row.check_command as string | null) ?? null,
    checkTimeoutMinutes: row.check_timeout_minutes == null ? null : Number(row.check_timeout_minutes),
    pushBranch: row.push_branch === 1,
    catchUp: row.catch_up === 1,
    retries: Number(row.retries),
    watchCommand: (row.watch_command as string | null) ?? null,
    releaseInstructions: (row.release_instructions as string | null) ?? null,
    autoRelease: row.auto_release === 1,
    autoReverify: row.auto_reverify === 1,
    verifyCommand: (row.verify_command as string | null) ?? null,
    approveRuns: row.approve_runs === 1,
    proposeBeforeApproval: row.propose_before_approval === 1,
    enabled: row.enabled === 1,
    lastFiredAt: (row.last_fired_at as string | null) ?? null,
    watchCheckedAt: (row.watch_checked_at as string | null) ?? null,
    watchError: (row.watch_error as string | null) ?? null,
    watchFailures: Number(row.watch_failures ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function toChat(row: Row): Chat {
  const cwd = (row.cwd as string | null) ?? null;
  let allowedDirs: string[] = [];
  if (typeof row.allowed_dirs === "string" && row.allowed_dirs) {
    try {
      const parsed = JSON.parse(row.allowed_dirs);
      if (Array.isArray(parsed)) allowedDirs = parsed.filter((d): d is string => typeof d === "string" && d.length > 0);
    } catch {
      allowedDirs = [];
    }
  }
  if (allowedDirs.length === 0 && cwd !== null) allowedDirs = [cwd];
  let runIds: number[] = [];
  if (typeof row.run_ids === "string" && row.run_ids) {
    try {
      const parsed = JSON.parse(row.run_ids);
      if (Array.isArray(parsed)) runIds = parsed.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0);
    } catch {
      runIds = [];
    }
  }
  const mode: ChatMode = row.mode === "directory" || row.mode === "manage" ? row.mode : cwd !== null ? "directory" : "manage";
  return {
    id: Number(row.id),
    title: String(row.title),
    jobId: row.job_id == null ? null : Number(row.job_id),
    runId: row.run_id == null ? null : Number(row.run_id),
    runIds,
    inbox: Boolean(row.inbox),
    mode,
    cwd: allowedDirs[0] ?? cwd,
    allowedDirs,
    agent: row.agent as AgentId,
    sessionId: (row.session_id as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function toTurn(row: Row): ChatTurn {
  return {
    id: Number(row.id),
    chatId: Number(row.chat_id),
    message: String(row.message),
    reply: (row.reply as string | null) ?? null,
    actions: JSON.parse(String(row.actions ?? "[]")) as ChatAction[],
    status: row.status as ChatTurnStatus,
    error: (row.error as string | null) ?? null,
    exitCode: row.exit_code == null ? null : Number(row.exit_code),
    sessionId: (row.session_id as string | null) ?? null,
    createdAt: String(row.created_at),
    startedAt: (row.started_at as string | null) ?? null,
    finishedAt: (row.finished_at as string | null) ?? null,
  };
}

function toHandoff(row: Row): Handoff {
  const num = (v: SQLInputValue | undefined) => (v == null ? null : Number(v));
  return {
    id: Number(row.id),
    jobId: num(row.job_id),
    itemId: num(row.item_id),
    runId: num(row.run_id),
    kind: row.kind === "job" ? "job" : "item",
    ...(row.profile_snapshot ? { profile: JSON.parse(String(row.profile_snapshot)) } : {}),
    agent: String(row.agent),
    cwd: String(row.cwd),
    branch: (row.branch as string | null) ?? null,
    worktree: (row.worktree as string | null) ?? null,
    handoffFile: String(row.handoff_file),
    returnedAt: (row.returned_at as string | null) ?? null,
    ...(row.resume_blocked ? { resumeBlocked: true } : {}),
    sessionId: (row.session_id as string | null) ?? null,
    tmuxSession: String(row.tmux_session),
    tmuxWindowId: String(row.tmux_window_id),
    tmuxTarget: String(row.tmux_target),
    tmuxWindowName: String(row.tmux_window_name),
    note: (row.note as string | null) ?? null,
    requestedBy: (row.requested_by as string | null) ?? null,
    createdAt: String(row.created_at),
  };
}

function toRun(row: Row): Run {
  const num = (v: SQLInputValue | undefined) => (v == null ? null : Number(v));
  const flowSnapshot = readStoredFlow(row.flow_snapshot);
  return {
    id: Number(row.id),
    jobId: Number(row.job_id),
    trigger: row.trigger as Trigger,
    status: row.status as RunStatus,
    agent: row.agent as AgentId,
    agentOverride: row.agent_override === 1,
    ...(row.profile_snapshot ? { profileSnapshot: JSON.parse(String(row.profile_snapshot)) } : {}),
    ...(row.agent_decision ? { decision: JSON.parse(String(row.agent_decision)) } : {}),
    payload: row.payload as string | null,
    attempt: Number(row.attempt),
    retryOf: num(row.retry_of),
    notBefore: (row.not_before as string | null) ?? null,
    followUpOf: num(row.follow_up_of),
    instructions: (row.instructions as string | null) ?? null,
    summary: (row.summary as string | null) ?? null,
    mode:
      row.mode === "ask" || row.mode === "propose" || row.mode === "release" || row.mode === "command"
        ? row.mode
        : row.mode === "ship"
          ? "release"
          : "change",
    itemId: Number(row.item_id ?? row.id),
    sessionId: (row.session_id as string | null) ?? null,
    requestedBy: (row.requested_by as string | null) ?? null,
    repliedAt: (row.replied_at as string | null) ?? null,
    closedAt: (row.closed_at as string | null) ?? null,
    branch: row.branch as string | null,
    worktree: row.worktree as string | null,
    baseCommit: row.base_commit as string | null,
    headCommit: row.head_commit as string | null,
    commits: num(row.commits),
    exitCode: num(row.exit_code),
    checkStatus: row.check_status as Run["checkStatus"],
    pushedTo: (row.pushed_to as string | null) ?? null,
    stillToShip: (row.still_to_ship as string | null) ?? null,
    // Preserve existing decisions bound to the serialized history of pre-upgrade runs.
    ...(row.release_evidence && { releaseEvidence: row.release_evidence as Run["releaseEvidence"] }),
    verifiedAt: (row.verified_at as string | null) ?? null,
    recheckedAt: (row.rechecked_at as string | null) ?? null,
    recheckError: (row.recheck_error as string | null) ?? null,
    verifiedByRunId: num(row.verified_by_run_id),
    sourceChatId: num(row.source_chat_id),
    scheduledFor: (row.scheduled_for as string | null) ?? null,
    caughtUp: row.caught_up === 1,
    delayedReason: (row.delayed_reason as string | null) ?? null,
    awakeMs: num(row.awake_ms),
    autoReleaseNote: (row.auto_release_note as string | null) ?? null,
    phases: (() => {
      if (typeof row.phases !== "string" || !row.phases) return [];
      try {
        const parsed = JSON.parse(row.phases);
        return Array.isArray(parsed) ? (parsed as RunPhase[]) : [];
      } catch {
        return [];
      }
    })(),
    failureKind: (row.failure_kind as FailureKind | null) ?? null,
    structuredResult: typeof row.result_json === "string" ? parseStructuredResult(row.result_json, flowSnapshot) : null,
    flowSnapshot,
    error: row.error as string | null,
    createdAt: String(row.created_at),
    startedAt: row.started_at as string | null,
    finishedAt: row.finished_at as string | null,
  };
}

export class BatchRefusedError extends Error {}
export class ItemHandedOffError extends Error {}

export interface Batch {
  id: number;
  outcome: "active" | "accepted" | "released" | "split";
  resolvedBy: number | null;
  members: { itemId: number; workId: number; originalHead: string | null }[];
}

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const previousUmask = process.umask(0o077);
      try {
        this.db = new DatabaseSync(file);
        this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      } finally {
        process.umask(previousUmask);
      }
    } else {
      this.db = new DatabaseSync(file);
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    }
    this.db.exec(SCHEMA);
    this.transaction(() => {
      initWorkspaces(this.db);
      initReports(this.db);
      let addedTurnSessionId = false;
      for (const [table, column, definition] of ADDED_COLUMNS) {
        const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
        if (!columns.some((c) => c.name === column)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
          if (table === "chat_turns" && column === "session_id") addedTurnSessionId = true;
          // Pre-upgrade reads were browser-local. Preserve history without an unread backlog.
          if (table === "agent_messages" && column === "owner_read") this.db.exec("UPDATE agent_messages SET owner_read = 1");
        }
      }
      // Replace only the column: rebuilding handoffs would cascade-delete its reports.
      if (this.db.prepare(`SELECT 1 FROM pragma_table_info('handoffs') WHERE name = 'job_id' AND "notnull"`).get()) {
        this.db.exec(`
          ALTER TABLE handoffs ADD COLUMN linked_job INTEGER REFERENCES jobs(id) ON DELETE CASCADE;
          UPDATE handoffs SET linked_job = job_id;
          DROP INDEX handoffs_by_job;
          ALTER TABLE handoffs DROP COLUMN job_id;
          ALTER TABLE handoffs RENAME COLUMN linked_job TO job_id;
          CREATE INDEX handoffs_by_job ON handoffs(job_id, id DESC);
        `);
      }
      this.backfillItems();
      if (addedTurnSessionId) this.backfillChatTurnSessions();
      this.db.exec(`
        UPDATE jobs
        SET release_instructions = 'Run: ' || trim(ship_command), ship_command = NULL
        WHERE ship_command IS NOT NULL AND trim(ship_command) != ''
          AND (release_instructions IS NULL OR trim(release_instructions) = '');
        UPDATE runs SET mode = 'release' WHERE mode = 'ship';
      `);
    });
    initAgentEvents(this.db);
    // After the columns exist: databases from before items get item_id from ALTER TABLE above.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS agent_unread ON agent_messages(profile, role) WHERE owner_read = 0;
      CREATE INDEX IF NOT EXISTS runs_by_item ON runs(item_id, id);
      CREATE INDEX IF NOT EXISTS watch_roots ON runs(id) WHERE trigger='watch' AND id=item_id;
      CREATE INDEX IF NOT EXISTS finding_occurrences ON workspace_finding_history(job_id, key, run_id) WHERE event='found';
      CREATE INDEX IF NOT EXISTS finding_links ON workspace_finding_actions(id) WHERE action IN ('prepare','link');
      CREATE INDEX IF NOT EXISTS finding_targets ON workspace_finding_actions(finding_id, target_id) WHERE action IN ('prepare','link');
    `);
    // A shared transcript covers every original item. Losing or returning one link
    // invalidates resume for the conversation, not ownership of other open items.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS handoffs_by_session ON handoffs(session_id);
      CREATE TRIGGER IF NOT EXISTS handoff_link_deleted AFTER DELETE ON handoffs
        WHEN OLD.session_id IS NOT NULL BEGIN
        UPDATE handoffs SET resume_blocked=1 WHERE session_id=OLD.session_id;
      END;
      CREATE TRIGGER IF NOT EXISTS handoff_link_returned AFTER UPDATE OF returned_at ON handoffs
        WHEN NEW.returned_at IS NOT NULL AND NEW.session_id IS NOT NULL BEGIN
        UPDATE handoffs SET resume_blocked=1 WHERE session_id=NEW.session_id;
      END;
      UPDATE handoffs AS old SET returned_at=(
        SELECT newer.created_at FROM handoffs newer WHERE newer.item_id=old.item_id AND newer.id>old.id ORDER BY newer.id LIMIT 1
      ) WHERE old.returned_at IS NULL AND old.item_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM handoffs newer WHERE newer.item_id=old.item_id AND newer.id>old.id
      );
      UPDATE handoffs SET resume_blocked=1 WHERE resume_blocked=0 AND session_id IN
        (SELECT session_id FROM handoffs WHERE returned_at IS NOT NULL);
    `);
    this.db.exec("CREATE INDEX IF NOT EXISTS release_candidates ON runs(id) WHERE mode = 'release' AND closed_at IS NULL AND (status = 'failed' OR still_to_ship IS NOT NULL)");
  }

  /** Records each pre-migration turn's chat session id so later cwd/mode changes don't falsely resume a new session. */
  private backfillChatTurnSessions(): void {
    this.db.exec(`
      UPDATE chat_turns
      SET session_id = (SELECT session_id FROM chats WHERE chats.id = chat_turns.chat_id)
      WHERE session_id IS NULL
        AND exit_code IS NOT NULL
        AND EXISTS (SELECT 1 FROM chats WHERE chats.id = chat_turns.chat_id AND session_id IS NOT NULL)
    `);
  }

  /** Gives runs from before items were stored the item of the run they retry or follow up on. */
  private backfillItems(): void {
    const rows = this.db
      .prepare("SELECT id, follow_up_of, retry_of, item_id FROM runs ORDER BY id")
      .all() as { id: number; follow_up_of: number | null; retry_of: number | null; item_id: number | null }[];
    const items = new Map<number, number>();
    const update = this.db.prepare("UPDATE runs SET item_id = ? WHERE id = ?");
    for (const row of rows) {
      const parent = row.follow_up_of ?? row.retry_of;
      const item = row.item_id ?? (parent !== null ? (items.get(parent) ?? parent) : row.id);
      items.set(row.id, item);
      if (row.item_id === null) update.run(item, row.id);
    }
  }

  createChat(input: {
    title: string;
    jobId: number | null;
    runId: number | null;
    runIds?: number[];
    inbox?: boolean;
    mode?: ChatMode;
    cwd?: string | null;
    allowedDirs?: string[];
    agent: AgentId;
    sessionId: string | null;
  }): Chat {
    const ts = now();
    const runIds = input.runIds ?? [];
    const allowedDirs = input.allowedDirs ?? (input.cwd ? [input.cwd] : []);
    const cwd = allowedDirs[0] ?? null;
    const mode: ChatMode =
      input.mode ?? (cwd !== null && input.jobId === null && input.runId === null && runIds.length === 0 && !input.inbox ? "directory" : "manage");
    const result = this.db
      .prepare(
        "INSERT INTO chats (title, job_id, run_id, run_ids, inbox, mode, cwd, allowed_dirs, agent, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        input.title,
        input.jobId,
        input.runId,
        JSON.stringify(runIds),
        input.inbox ? 1 : 0,
        mode,
        cwd,
        JSON.stringify(allowedDirs),
        input.agent,
        input.sessionId,
        ts,
        ts,
      );
    return this.getChat(Number(result.lastInsertRowid))!;
  }

  updateChat(id: number, patch: { allowedDirs?: string[]; sessionId?: string | null; mode?: ChatMode; agent?: AgentId }): Chat | null {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    if (patch.allowedDirs !== undefined) {
      sets.push("allowed_dirs = ?", "cwd = ?");
      values.push(JSON.stringify(patch.allowedDirs), patch.allowedDirs[0] ?? null);
    }
    if (patch.sessionId !== undefined) {
      sets.push("session_id = ?");
      values.push(patch.sessionId);
    }
    if (patch.mode !== undefined) {
      sets.push("mode = ?");
      values.push(patch.mode);
    }
    if (patch.agent !== undefined) {
      sets.push("agent = ?");
      values.push(patch.agent);
    }
    if (sets.length > 0) {
      sets.push("updated_at = ?");
      values.push(now());
      this.db.prepare(`UPDATE chats SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    }
    return this.getChat(id);
  }

  getChat(id: number): Chat | null {
    const row = this.db.prepare("SELECT * FROM chats WHERE id = ?").get(id);
    return row ? toChat(row as Row) : null;
  }

  /** Newest activity first. */
  listChats(limit = 50): Chat[] {
    return this.db
      .prepare("SELECT * FROM chats ORDER BY updated_at DESC, id DESC LIMIT ?")
      .all(limit)
      .map((r) => toChat(r as Row));
  }

  touchChat(id: number): void {
    this.db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").run(now(), id);
  }

  deleteChat(id: number): void {
    this.db.prepare("DELETE FROM chats WHERE id = ?").run(id);
  }

  createTurn(chatId: number, message: string): ChatTurn {
    const ts = now();
    const result = this.db
      .prepare("INSERT INTO chat_turns (chat_id, message, status, created_at, started_at) VALUES (?, ?, 'running', ?, ?)")
      .run(chatId, message, ts, ts);
    this.touchChat(chatId);
    return this.getTurn(Number(result.lastInsertRowid))!;
  }

  getTurn(id: number): ChatTurn | null {
    const row = this.db.prepare("SELECT * FROM chat_turns WHERE id = ?").get(id);
    return row ? toTurn(row as Row) : null;
  }

  /** Oldest first. */
  chatTurns(chatId: number): ChatTurn[] {
    return this.db
      .prepare("SELECT * FROM chat_turns WHERE chat_id = ? ORDER BY id")
      .all(chatId)
      .map((r) => toTurn(r as Row));
  }

  updateTurn(id: number, patch: ChatTurnPatch): ChatTurn {
    const columns: Record<keyof ChatTurnPatch, string> = {
      reply: "reply",
      actions: "actions",
      status: "status",
      error: "error",
      exitCode: "exit_code",
      sessionId: "session_id",
      startedAt: "started_at",
      finishedAt: "finished_at",
    };
    const entries = Object.entries(patch) as [keyof ChatTurnPatch, unknown][];
    if (entries.length > 0) {
      const sets = entries.map(([key]) => `${columns[key]} = ?`).join(", ");
      const values = entries.map(([key, value]) => (key === "actions" ? JSON.stringify(value) : (value as SQLInputValue)));
      this.db.prepare(`UPDATE chat_turns SET ${sets} WHERE id = ?`).run(...values, id);
    }
    return this.getTurn(id)!;
  }

  /** Turns cut off by a server stop can't be resumed; returns them, now failed. */
  failInterruptedTurns(): ChatTurn[] {
    return this.db
      .prepare("UPDATE chat_turns SET status = 'failed', error = ?, finished_at = ? WHERE status = 'running' RETURNING *")
      .all("The server stopped while the agent was replying", now())
      .map((r) => toTurn(r as Row));
  }

  close(): void {
    this.db.close();
  }

  listJobs(): Job[] {
    const team = registry(this.db);
    return this.db.prepare("SELECT * FROM jobs ORDER BY name COLLATE NOCASE, id").all().map(r => {
      const job = toJob(r as Row);
      const profile = jobProfile(team, job.id);
      return profile ? { ...job, profile } : job;
    });
  }

  /** Distinct non-empty folder names across jobs, sorted case-insensitively. */
  listFolders(): string[] {
    return this.db
      .prepare("SELECT DISTINCT folder FROM jobs WHERE folder IS NOT NULL AND folder != '' ORDER BY folder COLLATE NOCASE")
      .all()
      .map((r) => String((r as { folder: string }).folder));
  }

  /** Moves multiple jobs to folders (or null to unfile) in one transaction; returns the jobs whose folder changed. */
  organizeJobs(moves: { jobId: number; folder: string | null }[]): Job[] {
    const ts = now();
    const changedIds: number[] = [];
    this.transaction(() => {
      const update = this.db.prepare("UPDATE jobs SET folder = ?, updated_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM workspaces WHERE job_id = jobs.id AND archived = 1)");
      for (const { jobId, folder } of moves) {
        const job = this.getJob(jobId);
        if (!job || job.folder === folder) continue;
        if (update.run(folder, ts, jobId).changes) changedIds.push(jobId);
      }
    });
    return changedIds.map((id) => this.getJob(id)!);
  }

  folderJobIds(from: string): number[] {
    return this.db.prepare(`SELECT id FROM jobs WHERE folder=? AND NOT EXISTS (
      SELECT 1 FROM workspaces WHERE job_id=jobs.id AND archived=1
    ) ORDER BY name COLLATE NOCASE, id`).all(from).map((row) => Number(row.id));
  }

  renameFolder(from: string, to: string | null): Job[] {
    return this.organizeJobs(this.folderJobIds(from).map((jobId) => ({ jobId, folder: to })));
  }

  getJob(id: number): Job | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
    if (!row) return null;
    const job = toJob(row as Row);
    const profile = jobProfile(registry(this.db), id);
    return profile ? { ...job, profile } : job;
  }

  // Identify the inbox by ID, not its editable name. A deleted job's ID won't be reused.
  feedbackJobId(): number | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'feedbackJobId'").get();
    return row ? Number(row.value) : null;
  }

  feedbackJob(input: JobInput): Job {
    return this.transaction(() => {
      const id = this.feedbackJobId();
      const existing = id && this.getJob(id);
      if (existing) return existing;
      const job = this.createJob(input, null);
      this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('feedbackJobId', ?)").run(String(job.id));
      return job;
    });
  }

  createJob(input: JobInput, webhookToken: string | null): Job {
    const ts = now();
    const flow = input.kind === "command" ? null : serializeFlow(input.flow);
    const result = this.db
      .prepare(
        `INSERT INTO jobs (name, description, folder, kind, command, repo_path, base_ref, prompt, flow, agent, schedule, webhook_token,
           timeout_minutes, setup_command, check_command, check_timeout_minutes, push_branch, catch_up, retries, watch_command, approve_runs, propose_before_approval,
           release_instructions, verify_command, auto_release, auto_reverify, enabled,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.name,
        input.description ?? null,
        input.folder ?? null,
        input.kind,
        input.command,
        input.repoPath,
        input.baseRef,
        input.prompt,
        flow,
        input.agent,
        input.schedule,
        webhookToken,
        input.timeoutMinutes,
        input.setupCommand ?? null,
        input.checkCommand,
        input.checkTimeoutMinutes ?? null,
        input.pushBranch ? 1 : 0,
        input.catchUp ? 1 : 0,
        input.retries,
        input.watchCommand,
        input.approveRuns ? 1 : 0,
        input.proposeBeforeApproval ? 1 : 0,
        input.releaseInstructions,
        input.verifyCommand,
        input.autoRelease ? 1 : 0,
        input.autoReverify ? 1 : 0,
        input.enabled ? 1 : 0,
        ts,
        ts,
      );
    return this.getJob(Number(result.lastInsertRowid))!;
  }

  updateJob(id: number, input: JobInput, webhookToken: string | null): Job | null {
    if (jobProfile(registry(this.db), id) && (input.kind !== "agent" || this.getJob(id)?.repoPath !== input.repoPath)) {
      throw new HttpError(409, "Unassign the agent profile before changing this job's type or directory");
    }
    const flow = input.kind === "command" ? null : serializeFlow(input.flow);
    this.db
      .prepare(
        `UPDATE jobs SET name = ?, description = ?, folder = ?, kind = ?, command = ?, repo_path = ?, base_ref = ?, prompt = ?, flow = ?, agent = ?, schedule = ?,
           webhook_token = ?, timeout_minutes = ?, setup_command = ?, check_command = ?, check_timeout_minutes = ?, push_branch = ?, catch_up = ?, retries = ?,
           watch_command = ?, approve_runs = ?, propose_before_approval = ?, ship_command = NULL, release_instructions = ?, verify_command = ?,
           promote_instructions = NULL, promote_verify_command = NULL, auto_release = ?, auto_reverify = ?, enabled = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.name,
        input.description ?? null,
        input.folder ?? null,
        input.kind,
        input.command,
        input.repoPath,
        input.baseRef,
        input.prompt,
        flow,
        input.agent,
        input.schedule,
        webhookToken,
        input.timeoutMinutes,
        input.setupCommand ?? null,
        input.checkCommand,
        input.checkTimeoutMinutes ?? null,
        input.pushBranch ? 1 : 0,
        input.catchUp ? 1 : 0,
        input.retries,
        input.watchCommand,
        input.approveRuns ? 1 : 0,
        input.proposeBeforeApproval ? 1 : 0,
        input.releaseInstructions,
        input.verifyCommand,
        input.autoRelease ? 1 : 0,
        input.autoReverify ? 1 : 0,
        input.enabled ? 1 : 0,
        now(),
        id,
      );
    return this.getJob(id);
  }

  markFired(id: number): void {
    this.db.prepare("UPDATE jobs SET last_fired_at = ? WHERE id = ?").run(now(), id);
  }

  /** Runs `fn` in one SQLite transaction: all of its writes happen, or none. */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  setWatchResult(
    id: number,
    error: string | null,
    details?: { seenCount?: number; startedCount?: number; attempts?: number; durationMs?: number; stderr?: string | null },
  ): void {
    const ts = now();
    if (error === null) {
      this.db.prepare("UPDATE jobs SET watch_checked_at = ?, watch_error = NULL, watch_failures = 0 WHERE id = ?").run(ts, id);
    } else {
      this.db.prepare("UPDATE jobs SET watch_checked_at = ?, watch_error = ?, watch_failures = watch_failures + 1 WHERE id = ?").run(ts, error, id);
    }
    if (details) {
      this.db
        .prepare(
          `INSERT INTO watch_runs (job_id, status, seen_count, started_count, attempts, duration_ms, error, stderr, checked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          error === null ? "succeeded" : "failed",
          details.seenCount ?? 0,
          details.startedCount ?? 0,
          details.attempts ?? 1,
          details.durationMs ?? 0,
          error,
          details.stderr ? details.stderr.slice(0, 16_384) : null,
          ts,
        );
      // Keep the newest 25 watch history records per job.
      this.db
        .prepare("DELETE FROM watch_runs WHERE job_id = ? AND id NOT IN (SELECT id FROM watch_runs WHERE job_id = ? ORDER BY id DESC LIMIT 25)")
        .run(id, id);
    }
  }

  listWatchRuns(jobId: number, limit = 20): WatchRunRecord[] {
    const cap = Math.min(Math.max(limit, 1), 100);
    return this.db
      .prepare("SELECT * FROM watch_runs WHERE job_id = ? ORDER BY id DESC LIMIT ?")
      .all(jobId, cap)
      .map((row) => {
        const r = row as Row;
        return {
          id: Number(r.id),
          jobId: Number(r.job_id),
          status: r.status === "failed" ? "failed" : "succeeded",
          seenCount: Number(r.seen_count ?? 0),
          startedCount: Number(r.started_count ?? 0),
          attempts: Number(r.attempts ?? 1),
          durationMs: Number(r.duration_ms ?? 0),
          error: (r.error as string | null) ?? null,
          stderr: (r.stderr as string | null) ?? null,
          checkedAt: String(r.checked_at),
        };
      });
  }

  /** Which of `itemIds` the job's watch has already seen. */
  seenItems(jobId: number, itemIds: string[]): Set<string> {
    const seen = new Set<string>();
    const query = this.db.prepare("SELECT 1 FROM watch_items WHERE job_id = ? AND item_id = ?");
    for (const itemId of itemIds) if (query.get(jobId, itemId)) seen.add(itemId);
    return seen;
  }

  recordItem(jobId: number, itemId: string, runId: number): void {
    this.db
      .prepare("INSERT OR IGNORE INTO watch_items (job_id, item_id, run_id, seen_at) VALUES (?, ?, ?, ?)")
      .run(jobId, itemId, runId, now());
  }

  /** Original items are held, not rewritten. The combined item owns its own branch and session. */
  linkBatch(id: number, members: Run[]): void {
    const link = this.db.prepare("INSERT INTO batch_members(batch_id, member_id, work_id, original_head) VALUES (?, ?, ?, ?)");
    for (const run of members) link.run(id, run.itemId, run.id, run.headCommit);
  }

  batchFor(itemId: number): Batch | null {
    const rows = this.db.prepare(
      `SELECT batch_id AS id, outcome, resolved_by AS resolvedBy, member_id AS itemId, work_id AS workId, original_head AS originalHead
       FROM batch_members WHERE batch_id = COALESCE(
         (SELECT batch_id FROM batch_members WHERE member_id = ? ORDER BY batch_id DESC LIMIT 1), ?
       ) ORDER BY member_id`,
    ).all(itemId, itemId) as (Omit<Batch, "members"> & Batch["members"][number])[];
    if (!rows.length) return null;
    const { id, outcome, resolvedBy } = rows[0]!;
    return { id, outcome, resolvedBy, members: rows.map(({ itemId, workId, originalHead }) => ({ itemId, workId, originalHead })) };
  }

  /** Check again at write time, including after asynchronous release previews. */
  assertIndependent(itemId: number, allowCombined = true): void {
    const batch = this.batchFor(itemId);
    if (!batch) return;
    if (batch.id === itemId && batch.outcome === "active" && allowCombined) return;
    if (batch.id !== itemId && batch.outcome === "split") return;
    throw new BatchRefusedError(`Item belongs to batch #${batch.id} (${batch.outcome}). Open the batch to review it.`);
  }

  /** Called within the same transaction as the release result or explicit decision. */
  settleBatch(batch: Batch, run: Run, outcome: Exclude<Batch["outcome"], "active">): void {
    if (batch.id !== run.itemId || batch.outcome !== "active") throw new BatchRefusedError("Batch is no longer active");
    this.db.prepare("UPDATE batch_members SET outcome = ?, resolved_by = ? WHERE batch_id = ?").run(outcome, run.id, batch.id);
    const time = now();
    if (outcome !== "released") this.db.prepare("UPDATE runs SET closed_at = ? WHERE id = ?").run(time, run.id);
    if (outcome === "split") return;
    for (const { workId } of batch.members) {
      this.db.prepare(`UPDATE runs SET closed_at = ?,
        finished_at = CASE WHEN status = 'awaiting_approval' THEN ? ELSE finished_at END,
        summary = CASE WHEN status = 'awaiting_approval' THEN ? ELSE summary END,
        status = CASE WHEN status = 'awaiting_approval' THEN 'canceled' ELSE status END WHERE id = ?`)
        .run(time, time, `Resolved by batch #${batch.id} (run #${run.id}).`, workId);
    }
  }

  deleteJob(id: number): void {
    if (jobProfile(registry(this.db), id)) throw new HttpError(409, "Unassign the agent profile before deleting this job");
    if (this.db.prepare("SELECT 1 FROM batch_members b JOIN runs r ON r.id = b.batch_id WHERE r.job_id = ? AND b.outcome = 'active'").get(id)) {
      throw new BatchRefusedError("Resolve or split this job's active batches first");
    }
    this.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
  }

  createRun(
    jobId: number,
    trigger: Trigger,
    agent: AgentId,
    payload: string | null,
    status: "queued" | "awaiting_approval" = "queued",
    mode: "change" | "command" = "change",
    schedule?: { scheduledFor?: string | null; caughtUp?: boolean; delayedReason?: string | null; agentOverride?: boolean },
  ): Run {
    const result = this.db
      .prepare(
        "INSERT INTO runs (job_id, trigger, status, agent, agent_override, payload, mode, scheduled_for, caught_up, delayed_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        jobId,
        trigger,
        status,
        agent,
        schedule?.agentOverride ? 1 : 0,
        payload,
        mode,
        schedule?.scheduledFor ?? null,
        schedule?.caughtUp ? 1 : 0,
        schedule?.delayedReason ?? null,
        now(),
      );
    const id = Number(result.lastInsertRowid);
    this.db.prepare("UPDATE runs SET item_id = id WHERE id = ?").run(id);
    return this.getRun(id)!;
  }

  /** Queues a read-only triage/proposal run for a run waiting on approval, in the same item. */
  createProposal(target: Run, agent: AgentId, trigger: Trigger = target.trigger, agentOverride = false, instructions: string | null = null): Run {
    this.assertIndependent(target.itemId);
    const result = this.db
      .prepare(
        `INSERT INTO runs (job_id, trigger, status, agent, agent_override, payload, follow_up_of, instructions, mode, item_id, created_at)
         VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, 'propose', ?, ?)`,
      )
      .run(target.jobId, trigger, agent, agentOverride ? 1 : 0, target.payload, target.id, instructions, target.itemId, now());
    return this.getRun(Number(result.lastInsertRowid))!;
  }

  /** Queues a run that continues `of` (a finished run) with new instructions, keeping its payload and item. */
  createFollowUp(of: Run, agent: AgentId, instructions: string, mode: RunMode = "change", agentOverride = false): Run {
    this.assertIndependent(of.itemId);
    this.assertCanStart(of.itemId);
    const result = this.db
      .prepare(
        `INSERT INTO runs (job_id, trigger, status, agent, agent_override, payload, follow_up_of, instructions, mode, item_id, created_at)
         VALUES (?, 'manual', 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(of.jobId, agent, agentOverride ? 1 : 0, of.payload, of.id, instructions, mode, of.itemId, now());
    return this.getRun(Number(result.lastInsertRowid))!;
  }

  /** Queues a release run on `of`'s item using the job's release instructions. */
  createRelease(
    of: Run,
    agent: AgentId,
    instructions: string,
    agentOverride = false,
  ): Run {
    this.assertIndependent(of.itemId);
    this.assertCanStart(of.itemId);
    const result = this.db
      .prepare(
        `INSERT INTO runs (job_id, trigger, status, agent, agent_override, payload, follow_up_of, instructions, mode, item_id, created_at)
         VALUES (?, 'manual', 'queued', ?, ?, ?, ?, ?, 'release', ?, ?)`,
      )
      .run(of.jobId, agent, agentOverride ? 1 : 0, of.payload, of.id, instructions, of.itemId, now());
    return this.getRun(Number(result.lastInsertRowid))!;
  }

  /** Queues another attempt of a finished run that may start at `notBefore`. */
  createRetry(of: Run, notBefore: Date): Run {
    const result = this.db
      .prepare(
        `INSERT INTO runs (job_id, trigger, status, agent, agent_override, payload, attempt, retry_of, not_before, follow_up_of, instructions,
           mode, item_id, created_at, agent_decision, requested_by)
         VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        of.jobId,
        of.trigger,
        of.agent,
        of.agentOverride ? 1 : 0,
        of.payload,
        of.attempt + 1,
        of.id,
        notBefore.toISOString(),
        of.followUpOf,
        of.instructions,
        of.mode,
        of.itemId,
        now(),
        of.decision ? JSON.stringify(of.decision) : null,
        of.decision ? of.requestedBy : null,
      );
    return this.getRun(Number(result.lastInsertRowid))!;
  }

  /** Runs that kept their worktree at this path. */
  runsWithWorktree(worktree: string): Run[] {
    return this.db
      .prepare("SELECT * FROM runs WHERE worktree = ?")
      .all(worktree)
      .map((r) => toRun(r as Row));
  }

  /** Items' ids (their first runs'), newest activity first. */
  itemIds(options: { jobId?: number; limit?: number } = {}): number[] {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const rows =
      options.jobId === undefined
        ? this.db.prepare("SELECT item_id FROM runs GROUP BY item_id ORDER BY MAX(id) DESC LIMIT ?").all(limit)
        : this.db.prepare("SELECT item_id FROM runs WHERE job_id = ? GROUP BY item_id ORDER BY MAX(id) DESC LIMIT ?").all(options.jobId, limit);
    return rows.map((row) => Number((row as { item_id: number }).item_id));
  }

  /** The runs of these items, oldest first. */
  runsOfItems(itemIds: number[]): Run[] {
    if (itemIds.length === 0) return [];
    return this.db
      .prepare(`SELECT * FROM runs WHERE item_id IN (${itemIds.map(() => "?").join(", ")}) ORDER BY id`)
      .all(...itemIds)
      .map((r) => toRun(r as Row));
  }

  /** A pending or declined follow-up reserves exactly the attempt the owner
   * saw. A genuinely newer attempt has its own authority and evidence. */
  managerHold(itemId: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM manager_assignments, (SELECT max(id) AS latest FROM runs WHERE item_id=?)
      WHERE declined_run=latest OR (decision IS NOT NULL AND json_extract(decision,'$.runId')=latest) LIMIT 1`).get(itemId);
  }

  /** Every run of an item, oldest first. */
  itemRuns(itemId: number): Run[] {
    return this.db
      .prepare("SELECT * FROM runs WHERE item_id = ? ORDER BY id")
      .all(itemId)
      .map((r) => toRun(r as Row));
  }

  getRun(id: number): Run | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
    return row ? toRun(row as Row) : null;
  }

  listRuns(options: { jobId?: number; limit?: number } = {}): Run[] {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const rows =
      options.jobId === undefined
        ? this.db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT ?").all(limit)
        : this.db.prepare("SELECT * FROM runs WHERE job_id = ? ORDER BY id DESC LIMIT ?").all(options.jobId, limit);
    return rows.map((r) => toRun(r as Row));
  }

  runIdsForJob(jobId: number): number[] {
    return this.db
      .prepare("SELECT id FROM runs WHERE job_id = ?")
      .all(jobId)
      .map((row) => Number((row as { id: number }).id));
  }

  /** The latest run of every job, keyed by job id. */
  latestRuns(): Map<number, Run> {
    const rows = this.db
      .prepare("SELECT * FROM runs WHERE id IN (SELECT MAX(id) FROM runs GROUP BY job_id)")
      .all()
      .map((r) => toRun(r as Row));
    return new Map(rows.map((run) => [run.jobId, run]));
  }

  queuedRuns(): Run[] {
    return this.db
      .prepare("SELECT * FROM runs WHERE status = 'queued' ORDER BY id")
      .all()
      .map((r) => toRun(r as Row));
  }

  countRuns(jobId: number, statuses: readonly RunStatus[]): number {
    const placeholders = statuses.map(() => "?").join(", ");
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM runs WHERE job_id = ? AND status IN (${placeholders})
        AND NOT EXISTS (SELECT 1 FROM batch_members WHERE member_id = runs.item_id AND outcome = 'active')`)
      .get(jobId, ...statuses) as { n: number };
    return Number(row.n);
  }

  updateRun(id: number, patch: RunPatch): Run {
    if (patch.status === "succeeded" || patch.stillToShip === null) {
      const run = this.getRun(id)!;
      const batch = run && RELEASE_MODES.includes(run.mode) ? this.batchFor(run.itemId) : null;
      if (batch?.outcome === "active") return this.transaction(() => {
        const updated = this.writeRun(id, patch);
        if (updated.status === "succeeded" && !updated.stillToShip) this.settleBatch(batch, updated, "released");
        return updated;
      });
    }
    return this.writeRun(id, patch);
  }

  private writeRun(id: number, patch: RunPatch): Run {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as [keyof RunPatch, unknown][];
    if (entries.length > 0) {
      const sets = entries.map(([key]) => `${RUN_COLUMNS[key]} = ?`).join(", ");
      const values = entries.map(([key, value]): SQLInputValue => {
        if (key === "phases") return JSON.stringify(value ?? []);
        if (key === "structuredResult" || key === "profileSnapshot" || key === "decision") return value == null ? null : JSON.stringify(value);
        if (key === "flowSnapshot") return serializeFlow(value as JobFlow | null);
        if (typeof value === "boolean") return value ? 1 : 0;
        return value as SQLInputValue;
      });
      this.db.prepare(`UPDATE runs SET ${sets} WHERE id = ?`).run(...values, id);
    }
    return this.getRun(id)!;
  }

  /**
   * The failures in a row among the job's scheduled runs before `run`'s item, each item counted by its
   * last attempt, back to the job's last success (from the schedule or Run now); null for a run the
   * schedule didn't start, which stands alone.
   */
  scheduleStreak(run: Run): Streak | null {
    if (run.trigger !== "schedule") return null;
    const rows = this.db
      .prepare(
        `SELECT status, trigger, finished_at FROM runs
         WHERE id IN (SELECT MAX(id) FROM runs
                      WHERE job_id = ? AND trigger IN ('schedule', 'manual') AND follow_up_of IS NULL AND mode IN ('change', 'command') AND item_id < ?
                      GROUP BY item_id)
         ORDER BY id DESC LIMIT 500`,
      )
      .all(run.jobId, run.itemId) as { status: RunStatus; trigger: Trigger; finished_at: string | null }[];
    const streak: Streak = { failed: 0, since: null, last: null };
    for (const row of rows) {
      if (row.status === "succeeded") break;
      // Canceled and unfinished runs say nothing about whether the job works; the owner saw a Run now fail.
      if ((row.status !== "failed" && row.status !== "timed_out") || row.trigger !== "schedule") continue;
      streak.failed += 1;
      streak.since = row.finished_at;
      streak.last ??= row.finished_at;
    }
    return streak;
  }

  /** Each job's newest item whose own run (from the schedule or Run now, not a follow-up) succeeded, by job id. */
  succeededItems(): Map<number, number> {
    const rows = this.db
      .prepare(
        `SELECT job_id, MAX(item_id) AS item FROM runs
         WHERE status = 'succeeded' AND trigger IN ('schedule', 'manual') AND follow_up_of IS NULL AND mode IN ('change', 'command')
         GROUP BY job_id`,
      )
      .all() as { job_id: number; item: number }[];
    return new Map(rows.map((row) => [Number(row.job_id), Number(row.item)]));
  }

  /** Finished runs from before summaries were saved. */
  runsWithoutSummary(): number[] {
    const placeholders = ACTIVE_STATUSES.map(() => "?").join(", ");
    return this.db
      .prepare(`SELECT id FROM runs WHERE summary IS NULL AND status NOT IN (${placeholders})`)
      .all(...ACTIVE_STATUSES)
      .map((row) => Number((row as { id: number }).id));
  }

  /** Releases a server stop cut off since `since`: they may have gone out before it. */
  interruptedReleases(since: string): Run[] {
    return this.db
      .prepare("SELECT * FROM runs WHERE mode = 'release' AND status = 'failed' AND error = ? AND finished_at >= ? ORDER BY id")
      .all(INTERRUPTED, since)
      .map((r) => toRun(r as Row));
  }

  /** Only the latest work counts. Filter before limiting so older, still-open items aren't starved. */
  pendingReleases(jobId?: number): Run[] {
    return this.db
      .prepare(
        `SELECT r.* FROM runs r
         WHERE r.mode = 'release' AND r.closed_at IS NULL AND (r.status = 'failed' OR r.still_to_ship IS NOT NULL)
           AND (? IS NULL OR r.job_id = ?)
           AND ((r.status = 'succeeded' AND r.still_to_ship IS NOT NULL)
             OR (r.status = 'failed' AND EXISTS (
               SELECT 1 FROM json_each(r.phases)
               WHERE value ->> 'name' = 'verify' AND value ->> 'status' = 'failed'
             )))
           AND NOT EXISTS (
             SELECT 1 FROM runs newer WHERE newer.item_id = r.item_id
               AND newer.id > r.id AND newer.mode NOT IN ('ask', 'propose')
           )
         ORDER BY r.id DESC`,
      )
      .all(jobId ?? null, jobId ?? null)
      .map((row) => toRun(row as Row));
  }

  /**
   * Other failed runs still open (their item's newest work, not closed), newest first, from the newest
   * `limit` failures: what a failure is compared with to find the ones that share its cause.
   */
  openFailures(exceptRunId: number, limit = 200): Run[] {
    const candidates = this.db
      .prepare(
        `SELECT * FROM runs
         WHERE status IN ('failed', 'timed_out') AND closed_at IS NULL AND mode NOT IN ('ask', 'propose') AND id != ?
         ORDER BY id DESC LIMIT ?`,
      )
      .all(exceptRunId, limit)
      .map((r) => toRun(r as Row));
    const succeeded = this.succeededItems();
    const open = new Map<number, number | undefined>();
    return candidates.filter((run) => {
      if (!open.has(run.itemId)) {
        const runs = this.itemRuns(run.itemId);
        const work = runs.filter((r) => !NON_WORK_MODES.includes(r.mode)).at(-1);
        // As the Inbox has it: a failure of the job's own recurring work that left no commits stops waiting once a later run of the job succeeded.
        const superseded =
          (succeeded.get(run.jobId) ?? 0) > run.itemId &&
          (runs[0]!.trigger === "schedule" || runs[0]!.trigger === "manual") &&
          work?.followUpOf === null &&
          !runs.some((r) => (r.commits ?? 0) > 0);
        open.set(run.itemId, superseded ? undefined : work?.id);
      }
      return open.get(run.itemId) === run.id;
    });
  }

  /** The run that retries `runId`, if one was queued. */
  retryFor(runId: number): Run | null {
    const row = this.db.prepare("SELECT * FROM runs WHERE retry_of = ? ORDER BY id DESC LIMIT 1").get(runId);
    return row ? toRun(row as Row) : null;
  }

  /** Release runs whose partial `stillToShip` state was cleared after `runId` completed. */
  verifiedByRun(runId: number): Run[] {
    return this.db
      .prepare("SELECT * FROM runs WHERE verified_by_run_id = ? ORDER BY id DESC")
      .all(runId)
      .map((r) => toRun(r as Row));
  }

  chatsForItem(itemId: number, limit?: number): RelatedChat[] {
    return this.relatedChats("item_id", itemId, limit);
  }

  chatsForJob(jobId: number, limit?: number): RelatedChat[] {
    return this.relatedChats("job_id", jobId, limit);
  }

  /** Newest first. A shared reference is not a reason to include its other conversations. */
  private relatedChats(column: "item_id" | "job_id", scope: number, limit?: number): RelatedChat[] {
    const jobId = column === "job_id" ? scope : undefined;
    const runIds = new Set<number>();
    const links = new Map<number, Set<number>>();
    const references = new Set<number>();
    const link = (chatId: number, runId: number) => {
      references.add(chatId);
      if (!links.has(chatId)) links.set(chatId, new Set());
      links.get(chatId)!.add(runId);
    };
    const shared = new Set<number>();
    const runs = this.db.prepare(`SELECT id, ${column} AS scope, source_chat_id FROM runs WHERE ${column} = ? OR source_chat_id IS NOT NULL`);
    for (const run of runs.iterate(scope)) {
      if (run.scope === scope) {
        runIds.add(Number(run.id));
        if (run.source_chat_id !== null) link(Number(run.source_chat_id), Number(run.id));
      } else {
        shared.add(Number(run.source_chat_id));
      }
    }
    if (!runIds.size && jobId === undefined) return [];

    // Read action metadata only, never transcripts. A title, reply or result string isn't evidence of a link.
    const labels = new Map<number, string[]>();
    const children = new Map<number, number[]>();
    const parents = new Map<number, number>();
    const turns = this.db.prepare("SELECT chat_id, actions FROM chat_turns WHERE actions <> '[]' ORDER BY id");
    for (const turn of turns.iterate()) {
      const id = Number(turn.chat_id);
      for (const action of JSON.parse(String(turn.actions)) as ChatAction[]) {
        if (action.status !== "applied") continue;
        const targets = [action.resultRunId, action.args.runId, ...(Array.isArray(action.args.runIds) ? action.args.runIds : [])]
          .filter((target): target is number => typeof target === "number");
        if (targets.some((target) => !runIds.has(target))) shared.add(id);
        const matched = targets.filter((target) => runIds.has(target));
        for (const target of matched) link(id, target);
        const touchesJob = jobId !== undefined && (action.resultJobId === jobId || action.args.jobId === jobId ||
          (Array.isArray(action.args.moves) && action.args.moves.some((move) => move?.jobId === jobId)));
        if (matched.length || touchesJob) {
          references.add(id);
          if (!labels.has(id)) labels.set(id, []);
          labels.get(id)!.push(action.type === "update_job" ? action.title : (action.result ?? action.title));
        }
        const child = action.resultChatId;
        if (child === undefined || !Number.isSafeInteger(child) || child <= 0 || child === id) continue;
        if (parents.has(child) && parents.get(child) !== id) shared.add(child);
        parents.set(child, id);
        if (!children.has(id)) children.set(id, []);
        children.get(id)!.push(child);
      }
    }

    // Include old item chats and recorded links independently of the recent-chat window.
    const chats = this.db.prepare(`
      SELECT * FROM chats
      WHERE run_id IN (SELECT id FROM runs WHERE ${column} = ?) OR job_id = ? OR run_ids <> '[]'
         OR id IN (SELECT value FROM json_each(?))
      ORDER BY updated_at DESC, id DESC
    `).all(scope, jobId ?? null, JSON.stringify([...references, ...parents.keys()])).map((row) => toChat(row as Row));
    const scoped = new Set<number>();
    const unscoped = new Set<number>();
    for (const chat of chats) {
      const targets = chat.runId === null ? chat.runIds : [chat.runId, ...chat.runIds];
      for (const target of targets) if (runIds.has(target)) link(chat.id, target);
      if (chat.jobId === jobId || targets.some((id) => runIds.has(id))) {
        references.add(chat.id);
        if (!chat.inbox && targets.every((id) => runIds.has(id))) scoped.add(chat.id);
      } else if (!chat.inbox && chat.jobId === null && !targets.length) {
        unscoped.add(chat.id);
      }
    }

    // Set iteration visits newly added children once. Never cross into another scope or follow a shared reference.
    const via = new Map<number, number>();
    for (const parent of scoped) {
      if (shared.has(parent)) continue;
      for (const child of children.get(parent) ?? []) {
        if (!unscoped.has(child) || scoped.has(child)) continue;
        references.add(child);
        if (shared.has(child)) continue;
        scoped.add(child);
        via.set(child, parent);
      }
    }
    return chats
      .filter((chat) => references.has(chat.id))
      .slice(0, limit)
      .map(({ id, title, updatedAt }) => ({
        id, title, updatedAt, actions: labels.get(id) ?? [],
        ...(links.has(id) ? { linkedRunIds: [...links.get(id)!] } : {}),
        ...(via.has(id) ? { viaChatId: via.get(id) } : {}),
      }));
  }

  /** Display-only provenance. Starting a session doesn't grant it the parent's scope. */
  chatOrigin(id: number): { chatId: number; runId: number | null; jobId: number | null } | undefined {
    const parents = this.db.prepare(`
      SELECT DISTINCT c.id, c.run_id, c.job_id
      FROM chat_turns t JOIN chats c ON c.id = t.chat_id, json_each(t.actions) a
      WHERE t.actions <> '[]' AND c.id <> ? AND a.value ->> 'status' = 'applied'
        AND a.value ->> 'resultChatId' = ?
      LIMIT 2
    `).all(id, id);
    if (parents.length !== 1) return;
    const parent = parents[0]!;
    return {
      chatId: Number(parent.id),
      runId: parent.run_id == null ? null : Number(parent.run_id),
      jobId: parent.job_id == null ? null : Number(parent.job_id),
    };
  }

  // The single runner must also honor a handoff while tmux is starting, before
  // its window id is known. Never keep a SQLite transaction open across an await.
  private readonly launchingHandoffs = new Set<number>();

  async duringHandoff<T>(ids: number[], launch: () => Promise<T>): Promise<T> {
    for (const id of ids) {
      if (this.launchingHandoffs.has(id) || this.itemRuns(id).some((r) => r.status === "queued" || r.status === "running")) {
        throw new ItemHandedOffError(`Item #${id} is busy. Wait for it to finish before handing off.`);
      }
    }
    for (const id of ids) this.launchingHandoffs.add(id);
    try {
      return await launch();
    } finally {
      for (const id of ids) this.launchingHandoffs.delete(id);
    }
  }

  itemHeldByPi(itemId: number): boolean {
    return this.launchingHandoffs.has(itemId) || this.handoffsForItem(itemId, 1)[0]?.returnedAt === null;
  }

  assertCanStart(itemId: number): void {
    if (this.itemHeldByPi(itemId)) {
      throw new ItemHandedOffError(`Item #${itemId} is with Pi. Return it to pi-jobs before starting work.`);
    }
  }

  /** Reports are evidence, never approvals or release records. The API authenticates
   * the client; the session ID prevents a superseded window writing to this item. */
  reportHandoff(itemId: number, sessionId: string, message: string): void {
    const handoff = this.handoffsForItem(itemId, 1)[0];
    if (!handoff || handoff.returnedAt || handoff.sessionId !== sessionId || this.launchingHandoffs.has(itemId)) {
      throw new ItemHandedOffError("This session no longer owns the item.");
    }
    this.db.prepare("INSERT INTO handoff_reports(handoff_id, message, created_at) VALUES (?, ?, ?)").run(handoff.id, message, now());
  }

  /** Pi's evidence goes on the thread, not into a synthetic release run.
   * A rejected close must leave neither a final note nor a returned handoff. */
  resolveHandoff(itemId: number, sessionId: string, message: string): void {
    this.transaction(() => {
      this.reportHandoff(itemId, sessionId, `Closed by Pi: ${message}`);
      this.assertIndependent(itemId, false);
      const runs = this.itemRuns(itemId);
      const work = runs.findLast((r) => !NON_WORK_MODES.includes(r.mode));
      if (!work || RELEASE_MODES.includes(work.mode)) {
        throw new ItemHandedOffError("Resolve release attempts in pi-jobs. Record a report instead.");
      }
      if (runs.some((r) => r.status === "queued" || r.status === "running" || (r.status === "awaiting_approval" && r.id !== work.id))) {
        throw new ItemHandedOffError("The item has other work in progress.");
      }
      const time = now();
      this.updateRun(work.id, {
        closedAt: time,
        ...(work.status === "awaiting_approval" ? { status: "canceled", finishedAt: time } : {}),
      });
      this.returnItem(itemId, time);
    });
  }

  handoffReports(itemId: number) {
    return this.db.prepare(`
      SELECT r.id, r.handoff_id AS handoffId, r.message, r.created_at AS createdAt
      FROM handoff_reports r JOIN handoffs h ON h.id = r.handoff_id WHERE h.item_id = ? ORDER BY r.id
    `).all(itemId) as { id: number; handoffId: number; message: string; createdAt: string }[];
  }

  private returnItem(itemId: number, time: string): void {
    this.db.prepare("UPDATE handoffs SET returned_at = ? WHERE item_id = ? AND returned_at IS NULL").run(time, itemId);
  }

  returnHandoffs(ids: number[]): void {
    this.transaction(() => {
      const time = now();
      for (const id of ids) {
        const h = this.getHandoff(id);
        if (!h?.itemId || h.returnedAt || this.launchingHandoffs.has(h.itemId) || this.handoffsForItem(h.itemId, 1)[0]?.id !== id) {
          throw new ItemHandedOffError("Handoff changed. Refresh and select the current handoff.");
        }
        this.returnItem(h.itemId, time);
      }
    });
  }

  createHandoff(input: HandoffInput): Handoff {
    // Supersede prior owners only once a new window has opened.
    if (input.itemId !== null) this.returnItem(input.itemId, now());
    const result = this.db
      .prepare(
        `INSERT INTO handoffs (
          job_id, item_id, run_id, kind, agent, cwd, branch, worktree, handoff_file, session_id,
          tmux_session, tmux_window_id, tmux_target, tmux_window_name, note, requested_by, created_at, profile_snapshot
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.jobId,
        input.itemId,
        input.runId,
        input.kind,
        input.agent,
        input.cwd,
        input.branch,
        input.worktree,
        input.handoffFile,
        input.sessionId,
        input.tmuxSession,
        input.tmuxWindowId,
        input.tmuxTarget,
        input.tmuxWindowName,
        input.note,
        input.requestedBy,
        now(),
        input.profile ? JSON.stringify(input.profile) : null,
      );
    return this.getHandoff(Number(result.lastInsertRowid))!;
  }

  getHandoff(id: number): Handoff | null {
    const row = this.db.prepare("SELECT * FROM handoffs WHERE id = ?").get(id) as Row | undefined;
    return row ? toHandoff(row) : null;
  }

  listHandoffs({ jobId, itemId, limit = 50 }: { jobId?: number; itemId?: number; limit?: number } = {}): Handoff[] {
    const clauses: string[] = [];
    const values: SQLInputValue[] = [];
    if (jobId !== undefined) {
      clauses.push("job_id = ?");
      values.push(jobId);
    }
    if (itemId !== undefined) {
      clauses.push("item_id = ?");
      values.push(itemId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM handoffs ${where} ORDER BY id DESC LIMIT ?`)
      .all(...values, limit)
      .map((r) => toHandoff(r as Row));
  }

  handoffsForSession(sessionId: string): Handoff[] {
    return this.db.prepare("SELECT * FROM handoffs WHERE session_id = ?").all(sessionId).map((r) => toHandoff(r as Row));
  }

  /** A resume moves every link to the same new window, never creating or renewing ownership. */
  moveHandoffWindow(sessionId: string, window: Pick<Handoff, "tmuxSession" | "tmuxWindowId" | "tmuxTarget" | "tmuxWindowName">): void {
    this.db.prepare(`UPDATE handoffs SET tmux_session = ?, tmux_window_id = ?, tmux_target = ?, tmux_window_name = ?
      WHERE session_id = ?`).run(window.tmuxSession, window.tmuxWindowId, window.tmuxTarget, window.tmuxWindowName, sessionId);
  }

  handoffsForItem(itemId: number, limit = 10): Handoff[] {
    return this.db
      .prepare("SELECT * FROM handoffs WHERE item_id = ? ORDER BY id DESC LIMIT ?")
      .all(itemId, limit)
      .map((r) => toHandoff(r as Row));
  }

  handoffsForJob(jobId: number, limit = 10): Handoff[] {
    return this.db
      .prepare("SELECT * FROM handoffs WHERE job_id = ? AND kind = 'job' ORDER BY id DESC LIMIT ?")
      .all(jobId, limit)
      .map((r) => toHandoff(r as Row));
  }

  latestHandoffsByItem(itemIds: number[]): Map<number, Handoff> {
    const map = new Map<number, Handoff>();
    if (itemIds.length === 0) return map;
    const placeholders = itemIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT h.* FROM handoffs h
         INNER JOIN (
           SELECT item_id, MAX(id) AS max_id FROM handoffs
           WHERE item_id IN (${placeholders})
           GROUP BY item_id
         ) latest ON h.id = latest.max_id`,
      )
      .all(...itemIds) as Row[];
    for (const row of rows) {
      const handoff = toHandoff(row);
      if (handoff.itemId !== null) map.set(handoff.itemId, handoff);
    }
    return map;
  }

  /** Runs that were mid-flight when the server stopped cannot be resumed; returns them, now failed. */
  failInterruptedRuns(): Run[] {
    return this.db
      .prepare("UPDATE runs SET status = 'failed', error = ?, finished_at = ? WHERE status = 'running' RETURNING *")
      .all(INTERRUPTED, now())
      .map((r) => toRun(r as Row));
  }

  listTokens(): ApiToken[] {
    return this.db
      .prepare("SELECT id, name, created_at, last_used_at FROM api_tokens ORDER BY id")
      .all()
      .map((r) => {
        const row = r as Row;
        return {
          id: Number(row.id),
          name: String(row.name),
          createdAt: String(row.created_at),
          lastUsedAt: (row.last_used_at as string | null) ?? null,
        };
      });
  }

  /** Stores only the token's hash; returns the token (generated unless given), which is shown once. */
  createToken(name: string, secret = `pjt_${randomBytes(32).toString("base64url")}`): { token: ApiToken; secret: string } {
    const result = this.db
      .prepare("INSERT INTO api_tokens (name, token_hash, created_at) VALUES (?, ?, ?)")
      .run(name, hashToken(secret), now());
    return { token: this.listTokens().find((t) => t.id === Number(result.lastInsertRowid))!, secret };
  }

  tokenInUse(secret: string): boolean {
    return this.db.prepare("SELECT 1 FROM api_tokens WHERE token_hash = ?").get(hashToken(secret)) !== undefined;
  }

  deleteToken(id: number): boolean {
    return Number(this.db.prepare("DELETE FROM api_tokens WHERE id = ?").run(id).changes) > 0;
  }

  /** The token matching a presented secret, recording use at most once a minute. */
  authenticate(secret: string): ApiToken | null {
    const row = this.db.prepare("SELECT id, last_used_at FROM api_tokens WHERE token_hash = ?").get(hashToken(secret)) as
      | { id: number; last_used_at: string | null }
      | undefined;
    if (!row) return null;
    if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000) {
      this.db.prepare("UPDATE api_tokens SET last_used_at = ? WHERE id = ?").run(now(), row.id);
    }
    return this.listTokens().find((t) => t.id === Number(row.id)) ?? null;
  }

  getSettings(): Settings {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'settings'").get() as { value: string } | undefined;
    if (!row) return structuredClone(DEFAULT_SETTINGS);
    const saved = JSON.parse(row.value) as Partial<Settings>;
    const agents: Settings["agents"] = {};
    for (const id of BUILTIN_AGENT_IDS) agents[id] = { command: saved.agents?.[id]?.command ?? DEFAULT_SETTINGS.agents[id]!.command };
    for (const [id, entry] of Object.entries(saved.agents ?? {})) {
      if (!Object.hasOwn(agents, id) && AGENT_ID_PATTERN.test(id) && typeof entry?.command === "string") agents[id] = { command: entry.command };
    }
    return {
      defaultAgent: typeof saved.defaultAgent === "string" && agentCommand(agents, saved.defaultAgent) !== null ? saved.defaultAgent : DEFAULT_SETTINGS.defaultAgent,
      agents,
      maxConcurrent: saved.maxConcurrent ?? DEFAULT_SETTINGS.maxConcurrent,
      // Saved before notifications existed: the default. Saved with the old osascript default: upgrade
      // to the clickable desktop command so banners open pi-jobs instead of Script Editor. Saved empty: none.
      notifyCommand:
        saved.notifyCommand === undefined
          ? DEFAULT_SETTINGS.notifyCommand
          : process.platform === "darwin" && saved.notifyCommand === LEGACY_DESKTOP_NOTIFY_COMMAND
            ? DESKTOP_NOTIFY_COMMAND
            : saved.notifyCommand,
      publicUrl: saved.publicUrl ?? null,
      handoffTmuxSession:
        typeof saved.handoffTmuxSession === "string" && saved.handoffTmuxSession.trim()
          ? saved.handoffTmuxSession.trim()
          : DEFAULT_HANDOFF_TMUX_SESSION,
      handoffTerminalUrl: saved.handoffTerminalUrl ?? null,
    };
  }

  saveSettings(settings: Settings): Settings {
    const { config } = registry(this.db);
    checkLaunchers(config, settings);
    const previous = this.getSettings().agents;
    const changed = (id: AgentId) => agentCommand(previous, id) !== agentCommand(settings.agents, id);
    const affected = new Set(config.profiles.filter(p => changed(p.launcher)).map(p => p.key));
    if (config.profiles.length && JSON.stringify(previous) !== JSON.stringify(settings.agents)) {
      for (const job of this.listJobs()) {
        if (job.profile && job.agent && changed(job.agent)) affected.add(job.profile.profile);
      }
      affected.add("@manager");
    }
    this.transaction(() => {
      // Changing a launch command in Settings is an authority boundary too, even if later restored.
      if (affected.size) recordTeam(this.db, config, affected);
      this.db
        .prepare("INSERT INTO settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify(settings));
    });
    return this.getSettings();
  }
}
