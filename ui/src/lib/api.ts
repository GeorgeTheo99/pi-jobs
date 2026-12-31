import type { JobDefinition, JobOperation } from "../../../src/job-file";
import type { DecisionDiscussion, ManagerAnswer, ManagerAssignment, ManagerMessage, ManagerFrame, QuestionThread, ReplyNeeded } from "../../../src/manager-types";
import type { AgentChannel, AgentMailPage, ProfileRef, SessionProfile, TeamConfig, TeamPreview, TeamView } from "../../../shared/team";
import type { FlowReport, JobFlow } from "../../../shared/job-flow";
import type { Outcome, OutcomeChange, OutcomeDraft } from "../../../shared/outcomes";
import type { FactoryMap } from "../../../shared/factory";
import type { FlowHistory } from "../../../shared/flow-usage";

/** A built-in agent (pi, claude, codex) or one added in Settings by name, such as "pi-claude". */
export type AgentId = string;

export interface ManagerAttention {
  decisions?: { id: number; title: string }[];
  questions?: ReplyNeeded[];
  plans?: Record<string, { title: string; detail: string; messageId?: number; choices?: string[] }>;
  liveQuestion?: string;
  handling?: { id: number; title: string; queued: boolean }[];
  name: string;
  latest: number;
  waiting: boolean;
  busy: boolean;
  heartbeat: boolean;
  autonomous: boolean;
  fullAuto?: boolean;
  fixReleaseJobs?: string[];
  lastCheck: number | null;
}

export type ManagementContext = {
  scope: "jobs" | "inbox" | "activity" | "sessions" | "settings";
  jobIds?: number[];
  runIds?: number[];
};

export type BulkResult = {
  revision: string;
  applied?: boolean;
  rows: {
    index: number;
    id: number | null;
    name: string;
    status: "create" | "update" | "run" | "archive" | "delete" | "skip" | "error";
    changes: Record<string, { before: unknown; after: unknown }>;
    warning?: string;
    error?: string;
    runId?: number;
  }[];
};

export type Verdict = "implemented" | "fixed" | "needs_decision" | "cant_reproduce" | "duplicate" | "not_actionable" | "unknown";
export type ItemState = "approval" | "running" | "decision" | "review" | "failed" | "released" | "partial" | "merged" | "closed";

/** What a release would release: the item's head against the base branch on origin, and how the job releases. */
export interface ReleasePreview {
  head: string;
  headLabel: string;
  base: string;
  ahead: number;
  behind: number;
  conflicts: boolean;
  files: number;
  additions: number;
  deletions: number;
  checkCommand: string | null;
  checkStatus: "passed" | "failed" | null;
  agent: string | null;
  instructions: string;
  verifyCommand: string | null;
  touchedHooks?: string[];
}

/** A chat connected to a job or item (started from it, or applied actions touching it). */
export interface RelatedChat {
  viaChatId?: number;
  linkedRunIds?: number[];
  id: number;
  title: string;
  updatedAt: string;
  actions: string[];
}

/** A partial release that was verified as fully shipped after one of this item's runs succeeded. */
export interface VerifiedReleaseLink {
  runId: number;
  itemId: number;
  jobId: number;
  jobName: string;
}

export type HandoffKind = "item" | "job";
export type HandoffCwdKind = "kept_worktree" | "branch_worktree" | "repo" | "triage";

/** Read-only preview of a generated agent prompt and where a bespoke Pi session will open. */
export interface HandoffPromptPreview {
  revision?: string;
  kind: HandoffKind | "triage" | "manage";
  items?: { itemId: number; title: string; reviewReason: "batch" | "release" | null }[];
  prompt: string;
  cwd: string;
  cwdKind: HandoffCwdKind;
  branch: string | null;
  defaultAgent: AgentId;
  windowName: string;
  tmuxSession: string;
  terminalUrl: string | null;
  tmuxAvailable: boolean;
}

/** A bespoke interactive Pi session launched in tmux from a pi-jobs item or job. */
export interface HandoffRecord {
  title?: string;
  profile?: SessionProfile;
  flow?: "job" | "run";
  resumeBlocked?: boolean;
  returnedAt: string | null;
  sessionId: string | null;
  exitCode: number | null;
  resumeCommand: string | null;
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
  tmuxSession: string;
  tmuxWindowId: string;
  tmuxTarget: string;
  currentTarget: string | null;
  tmuxWindowName: string;
  note: string | null;
  requestedBy: string | null;
  createdAt: string;
  alive: boolean;
  terminalUrl: string | null;
  attachCommand: string;
}

/** Compact summary of an item's newest bespoke Pi handoff, included on item lists. */
export interface HandoffSummary {
  resumeBlocked?: boolean;
  returnedAt: string | null;
  sessionId: string | null;
  exitCode: number | null;
  id: number;
  runId: number | null;
  agent: AgentId;
  cwd: string;
  branch: string | null;
  tmuxSession: string;
  tmuxWindowId: string;
  tmuxTarget: string;
  tmuxWindowName: string;
  handoffFile: string;
  createdAt: string;
  alive: boolean;
  terminalUrl: string | null;
  attachCommand: string;
}

/** An item as the server sends it: its runs (oldest first) and what it needs next. */
export interface ItemThread {
  revision: string;
  jobFix?: {
    before: Pick<Job, "schedule" | "timeoutMinutes" | "retries">;
    changes: { schedule?: string; timeoutMinutes?: number; retries?: number };
  } | null;
  action: "start" | "retry" | "proceed" | null;
  choices: string[];
  autoRelease: boolean;
  command: string | null;
}

export interface ItemData {
  reviewRevision?: string;
  thread?: ItemThread;
  reports?: { id: number; handoffId: number; message: string; createdAt: string }[];
  batch?: { id: number; outcome: "active" | "accepted" | "split" | "released"; resolvedBy: number | null; members: { itemId: number }[] };
  id: number;
  jobId: number;
  state: ItemState;
  verdict: Verdict;
  runs: Run[];
  latestWorkId: number;
  withChangesId: number | null;
  replied: boolean;
  canRelease: boolean;
  latestHandoff?: HandoffSummary | null;
  handoffs?: HandoffRecord[];
  chats?: RelatedChat[];
  verifiedReleases?: VerifiedReleaseLink[];
}
export type Trigger = "manual" | "schedule" | "webhook" | "watch" | "feedback";
export type RunMode = "change" | "ask" | "propose" | "release" | "command";
/** An agent job runs a coding agent in a worktree; a command job runs a shell command in a directory. */
export type JobKind = "agent" | "command";
/** Runs that release an item. */
export const isReleaseMode = (mode: RunMode) => mode === "release";
export type RunStatus = "awaiting_approval" | "queued" | "running" | "succeeded" | "failed" | "canceled" | "timed_out";

const BUILTIN_LABELS: Record<string, string> = { pi: "Pi", claude: "Claude Code", codex: "Codex" };
/** The model alias of a "pi:<alias>" agent (Pi on one of its launcher's models, including two-word aliases like "pi:agy neon"), or null. */
export const piModelOf = (id: AgentId): string | null => /^pi:([a-z0-9][a-z0-9._-]{0,63}(?: [a-z0-9][a-z0-9._-]{0,63})?)$/.exec(id)?.[1] ?? null;
/** The agent in Settings an agent runs as: "pi" for "pi:<alias>", otherwise itself. */
export const settingsAgentOf = (id: AgentId): AgentId => (piModelOf(id) ? "pi" : id);
/** A built-in agent's label, Pi with its model, or an added agent's name. */
export const agentLabel = (id: AgentId): string => {
  const model = piModelOf(id);
  if (model) return `Pi · ${model}`;
  return Object.hasOwn(BUILTIN_LABELS, id) ? BUILTIN_LABELS[id]! : id;
};
export const TRIGGER_LABELS: Record<Trigger, string> = {
  manual: "Manual",
  schedule: "Schedule",
  webhook: "Webhook",
  feedback: "Feedback",
  watch: "Watch",
};

export type WaitReason = "sleep_settle" | "retry_backoff" | "item" | "directory" | "slot";

/** What a failed run needs: the kind of problem, what pi-jobs did about it by itself, and what is left to do. */
export interface Resolution {
  kind: FailureKind;
  title: string;
  automatic: string;
  next: string;
  /** The run retrying it by itself, while that is queued or running. */
  retryRunId: number | null;
  /** A failed release that Re-check can settle without releasing again. */
  recheck: boolean;
  /** Other failures still open with the same cause, newest first. */
  sameCause: { runId: number; itemId: number; jobId: number; jobName: string }[];
}

export type PhaseName = "setup" | "agent" | "checkpoint" | "check" | "verify" | "push";
export type PhaseStatus = "running" | "succeeded" | "failed" | "timed_out" | "skipped" | "canceled";

export interface RunPhase {
  name: PhaseName;
  status: PhaseStatus;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  logStart: number;
  logEnd: number | null;
  error: string | null;
}

export interface LiveActivityEntry {
  kind: "tool" | "thought" | "text" | "status" | "phase";
  label: string;
  detail?: string;
  status: "running" | "done" | "error";
  at: string;
}

export interface LiveStatus {
  phase: string;
  headline: string;
  entries: LiveActivityEntry[];
  preview: string;
  previewKind: "markdown" | "terminal";
  toolCount: number;
  updatedAt: string;
}

export type FailureKind = "auth" | "config" | "check" | "push" | "release" | "timeout" | "transient" | "unknown";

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

export interface PreflightStep {
  name: "directory" | "repo" | "baseRef" | "agent" | "consistency" | "watch" | "baselineCheck";
  ok: boolean;
  status: "passed" | "failed" | "warning" | "skipped";
  detail: string;
  durationMs?: number;
  meta?: Record<string, unknown>;
}

export interface JobPreflightResult {
  ok: boolean;
  warnings: string[];
  steps: PreflightStep[];
}

export interface Run {
  profileSnapshot?: ProfileRef;
  /** Used on run lists when approval is suspended by an item handoff. */
  heldByPi?: boolean;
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
  retryOf: number | null;
  /** A queued retry waits until this time. */
  notBefore: string | null;
  /** The finished run this one follows up on, starting from its result. */
  followUpOf: number | null;
  /** A follow-up's instructions, which take the place of the job's. */
  instructions: string | null;
  mode: RunMode;
  /** The first run of this run's item. */
  itemId: number;
  /** The agent session the item's runs continue; null for agents without sessions. */
  sessionId: string | null;
  /** A delegated decision is recorded separately from the display name of a requester. */
  decision?: { action: "approve" | "release"; profile: string; autoRelease: boolean };
  requestedBy?: string | null;
  /** The agent's final report (Markdown). Only single-run responses carry it; lists have summaryHeadline. */
  summary?: string | null;
  /** The report's first line as plain text. */
  summaryHeadline?: string | null;
  /** The report's "Verdict: …" line, when it has one. */
  summaryVerdict?: string | null;
  /** What the report concluded, read by the server. */
  verdict?: Verdict;
  /** The run's commits are in its job's base branch. Absent on runs returned by actions. */
  merged?: boolean;
  /** Extracted root-cause line for failed runs (even when error is generic). */
  failureSummary?: string | null;
  /** Copyable shell command to fix the failure/auth issue, if detected. */
  fixCommand?: string | null;
  /** Why a currently queued run has not started yet. */
  waitReason?: WaitReason | null;
  /** The run in progress a queued run waits for (another of its item, or one in its directory). */
  waitingForRunId?: number | null;
  /** For a failed run, on its item's page: how it gets resolved. */
  resolution?: Resolution | null;
  /** Live in-memory progress snapshot while the run is actively executing. */
  live?: LiveStatus | null;
  repliedAt: string | null;
  closedAt: string | null;
  branch: string | null;
  worktree: string | null;
  baseCommit: string | null;
  headCommit: string | null;
  commits: number | null;
  exitCode: number | null;
  checkStatus: "passed" | "failed" | null;
  pushedTo: string | null;
  /** What a release left for later (its "Still to ship:" lines, one a line); null when nothing. */
  stillToShip: string | null;
  releaseEvidence?: "verified" | "manual" | "base" | null;
  /** When a partial release was later verified (or marked) as fully shipped; null otherwise. */
  verifiedAt?: string | null;
  recheckedAt?: string | null;
  recheckError?: string | null;
  /** Another run whose completion triggered the re-verification that cleared `stillToShip`. */
  verifiedByRunId?: number | null;
  /** Chat whose applied action started this run; null otherwise. */
  sourceChatId?: number | null;
  /** When a scheduled run was originally due before a sleep/downtime delay. */
  scheduledFor?: string | null;
  /** True when a scheduled run caught up after sleep or downtime. */
  caughtUp?: boolean;
  /** Why a run started late or waited before starting (e.g. "server_down", "sleep", "sleep_settle", "directory", "item", "slot"). */
  delayedReason?: string | null;
  /** Milliseconds spent running while awake (vs wall-clock duration). */
  awakeMs?: number | null;
  /** Why autoRelease did not run automatically. */
  autoReleaseNote?: string | null;
  flowSnapshot?: JobFlow | null;
  flowInfo?: { last: string | null };
  structuredResult?: { flowReport?: FlowReport } | null;
  /** Execution phases recorded for this run. */
  phases?: RunPhase[];
  /** Classified failure category when failed or timed out. */
  failureKind?: FailureKind | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface Job {
  profile?: ProfileRef;
  id: number;
  archived?: boolean;
  feedback?: boolean;
  description?: string | null;
  name: string;
  /** Optional folder name for organizing jobs; null means unfiled. */
  folder: string | null;
  kind: JobKind;
  /** The agent job's repository, or the command job's directory. */
  repoPath: string;
  baseRef: string;
  prompt: string;
  flow?: JobFlow | null;
  command: string | null;
  agent: AgentId | null;
  schedule: string | null;
  webhookToken: string | null;
  timeoutMinutes: number;
  setupCommand?: string | null;
  checkCommand: string | null;
  checkTimeoutMinutes?: number | null;
  pushBranch: boolean;
  catchUp: boolean;
  retries: number;
  watchCommand: string | null;
  approveRuns: boolean;
  proposeBeforeApproval: boolean;
  /** What the agent follows to release an item's result; null when it doesn't. */
  releaseInstructions: string | null;
  /** Run after a release; it must exit 0. */
  verifyCommand: string | null;
  localFixReleases?: boolean;
  /** Release each result that succeeds with changes, without waiting for the owner. */
  autoRelease: boolean;
  autoReverify?: boolean;
  enabled: boolean;
  lastFiredAt: string | null;
  watchCheckedAt: string | null;
  watchError: string | null;
  watchFailures?: number;
  createdAt: string;
  updatedAt: string;
  effectiveAgent: AgentId;
  nextRunAt: string | null;
  lastRun: Run | null;
  webhookPath: string;
  /** Static consistency warnings (e.g. releaseInstructions test drift from checkCommand). */
  warnings?: string[];
  /** Recent watch check history (on single-job responses). */
  watchRuns?: WatchRunRecord[];
  /** Chats connected to this job (only on single-job responses). */
  chats?: RelatedChat[];
  /** Recent bespoke Pi sessions handed off from this job (only on single-job responses). */
  handoffs?: HandoffRecord[];
}

export interface ReportSummary {
  jobId: number;
  runId: number;
  title: string;
  outcome: string;
  createdAt: string;
  artifactCount: number;
  coverageCount: number;
}

export interface Coverage {
  feature: string;
  screen: string;
  action: string;
  plane: string;
  role: string;
  scenario: string;
  status: "passed" | "failed" | "partial" | "blocked" | "skipped" | "untested" | "unsupported" | "physical" | "na";
  reason: string;
  evidence: string[];
}

export interface ReportDetail extends ReportSummary {
  markdown: string;
  artifacts: string[];
  coverage: Coverage[];
}

export interface Finding {
  id: number;
  jobId: number;
  key: string;
  title: string;
  detail: string;
  status: string;
  firstRunId: number;
  lastRunId: number;
  count: number;
  itemId: number | null;
  reason: string;
  evidence: string[];
}

export type FindingAction = "defer" | "expected" | "physical" | "dismiss" | "reopen" | "merge" | "link" | "prepare";

export interface WorkspaceSettings {
  enabled: boolean;
  memory: boolean;
  projectMemory: "none" | "read" | "sections";
  projectSections: string[];
  specification: string;
  notepad: string;
}

export interface Workspace extends WorkspaceSettings {
  revision: string;
  archived: boolean;
  configured?: boolean;
  memoryText: string;
  reports: ReportSummary[];
  findings: Finding[];
}

export interface JobDraft {
  responsibility?: { profile: string; revision: string };
  name: string;
  description: string;
  folder: string;
  kind: JobKind;
  repoPath: string;
  baseRef: string;
  prompt: string;
  flow?: JobFlow | null;
  command: string;
  agent: AgentId | null;
  schedule: string;
  webhookEnabled: boolean;
  timeoutMinutes: number;
  setupCommand: string;
  checkCommand: string;
  checkTimeoutMinutes: number | null;
  pushBranch: boolean;
  catchUp: boolean;
  retries: number;
  watchCommand: string;
  approveRuns: boolean;
  proposeBeforeApproval: boolean;
  releaseInstructions: string;
  verifyCommand: string;
  autoRelease: boolean;
  autoReverify: boolean;
  enabled: boolean;
}

export type ChatTurnStatus = "running" | "succeeded" | "failed" | "canceled";
export type ChatActionStatus = "proposed" | "applied" | "failed" | "dismissed" | "invalid";
export type ChatMode = "manage" | "directory";
export type ChatIntent = "triage" | "action";

/** A change the chat's agent proposed; nothing happens until the owner applies it. */
export interface ChatAction {
  type: string;
  args: Record<string, unknown>;
  title: string;
  /** Optional plain-English summary written by the agent for the owner. */
  summary?: string;
  /** Exact before/after values of what it changes. */
  changes: { field: string; before: unknown; after: unknown }[];
  /** Shown in full and applied one at a time, never with Apply all. */
  risky: boolean;
  basis: string | null;
  status: ChatActionStatus;
  result: string | null;
  resultRunId?: number;
  resultJobId?: number;
  resultChatId?: number;
  error: string | null;
}

export interface ChatTurn {
  id: number;
  chatId: number;
  message: string;
  reply: string | null;
  actions: ChatAction[];
  status: ChatTurnStatus;
  error: string | null;
  exitCode: number | null;
  sessionId?: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** Live in-memory progress snapshot while this chat turn is actively executing. */
  live?: LiveStatus | null;
}

export interface Chat {
  id: number;
  title: string;
  jobId: number | null;
  runId: number | null;
  /** Selected items (one run id per item) a multi-item chat is focused on. */
  runIds?: number[];
  /** About the Inbox: its agent sees everything waiting for the owner. */
  inbox: boolean;
  /** "manage" includes pi-jobs state & action cards; "directory" runs a normal standalone agent session. */
  mode?: ChatMode;
  /** Primary working directory when folder access is granted; null for a read-only management chat. */
  cwd: string | null;
  /** Directories granted for direct read/write/command access; empty for read-only management chats. */
  allowedDirs?: string[];
  agent: AgentId;
  sessionId: string | null;
  createdAt: string;
  updatedAt: string;
  /** A reply is being written. */
  busy: boolean;
}

export interface ChatWithTurns extends Chat {
  origin?: { chatId: number; runId: number | null; jobId: number | null };
  /** Where the agent works while no folder is granted: the chat's own scratch folder (`~`-abbreviated). */
  scratchDir: string;
  turns: ChatTurn[];
}

export interface ChatSummary extends Chat {
  lastTurn: ChatTurn | null;
}

export interface ChangedFile {
  path: string;
  oldPath: string | null;
  status: string;
  additions: number | null;
  deletions: number | null;
}

export interface RunChanges {
  from: string;
  to: string;
  files: ChangedFile[];
  patch: string;
  truncated: boolean;
}

export interface WatchResult {
  runs: Run[];
  seen: number;
  error: string | null;
}

export interface UpdateStatus {
  installed: string;
  running: string;
  phase: "idle" | "checking" | "building" | "waiting" | "installing" | "complete" | "failed";
  message: string | null;
}

export interface UpdateCheck {
  installed: string;
  latest: string;
  available: boolean;
  notes: string;
  revision: string;
}

export interface Settings {
  defaultAgent: AgentId;
  agents: Record<AgentId, { command: string }>;
  maxConcurrent: number;
  /** Run on events that need the owner, with PI_JOBS_EVENT, _TITLE, _MESSAGE and _URL set. */
  notifyCommand: string | null;
  /** Where the UI is opened, for links in notifications. */
  publicUrl: string | null;
  /** tmux session name where bespoke Pi handoff windows open (default "0"). */
  handoffTmuxSession?: string;
  /** Optional web terminal URL opened when clicking a Pi handoff session link. */
  handoffTerminalUrl?: string | null;
  /** The command for a desktop banner on the server's machine (a Mac), which new installs start with; null elsewhere. */
  desktopNotifyCommand: string | null;
  /** Parent of each chat's scratch folder, where chats run when no folder is granted (`~`-abbreviated). */
  chatScratchDir: string;
  /** Every agent in `agents`, in order: built-ins first. */
  agentInfo: { id: AgentId; label: string; builtin: boolean; preset: string | null; executable: string | null; sessions: boolean }[];
}

/** One of Pi's model aliases on the server (`pi models`), runnable as the agent "pi:<alias>". */
export interface PiModel {
  alias: string;
  aliases: string[];
  name: string;
  /** "local", "cloud", "direct", or "bridge" for the Claude bridge. */
  group: string;
  provider?: string | null;
  model?: string | null;
  gateway?: boolean;
  /** The model plain Pi uses. */
  default: boolean;
}

export interface PiDefaultInfo {
  provider: string | null;
  model: string | null;
  alias: string | null;
}

export interface PiModelList {
  models: PiModel[];
  /** What plain Pi uses when no alias is selected, read from Pi's profile settings. */
  defaultModel?: PiDefaultInfo | null;
  /** Why there is no list (Pi without pi-shared's launcher, say); plain Pi still runs. */
  error: string | null;
}

export interface LogChunk {
  text: string;
  offset: number;
  size: number;
  done: boolean;
}

export interface SchedulePreview {
  valid: boolean;
  error: string | null;
  next: string[];
  timeZone?: string;
}

export interface RepoOption {
  path: string;
  label: string;
}

export interface RepoList {
  repos: RepoOption[];
  roots: string[];
}

export interface DirectoryEntry {
  name: string;
  path: string;
  isGit: boolean;
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  isGit: boolean;
  roots: { label: string; path: string }[];
  entries: DirectoryEntry[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly fields: Record<string, string>;
  constructor(status: number, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}

/**
 * Resolves an app path like "/api/jobs" against the document's <base href>, which the server sets
 * to the proxy prefix (e.g. "/pi-jobs/") when the app is served behind Caddy.
 */
export function apiUrl(path: string): string {
  return new URL(path.replace(/^\//, ""), document.baseURI).href;
}

const TOKEN_KEY = "pi-jobs-token";
export const AUTH_REQUIRED_EVENT = "pi-jobs:auth-required";
/** Fired after any change the server accepted, so every view of runs (the nav badge too) refreshes at once. */
export const CHANGED_EVENT = "pi-jobs:changed";

export const tokenStore = {
  get: () => (typeof localStorage?.getItem === "function" ? localStorage.getItem(TOKEN_KEY) : null),
  set: (token: string) => localStorage.setItem(TOKEN_KEY, token),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};

async function response(method: string, path: string, body?: unknown, token = tokenStore.get(), signal?: AbortSignal) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== "GET") headers["content-type"] = "application/json";
  const res = await fetch(apiUrl(path), {
    method,
    headers,
    signal,
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
  });
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`, data.fields);
  }
  return res;
}

async function request<T>(method: string, path: string, body?: unknown, token?: string | null): Promise<T> {
  const res = await response(method, path, body, token);
  const data = await res.json().catch(() => ({}));
  if (method !== "GET") window.dispatchEvent(new Event(CHANGED_EVENT));
  return data as T;
}

export interface ApiToken {
  id: number;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface HealthInfo {
  ok: boolean;
  apiVersion: number;
  version: string;
  settlesInMs?: number;
}

function conversation(path: string) {
  return {
    manager: async (before?: number, signal?: AbortSignal) => (await response("GET", path + (before ? `?before=${before}` : ""), undefined, tokenStore.get(), signal)).json() as Promise<ManagerFrame>,
    managerStream: (signal: AbortSignal) => response("GET", `${path}/stream`, undefined, tokenStore.get(), signal),
    tellManager: (message: string, instead?: { turn: string; id: string }) => request("POST", `${path}/messages`, { message, ...instead }),
    answerManager: (turn: string, id: string, answer: ManagerAnswer) => request("POST", `${path}/answer`, { turn, id, ...answer }),
    steerManager: (turn: string, message: string, from?: { key: string; id: number }) =>
      request("POST", `${path}/steer`, { turn, message, from }),
    stopManager: (turn: string) => request("POST", `${path}/cancel`, { turn }),
  };
}

type ReviewGuard = { expectedUpdatedAt?: string; expectedEffectiveAgent?: string; expectedRunAgent?: string; expectedRevision?: string };

export const api = {
  team: () => request<TeamView>("GET", "/api/team"),
  reviewTeam: (config: TeamConfig, base: string, revision?: string, reconnect?: string) =>
    request<TeamPreview>("POST", "/api/team", { config, base, revision, reconnect }),
  openTopic: (product: string | null, profile: string, topic: string, retry?: { freshHome: string; revision: string }) =>
    request<HandoffRecord>("POST", "/api/team/open", { ...retry, product, profile, topic }),
  health: () => request<HealthInfo>("GET", "/api/health"),
  /** Checks a token without storing it. */
  session: (token?: string) => request<{ token: ApiToken }>("GET", "/api/session", undefined, token ?? tokenStore.get()),
  ...conversation("/api/manager"),
  assignments: () => request<ManagerAssignment[]>("GET", "/api/manager/assignments"),
  assignment: (id: number) => request<{ assignment: ManagerAssignment; messages: ManagerMessage[] }>("GET", `/api/manager/assignments/${id}`),
  decideAssignment: (id: number, revision: string, accept: boolean) =>
    request<{ ok: true; runId?: number }>("POST", `/api/manager/assignments/${id}/decision`, { revision, accept }),
  managerQuestion: (id: number) => request<QuestionThread>("GET", `/api/manager/questions/${id}`),
  dismissQuestion: (messageId: number, dismissed: boolean) =>
    request("POST", `/api/manager/questions/${messageId}/dismissed`, { dismissed }),
  assignManager: (assignment: { message: string; requestId: string; from?: { key: string; id: number }; followUpOf?: number; replyTo?: number }) =>
    request<{ id: number }>("POST", "/api/manager/assignments", assignment),
  mail: (before?: number) => request<AgentMailPage>("GET", "/api/manager/mail" + (before ? `?before=${before}` : "")),
  readMail: (messages: { key: string; id: number }[]) => request("POST", "/api/manager/mail/read", { messages }),
  discussMail: (message: string, from: { key: string; id: number }) => request("POST", "/api/manager/messages", { message, from }),
  channels: () => request<AgentChannel[]>("GET", "/api/channels"),
  channel: (key: string) => conversation(`/api/channels/${encodeURIComponent(key)}`),
  decisionDiscussion: async (target: string) => {
    const data = await request<DecisionDiscussion>("GET", `/api/manager/discussions/${target}`);
    if (!data?.revision || !data.agent || !Array.isArray(data.turns)) throw new Error("Incomplete discussion. Reconnecting…");
    return data;
  },
  discussDecision: async (target: string, body: { question: string; revision: string; requestId: string }) => {
    const receipt = await request<{ id: number }>("POST", `/api/manager/discussions/${target}`, body);
    if (!Number.isSafeInteger(receipt?.id) || receipt.id < 1) throw new Error("No receipt. Retry to check this question without sending it twice.");
    return receipt;
  },
  stopDiscussion: (target: string, stop: number) => request("POST", `/api/manager/discussions/${target}`, { stop }),
  managerAttention: () => request<ManagerAttention>("GET", "/api/manager/attention"),
  changeManager: (change: { heartbeat: boolean } | { autonomous: boolean } | { fullAuto: boolean } | { agent: string | null } | { followUp: { key: string; enabled: boolean } }) => request("PATCH", "/api/manager", change),
  tokens: () => request<ApiToken[]>("GET", "/api/tokens"),
  /** `token` is optional: an owner-chosen token instead of a generated one. */
  createToken: (name: string, token?: string) =>
    request<{ token: ApiToken; secret: string }>("POST", "/api/tokens", token ? { name, token } : { name }),
  deleteToken: (id: number) => request<{ ok: true }>("DELETE", `/api/tokens/${id}`),
  feedback: (report: { message: string; page: string; route: "triage" | "pi" }) =>
    request<{ runId: number }>("POST", "/api/feedback", report),
  jobs: () => request<Job[]>("GET", "/api/jobs"),
  outcomes: (discussion = false) => request<Outcome[]>("GET", `/api/outcomes${discussion ? "?discussion=1" : ""}`),
  createOutcome: (draft: OutcomeDraft) => request<Outcome>("POST", "/api/outcomes", draft),
  changeOutcome: (id: number, change: OutcomeChange) => request<Outcome>("POST", `/api/outcomes/${id}`, change),
  factory: () => request<FactoryMap>("GET", "/api/factory"),
  saveFactoryPlan: (plan: { from: number; to: number; label: string | null; expectedLabel: string | null }) =>
    request<{ ok: true }>("POST", "/api/factory/plan", plan),
  exportJobs: (jobIds?: number[]) => request<{ schemaVersion: 1; jobs: JobDefinition[] }>("POST", "/api/jobs/export", { jobIds }),
  bulkJobs: (operation: JobOperation, revision?: string) => request<BulkResult>("POST", "/api/jobs/bulk", { ...operation, revision }),
  job: (id: number) => request<Job>("GET", `/api/jobs/${id}`),
  jobFlow: (id: number) => request<FlowHistory>("GET", `/api/jobs/${id}/flow`),
  createJob: (draft: JobDraft) => request<Job>("POST", "/api/jobs", draft),
  updateJob: (id: number, draft: JobDraft) => request<Job>("PUT", `/api/jobs/${id}`, draft),
  /** Changes only the given fields. */
  patchJob: (id: number, changes: Partial<Omit<JobDraft, "folder">> & { folder?: string | null; reviewWorkspace?: boolean; expectedUpdatedAt?: string }) => request<Job>("PATCH", `/api/jobs/${id}`, changes),
  /** Moves one or more jobs to folders (or null to unfile) in one atomic update. */
  organizeJobs: (moves: { jobId: number; folder: string | null }[]) =>
    request<{ changed: number; jobs: Job[] }>("POST", "/api/jobs/organize", { moves }),
  /** Renames, merges, or removes (`to: null`) a job folder across all jobs in it. */
  renameFolder: (from: string, to: string | null, expectedJobIds: number[]) =>
    request<{ changed: number; jobs: Job[] }>("POST", "/api/jobs/folders/rename", { from, to, expectedJobIds }),
  deleteJob: (id: number, workspace?: "delete") => request<{ ok: true }>("DELETE", `/api/jobs/${id}${workspace ? "?workspace=delete" : ""}`),
  workspace: (id: number) => request<Workspace>("GET", `/api/jobs/${id}/workspace`),
  saveWorkspace: (id: number, revision: string, changes: Partial<WorkspaceSettings>) =>
    request<Workspace>("PATCH", `/api/jobs/${id}/workspace`, { revision, ...changes }),
  archiveWorkspace: (id: number, revision: string) => request<Workspace>("POST", `/api/jobs/${id}/workspace/archive`, { revision }),
  cloneWorkspace: (id: number, revision: string, name: string) => request<{ id: number }>("POST", `/api/jobs/${id}/workspace/clone`, { revision, name }),
  exportWorkspace: async (id: number) => (await response("GET", `/api/jobs/${id}/workspace/export`)).blob(),
  runWithoutMemory: (id: number) => request<{ id: number }>("POST", `/api/jobs/${id}/workspace/run`, { withoutMemory: true }),
  report: (id: number, runId: number) => request<ReportDetail>("GET", `/api/jobs/${id}/workspace/reports/${runId}`),
  artifact: async (id: number, runId: number, name: string, signal: AbortSignal) => {
    const path = `/api/jobs/${id}/workspace/reports/${runId}/artifact?name=${encodeURIComponent(name)}`;
    return (await response("GET", path, undefined, undefined, signal)).blob();
  },
  findings: () => request<Finding[]>("GET", "/api/workspace/findings"),
  prepareFinding: (f: Finding, reason: string, target: Job) => request<{itemId: number}>("POST",
    `/api/jobs/${f.jobId}/workspace/findings/${f.id}`,
    { action: "prepare", reason, lastRunId: f.lastRunId, targetId: target.id, targetRevision: target.updatedAt }),
  decideFinding: (finding: Finding, action: FindingAction, reason: string, targetId?: number) =>
    request<{ ok: true }>("POST", `/api/jobs/${finding.jobId}/workspace/findings/${finding.id}`, { action, reason, targetId, lastRunId: finding.lastRunId }),
  runJob: (id: number, options?: { payload?: string; allowEmptyPayload?: boolean; agent?: AgentId }) =>
    request<Run>("POST", `/api/jobs/${id}/run`, options ?? {}),
  checkWatch: (id: number) => request<WatchResult>("POST", `/api/jobs/${id}/watch`),
  jobWatches: (id: number, includeLog = false) =>
    request<{ runs: WatchRunRecord[]; log?: string }>("GET", `/api/jobs/${id}/watches${includeLog ? "?log=1" : ""}`),
  preflightJob: (id: number, options: { checkWatch?: boolean; runCheck?: boolean } = {}) =>
    request<JobPreflightResult>("POST", `/api/jobs/${id}/preflight`, options),
  preflightDraft: (draft: JobDraft, options: { checkWatch?: boolean; runCheck?: boolean } = {}) =>
    request<JobPreflightResult>("POST", "/api/jobs/preflight", { job: draft, ...options }),
  rotateToken: (id: number) => request<Job>("POST", `/api/jobs/${id}/webhook-token`),
  activeRuns: () => request<{ id: number; jobName: string; status: "running" | "queued" }[]>("GET", "/api/runs/active"),
  runs: (jobId?: number, limit = 100) =>
    request<Run[]>("GET", `/api/runs?limit=${limit}${jobId === undefined ? "" : `&jobId=${jobId}`}`),
  run: (id: number) => request<Run>("GET", `/api/runs/${id}`),
  log: (id: number, offset: number) => request<LogChunk>("GET", `/api/runs/${id}/log?offset=${offset}`),
  cancelRun: (id: number) => request<Run>("POST", `/api/runs/${id}/cancel`),
  dismissRun: (id: number, guard: ReviewGuard) =>
    request<Run>("POST", `/api/runs/${id}/cancel`, { ...guard, expectedStatus: "awaiting_approval" }),
  setRunAgent: (id: number, agent: AgentId | null) => request<Run>("PATCH", `/api/runs/${id}`, { agent }),
  approveRun: (id: number, instructions?: string, agent?: AgentId | null, guard?: ReviewGuard) =>
    request<Run>("POST", `/api/runs/${id}/approve`, {
      ...guard,
      ...(instructions?.trim() ? { instructions: instructions.trim() } : {}),
      ...(agent !== undefined ? { agent } : {}),
    }),
  proposeRun: (id: number, agent?: AgentId | null, instructions?: string) =>
    request<Run>("POST", `/api/runs/${id}/propose`, {
      ...(instructions?.trim() ? { instructions: instructions.trim() } : {}),
      ...(agent !== undefined ? { agent } : {}),
    }),
  decideBatch: (id: number, expectedRunId: number, decision: "accept" | "split") =>
    request("POST", `/api/items/${id}/batch/${decision}`, { expectedRunId }),
  /** Hold original items for review in a new worktree. */
  batchItems: (runIds: number[], options: { instructions?: string; agent?: AgentId | null; expectedRevisions?: string[]; job?: Job } = {}) =>
    request<{ run: Run; primaryItemId: number; bundledItemIds: number[] }>("POST", "/api/items/batch", {
      runIds, expectedRevisions: options.expectedRevisions,
      expectedUpdatedAt: options.job?.updatedAt, expectedEffectiveAgent: options.job?.effectiveAgent,
      ...(options.instructions?.trim() ? { instructions: options.instructions.trim() } : {}),
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
    }),
  followUp: (id: number, instructions: string, mode: RunMode = "change", agent?: AgentId | null) =>
    request<Run>("POST", `/api/runs/${id}/follow-up`, { instructions, mode, ...(agent !== undefined ? { agent } : {}) }),
  /** Releases the run's item using the job's release instructions. */
  release: (id: number, expectedHead?: string, guard?: { expectedUpdatedAt: string; expectedReleaseAgent: string }) =>
    request<Run>("POST", `/api/runs/${id}/release`, { expectedHead, ...guard }),
  /** What releasing the run's item would release, for the confirmation. */
  releasePreview: (id: number) => request<ReleasePreview>("GET", `/api/runs/${id}/release-preview`),
  /**
   * Checks an item's release again without releasing again: whether a partly-released item's rest has
   * shipped, or whether a failed release is out after all (`settled`). `manual: true` marks it released
   * on the owner's word.
   */
  reverify: (id: number, manual = false) =>
    request<{ run: Run; stillToShip: string[]; error: string | null; settled?: true; item: ItemData }>("POST", `/api/runs/${id}/reverify`, manual ? { manual: true } : {}),
  /** Every run of the run's item, oldest first, with their reports. */
  thread: (id: number) => request<Run[]>("GET", `/api/runs/${id}/thread`),
  /** Items, newest activity first, optionally one job's or only those waiting on the owner. */
  items: (options: { jobId?: number; waiting?: boolean; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (options.jobId !== undefined) query.set("jobId", String(options.jobId));
    if (options.waiting) query.set("waiting", "1");
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return request<ItemData[]>("GET", `/api/items${query.size ? `?${query}` : ""}`);
  },
  /** A run's item, with every run's report. */
  fixJob: (runId: number, revision: string) =>
    request<Job>("POST", `/api/runs/${runId}/fix-job`, { revision }),
  message: (runId: number, revision: string, message: string, action?: ItemThread["action"], agent?: AgentId | null) =>
    request<Run>("POST", `/api/runs/${runId}/message`, { revision, message, action, agent }),
  item: (runId: number) => request<ItemData>("GET", `/api/runs/${runId}/item`),
  /** Generated self-contained prompt and workspace preview for handing off an item to Pi. */
  returnHandoffs: (handoffIds: number[]) => request<{ returned: number }>("POST", "/api/handoffs/return", { handoffIds }),
  triageHandoffPrompt: (runIds: number[], note: string, agent: AgentId | null) =>
    request<HandoffPromptPreview>("POST", "/api/items/handoff-prompt", { runIds, note, agent }),
  handoffTriage: (runIds: number[], options: { prompt: string; note: string; agent: AgentId; expectedRevision?: string }) =>
    request<HandoffRecord>("POST", "/api/items/handoff", { runIds, ...options }),
  runHandoffPrompt: (runId: number) => request<HandoffPromptPreview>("GET", `/api/runs/${runId}/handoff-prompt`),
  /** Launches a bespoke interactive Pi session in tmux for this item and marks it handed off. */
  handoffRun: (runId: number, options: { prompt?: string; note?: string; agent?: AgentId; tmuxSession?: string; expectedRevision?: string } = {}) =>
    request<HandoffRecord>("POST", `/api/runs/${runId}/handoff`, options),
  /** Generated self-contained prompt and workspace preview for handing off a job to Pi. */
  jobHandoffPrompt: (jobId: number) => request<HandoffPromptPreview>("GET", `/api/jobs/${jobId}/handoff-prompt`),
  /** Launches a bespoke interactive Pi session in tmux for this job. */
  handoffJob: (jobId: number, options: { prompt?: string; note?: string; agent?: AgentId; tmuxSession?: string } = {}) =>
    request<HandoffRecord>("POST", `/api/jobs/${jobId}/handoff`, options),
  handoffs: () => request<HandoffRecord[]>("GET", "/api/handoffs?limit=200"),
  managePrompt: (context: ManagementContext) => request<HandoffPromptPreview>("POST", "/api/handoffs/manage-prompt", context),
  manageHandoff: (context: ManagementContext, options: { prompt: string; agent?: AgentId }) =>
    request<HandoffRecord>("POST", "/api/handoffs/manage", { ...context, ...options }),
  resumeHandoff: (id: number) => request<HandoffRecord>("POST", `/api/handoffs/${id}/resume`),
  /** Selects the handoff's tmux window so opening the terminal lands directly on that Pi session. */
  focusHandoff: (id: number) => request<HandoffRecord>("POST", `/api/handoffs/${id}/focus`),
  changes: (id: number, sinceBase = false) => request<RunChanges>("GET", `/api/runs/${id}/changes${sinceBase ? "?since=base" : ""}`),
  markReplied: (id: number, value: boolean) => request<Run>("POST", `/api/runs/${id}/replied`, { value }),
  markClosed: (id: number, value: boolean) => request<Run>("POST", `/api/runs/${id}/closed`, { value }),
  checkWatches: () => request<{ jobId: number; started: number; error: string | null }[]>("POST", "/api/watches/check"),
  chats: () => request<ChatSummary[]>("GET", "/api/chats"),
  chat: (id: number) => request<ChatWithTurns>("GET", `/api/chats/${id}`),
  /** Closes (or reopens) the items of these runs at once; ones that can't be are skipped with the reason. */
  closeItems: (runIds: number[], value: boolean) =>
    request<{ changed: number[]; skipped: { runId: number; reason: string }[] }>("POST", "/api/items/closed", { runIds, value }),
  /** Starts a chat: managing pi-jobs (optionally scoped to a job, item, selected items, or Inbox) and/or with direct access to `allowedDirs`/`cwd`. */
  createChat: (
    message: string,
    about: {
      jobId?: number;
      runId?: number;
      runIds?: number[];
      inbox?: boolean;
      grantItemRepos?: boolean;
      intent?: ChatIntent;
      mode?: ChatMode;
      cwd?: string;
      allowedDirs?: string[];
      agent?: AgentId;
    } = {},
  ) => request<ChatWithTurns>("POST", "/api/chats", { message, ...about }),
  /** Grants, changes, or revokes folder access, chat mode, or agent on an existing chat. */
  updateChat: (id: number, patch: { allowedDirs?: string[]; cwd?: string | null; mode?: ChatMode; agent?: AgentId | null }) =>
    request<ChatWithTurns>("PATCH", `/api/chats/${id}`, patch),
  sendChat: (id: number, message: string, intent?: ChatIntent) =>
    request<ChatWithTurns>("POST", `/api/chats/${id}/messages`, { message, ...(intent ? { intent } : {}) }),
  cancelChat: (id: number) => request<ChatWithTurns>("POST", `/api/chats/${id}/cancel`),
  deleteChat: (id: number) => request<{ ok: true }>("DELETE", `/api/chats/${id}`),
  chatLog: (id: number, turnId: number, offset: number) => request<LogChunk>("GET", `/api/chats/${id}/turns/${turnId}/log?offset=${offset}`),
  /** Applies or dismisses a proposed action; `secret` (a new token) comes only in this response. */
  decideAction: (id: number, turnId: number, index: number, decision: "apply" | "dismiss", reviewWorkspace = false) =>
    request<{ action: ChatAction; secret?: string }>("POST", `/api/chats/${id}/turns/${turnId}/actions/${index}`, { decision, ...(reviewWorkspace && { reviewWorkspace }) }),
  settings: () => request<Settings>("GET", "/api/settings"),
  updateStatus: () => request<UpdateStatus>("GET", "/api/update"),
  checkUpdate: () => request<UpdateCheck>("POST", "/api/update/check"),
  startUpdate: (revision: string) => request<UpdateStatus>("POST", "/api/update", { revision }),
  /** Pi's model aliases, live from the server's launcher. */
  piModels: () => request<PiModelList>("GET", "/api/pi-models"),
  saveSettings: (settings: Omit<Settings, "agentInfo" | "desktopNotifyCommand" | "chatScratchDir">) => request<Settings>("PUT", "/api/settings", settings),
  /** Sends a test notification with the saved notify command. */
  testNotification: () => request<{ ok: boolean; error: string | null }>("POST", "/api/settings/notify-test"),
  schedulePreview: (expression: string) =>
    request<SchedulePreview>("GET", `/api/schedule-preview?expression=${encodeURIComponent(expression)}`),
  repos: () => request<RepoList>("GET", "/api/repos"),
  dirs: (dirPath?: string) =>
    request<DirectoryListing>("GET", dirPath ? `/api/dirs?path=${encodeURIComponent(dirPath)}` : "/api/dirs"),
};

export const isActive = (status: RunStatus) =>
  status === "awaiting_approval" || status === "queued" || status === "running";

export function jobToDraft(job: Job): JobDraft {
  return {
    name: job.name,
    description: job.description ?? "",
    folder: job.folder ?? "",
    kind: job.kind,
    repoPath: job.repoPath,
    baseRef: job.baseRef,
    prompt: job.prompt,
    flow: job.flow ?? null,
    command: job.command ?? "",
    agent: job.agent,
    schedule: job.schedule ?? "",
    webhookEnabled: job.webhookToken !== null,
    timeoutMinutes: job.timeoutMinutes,
    setupCommand: job.setupCommand ?? "",
    checkCommand: job.checkCommand ?? "",
    checkTimeoutMinutes: job.checkTimeoutMinutes ?? null,
    pushBranch: job.pushBranch,
    catchUp: job.catchUp,
    retries: job.retries,
    watchCommand: job.watchCommand ?? "",
    approveRuns: job.approveRuns,
    proposeBeforeApproval: job.proposeBeforeApproval,
    releaseInstructions: job.releaseInstructions ?? "",
    verifyCommand: job.verifyCommand ?? "",
    autoRelease: job.autoRelease,
    autoReverify: job.autoReverify ?? false,
    enabled: job.enabled,
  };
}
