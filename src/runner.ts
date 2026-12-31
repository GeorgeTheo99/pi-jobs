import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readFile, readdir, rm, rmdir, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { access, actorFor, agentBrief, AgentSessions, epoch, MANAGER } from "./agent-access.ts";
import { FixReleases, deployFix, fixReview } from "./fix-releases.ts";
import { managerReleaseDecision, validateDecision } from "./agent-decisions.ts";
import { HttpError } from "./http.ts";
import { agentCommand, buildArgv, commandProgram, piModelOf, resolveExecutable, supportsSessions, withLiveStream, withSession, type StreamProtocol } from "./agents.ts";
import { RepoState, nothingToMerge } from "./changes.ts";
import { PiModels } from "./models.ts";
import { repairBase } from "./thread.ts";
import { prepareWorkspace, workspacePolicy, WorkspaceRunError } from "./workspace.ts";
import { NETWORK_TIMEOUT_MS, REMOTE, baseBranch, directoryKey, git, gitRaw, isFetchableBranch, isGitRepo, parseChangedFiles, resolvesToCommit } from "./git.ts";
import { Wakefulness, awakeTimeout } from "./awake.ts";
import { headlessEnv, runInGroup, terminate, type ProcessHandle } from "./process.ts";
import { outcomeContext } from "./outcomes.ts";
import { agentHome, checkJobHome, executionScope, launcherFor, profileBrief, profileRef, registry, selectsSession } from "./team.ts";
import { PI_NEW_SESSION, agentOutput, buildBatchInstructions, buildPrompt, mergeStillToShip, releaseOutcome, stillToShip, type PreviousRun } from "./prompt.ts";
import { WAITING_STATES, alreadyReleased, autoReleaseBlocker, checkedAgain, listItems, type Wait } from "./items.ts";
import { explicitVerdict, extractFailureReason, onlyTimedOut, summarizePayload } from "./report.ts";
import {
  NON_RETRYABLE_FAILURES,
  classifyFailureKind,
  jobConsistencyWarnings,
  parseStructuredResult,
  type FailureKind,
  type PhaseName,
  type PhaseStatus,
  type RunPhase,
  type StructuredRunResult,
} from "./result.ts";
import { ACTIVE_STATUSES, BatchRefusedError, INTERRUPTED, NON_WORK_MODES, RELEASE_MODES, WAITING_STATUSES, type AgentDecision, type Job, type JobInput, type Run, type RunMode, type RunStatus, type Store, type Trigger } from "./store.ts";
import { LiveTracker, StreamParser, type LiveStatus } from "./stream.ts";
import { WATCH_TIMEOUT_MS, executeWatchCommand, parseWatchOutput, type WatchResult } from "./watch.ts";

/** Webhook bursts beyond this many queued runs per job are rejected. */
export const MAX_QUEUED_PER_JOB = 20;
/** How much of the earlier run's output a follow-up's prompt carries. */
const MAX_PREVIOUS_OUTPUT = 12_000;
/** How many of a job's other unfinished items a first look or a first run is told about. */
const ALSO_OPEN_MAX = 8;
/** A command job's payload larger than this is passed in a file (PI_JOBS_PAYLOAD_FILE), not the environment. */
const MAX_PAYLOAD_ENV = 64 * 1024;
/** How much of the agent's output a run keeps as its summary (the end, where agents report). */
const MAX_SUMMARY = 20_000;
/** The wait before the first retry; each further retry waits 4x longer. */
const RETRY_DELAY_MS = 60_000;

type StopReason = "canceled" | "timed_out" | "interrupted";

interface ActiveRun extends ProcessHandle {
  jobId: number;
  itemId: number;
  mode: RunMode;
  /** The directory the run works in itself (a command's, a release's), or null for work in its own worktree. */
  dir: string | null;
  /** Random per-run marker inherited by every process the run starts, unique across server instances. */
  token: string;
  stopReason: StopReason | null;
  stop(reason: StopReason): void;
}

export class QueueFullError extends Error {}
export class JobPausedError extends Error {}
/** Why an item can't be released now. */
export class ReleaseRefusedError extends Error {}
class NothingToRelease extends ReleaseRefusedError {}
/** Command jobs' runs can't be followed up: there is no agent or result to continue. */
export class FollowUpRefusedError extends Error {}
export { BatchRefusedError } from "./store.ts";
/** A run's agent is no longer in Settings: retrying can't help. */
class AgentMissingError extends Error {}

export type TriggerResult = { run: Run } | { skipped: string };

export type FireResult = TriggerResult | { watch: Promise<WatchResult> };

/** Default upper bound (in minutes) for `checkCommand` when a job doesn't set `checkTimeoutMinutes`. */
export const DEFAULT_MAX_CHECK_MINUTES = 20;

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

export interface DoctorAgentCheck {
  id: string;
  command: string;
  executable: string | null;
  ok: boolean;
  error: string | null;
}

export interface DoctorJobCheck {
  id: number;
  name: string;
  kind: "agent" | "command";
  enabled: boolean;
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export interface DoctorReport {
  ok: boolean;
  defaultAgent: string;
  agents: DoctorAgentCheck[];
  jobs: DoctorJobCheck[];
  waitingItems: number;
  failedWaitingItems: number;
}

export interface RunnerOptions {
  store: Store;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  retryDelayMs?: number;
  /** Optional override (in ms) for `checkCommand` timeout in tests. */
  checkTimeoutMs?: number;
  /** Retries on transient watch command non-zero exit (default 1). */
  watchRetries?: number;
  /** Wait before a check that only timed out runs once more, in ms (0 when retryDelayMs < 500, else 60000). */
  checkRetryDelayMs?: number;
  /** Delay between watch retries in ms (defaults to 0 when retryDelayMs < 500, else 2000). */
  watchRetryDelayMs?: number;
  /** Pi's model aliases, for "pi:<alias>" agents; read from the pi agent's launcher by default. */
  piModels?: PiModels;
  /** Whether the machine is awake to stay, which runs wait for. */
  wakefulness?: Wakefulness;
}

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "job"
  );
}

export interface RunnerEvents {
  /** A run finished; `retrying` when a retry of it is queued. */
  finished: [run: Run, info: { retrying: boolean }];
  /** After automatic release evaluation, retries and other post-run work. */
  settled: [runId: number];
  /** Runs from the schedule, webhook or watch wait for the owner's approval (a watch check's together). */
  awaiting: [runs: Run[]];
  /** A run autoRelease would have released couldn't be queued (it needs the owner). */
  autoReleaseFailed: [run: Run, error: string];
  /** A job's watch command started failing (it had worked, or not run, before). */
  watchFailed: [job: Job, error: string];
  /** A partial or failed release was checked again (by the owner, or after another run on the same repo succeeded). */
  reverified: [result: ReverifyResult];
}

export interface ReverifyResult {
  run: Run;
  stillToShip: string[];
  error: string | null;
  /** A failed release was found to be out after all and now counts as released. */
  settled?: true;
}

export class Runner extends EventEmitter<RunnerEvents> {
  readonly agentSessions = new AgentSessions();
  private readonly store: Store;
  private readonly env: NodeJS.ProcessEnv;
  private readonly killGraceMs: number;
  private readonly retryDelayMs: number;
  private readonly checkTimeoutOverrideMs: number | undefined;
  private readonly checkRetryDelayMs: number;
  private readonly watchRetries: number;
  private readonly watchRetryDelayMs: number;
  private readonly active = new Map<number, ActiveRun>();
  private readonly live = new Map<number, LiveTracker>();
  private readonly executions = new Set<Promise<void>>();
  private stopping = false;
  private readonly wakefulness: Wakefulness;
  /** Queued runs whose log already says they wait for the machine to stay awake. */
  private readonly held = new Set<number>();
  /** Queued runs whose log already says which run in their directory they wait for, by that run's id. */
  private readonly waitingOn = new Map<number, number>();
  /** Jobs whose scheduled watch check waits for the same. */
  private readonly awaitingWake = new Set<number>();
  /** Pumps again when the earliest waiting retry comes due. */
  private wakeTimer: NodeJS.Timeout | null = null;
  /** Jobs whose watch command is running, so checks of one job never overlap. */
  private readonly watching = new Map<number, Promise<WatchResult>>();
  private sweepingReleases = false;
  /** Concurrent checks of one release share one execution. */
  private readonly reverifying = new Map<number, Promise<ReverifyResult>>();
  readonly fixReleases: FixReleases;
  reviewFix?: (prompt: string, reviewer: string) => Promise<string>;
  readonly logDir: string;
  readonly watchLogDir: string;
  readonly worktreeDir: string;
  /** What runs changed and which are merged, from git. */
  readonly repos: RepoState;
  /** Pi's model aliases on this server, shared with chats and the API. */
  readonly piModels: PiModels;

  constructor(options: RunnerOptions) {
    super();
    this.store = options.store;
    this.env = headlessEnv(options.env ?? process.env);
    this.piModels = options.piModels ?? new PiModels({ env: this.env, piCommand: () => this.store.getSettings().agents.pi!.command });
    this.repos = new RepoState(this.store);
    this.killGraceMs = options.killGraceMs ?? 10_000;
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
    this.checkTimeoutOverrideMs = options.checkTimeoutMs;
    this.checkRetryDelayMs = options.checkRetryDelayMs ?? (this.retryDelayMs < 500 ? 0 : 60_000);
    this.watchRetries = options.watchRetries ?? 1;
    this.watchRetryDelayMs = options.watchRetryDelayMs ?? (this.retryDelayMs < 500 ? 0 : 2_000);
    this.wakefulness = options.wakefulness ?? new Wakefulness();
    this.fixReleases = new FixReleases(options.stateDir);
    this.logDir = path.join(options.stateDir, "runs");
    this.watchLogDir = path.join(options.stateDir, "watches");
    this.worktreeDir = path.join(options.stateDir, "worktrees");
    mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.watchLogDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.worktreeDir, { recursive: true });
  }

  logPath(runId: number): string {
    return path.join(this.logDir, `${runId}.log`);
  }

  watchLogPath(jobId: number): string {
    return path.join(this.watchLogDir, `job-${jobId}.log`);
  }

  /** Queues a run. `pump: false` leaves starting it to the caller, e.g. after its transaction commits. */
  trigger(
    job: Job,
    trigger: Trigger,
    payload: string | null = null,
    {
      pump = true,
      announce = true,
      scheduledFor = null,
      caughtUp = false,
      delayedReason = null,
      agent: explicitAgent,
    }: { pump?: boolean; announce?: boolean; scheduledFor?: string | null; caughtUp?: boolean; delayedReason?: string | null; agent?: string | null } = {},
  ): TriggerResult {
    if (workspacePolicy(this.store, job.id).archived) throw new JobPausedError("Archived jobs cannot run");
    if (trigger === "schedule" && this.store.countRuns(job.id, ACTIVE_STATUSES) > 0) {
      return { skipped: "a run of this job is already queued or running" };
    }
    if (this.store.countRuns(job.id, WAITING_STATUSES) >= MAX_QUEUED_PER_JOB) {
      throw new QueueFullError(`Job already has ${MAX_QUEUED_PER_JOB} runs waiting to start`);
    }
    const command = job.kind === "command";
    const agentOverride = !command && typeof explicitAgent === "string" && explicitAgent.length > 0;
    // A command run has no agent; "command" stands in, so the run's record says what ran it.
    const agent = command ? "command" : agentOverride ? explicitAgent : (launcherFor(job, this.store.getSettings()));
    const approval = job.approveRuns && trigger !== "manual";
    const autoPropose = approval && !command && job.proposeBeforeApproval;
    const run = this.store.createRun(
      job.id,
      trigger,
      agent,
      payload,
      approval ? "awaiting_approval" : "queued",
      command ? "command" : "change",
      { scheduledFor, caughtUp, delayedReason, agentOverride },
    );
    const delayTag = caughtUp
      ? delayedReason === "server_down"
        ? scheduledFor
          ? `, caught up after server downtime (due ${scheduledFor})`
          : ", caught up after server downtime"
        : scheduledFor
          ? `, caught up from ${scheduledFor}`
          : ", caught up after sleep or downtime"
      : "";
    if (autoPropose) {
      const proposal = this.store.createProposal(run, agent, trigger, agentOverride);
      this.note(run.id, `Waiting for approval; preparing read-only proposal as run #${proposal.id} (trigger: ${trigger}, agent: ${agent}${delayTag})`);
      this.note(proposal.id, `Queued (read-only proposal before approval of run #${run.id}, agent: ${agent}${delayTag})`);
    } else {
      this.note(run.id, `${approval ? "Waiting for approval" : "Queued"} (trigger: ${trigger}, ${command ? "command job" : `agent: ${agent}`}${delayTag})`);
      if (approval && announce) this.emit("awaiting", [run]);
    }
    if (pump) this.pump();
    return { run: this.store.getRun(run.id)! };
  }

  /**
   * A cron fire. A missed one (slept through, or due while the server was down) runs only if the
   * job catches up. A job with a watch command checks it instead of starting a run; like a run, the
   * check waits until the machine is awake to stay (the job may have changed by then).
   */
  fireSchedule(job: Job, missed: boolean, scheduledFor: string | null = null, delayedReason: string | null = null): FireResult {
    this.store.markFired(job.id);
    if (missed && !job.catchUp) return { skipped: "its time was missed and catch-up is off" };
    if (job.watchCommand) {
      // One check per job waits, however many fires come in the moments a sleeping Mac is awake.
      if (this.awaitingWake.has(job.id)) return { skipped: "its watch check is waiting for the Mac to stay awake" };
      this.awaitingWake.add(job.id);
      return {
        watch: this.wakefulness.settled().then(() => {
          this.awaitingWake.delete(job.id);
          const latest = this.store.getJob(job.id);
          return latest?.enabled && latest.watchCommand && !this.stopping ? this.watch(latest) : { runs: [], seen: 0, error: null };
        }),
      };
    }
    return this.trigger(job, "schedule", null, { scheduledFor, caughtUp: missed, delayedReason: missed ? delayedReason : null });
  }

  /** How long the runner is currently holding scheduled/watch runs to let the Mac stay awake after sleep (0 when awake). */
  settlesInMs(): number {
    return this.wakefulness.settlesIn();
  }

  /** In-memory live progress snapshot for an actively executing run, or null when not running. */
  liveStatus(runId: number): LiveStatus | null {
    return this.live.get(runId)?.snapshot() ?? null;
  }

  /** Why a currently queued run has not started yet (and the run it waits for, if one), or null if it is not queued. */
  wait(run: Pick<Run, "id" | "jobId" | "itemId" | "mode" | "status" | "trigger" | "notBefore">): Wait | null {
    if (run.status !== "queued") return null;
    if (run.notBefore && Date.parse(run.notBefore) > Date.now()) return { reason: "retry_backoff", runId: null };
    if (run.trigger !== "manual" && (this.held.has(run.id) || this.wakefulness.settlesIn() > 0)) return { reason: "sleep_settle", runId: null };
    return this.blocker(run) ?? { reason: "slot", runId: null };
  }

  /**
   * The run in progress a queued run waits for, if any: another run of its item (they share a checkout
   * and a session), or, when it works in its job's directory itself, another run doing so in the same
   * directory, of any job.
   */
  private blocker(run: Pick<Run, "jobId" | "itemId" | "mode">): Wait | null {
    let dir: string | null | undefined;
    for (const [id, active] of this.active) {
      if (active.itemId === run.itemId) return { reason: "item", runId: id };
      if (active.dir === null || !inDirectory(run.mode)) continue;
      if (dir === undefined) {
        const job = this.store.getJob(run.jobId);
        dir = job ? directoryKey(job.repoPath) : null;
      }
      if (active.dir === dir) return { reason: "directory", runId: id };
    }
    return null;
  }

  /**
   * Queues a run that continues a finished run with new instructions, from that run's result. It is
   * started by a person, like Run now, so it needs no approval and runs while the job is paused.
   */
  followUp(previous: Run, instructions: string, mode: RunMode = "change", explicitAgent?: string | null, repairCommit: string | null = null): Run {
    if (workspacePolicy(this.store, previous.jobId).archived) throw new JobPausedError("Archived jobs cannot run");
    if (this.store.countRuns(previous.jobId, WAITING_STATUSES) >= MAX_QUEUED_PER_JOB) {
      throw new QueueFullError(`Job already has ${MAX_QUEUED_PER_JOB} runs waiting to start`);
    }
    const job = this.store.getJob(previous.jobId);
    if (mode !== "ask" && (job?.kind === "command" || previous.mode === "command") && !repairCommit) {
      throw new FollowUpRefusedError("Review and approve a repair plan on the command item first");
    }
    const defaultAgent = launcherFor(job, this.store.getSettings());
    const agentOverride = explicitAgent === undefined ? Boolean(previous.agentOverride) : explicitAgent !== null;
    const agent = explicitAgent === undefined ? (previous.agentOverride ? previous.agent : defaultAgent) : (explicitAgent ?? defaultAgent);
    const run = this.store.createFollowUp(previous, agent, instructions, mode, agentOverride);
    if (repairCommit) this.store.updateRun(run.id, { baseCommit: repairCommit });
    this.note(run.id, `Queued (${mode === "ask" ? "question" : "follow-up"} on run #${previous.id}, agent: ${agent})`);
    this.pump();
    return this.store.getRun(run.id)!;
  }

  /** Continue a reviewed recovery on the existing item, never the release path. */
  recover(work: Run, decision: AgentDecision): Run {
    if (decision.profile !== MANAGER || decision.workId !== work.id || !["failed", "timed_out"].includes(work.status)) {
      throw new FollowUpRefusedError("Review the failed work first.");
    }
    validateDecision(this.store, decision, work);
    if (this.store.countRuns(work.jobId, WAITING_STATUSES) >= MAX_QUEUED_PER_JOB) throw new QueueFullError("Job queue is full");
    const job = this.store.getJob(work.jobId)!;
    const next = this.store.transaction(() => {
      const run = this.store.createFollowUp(work, launcherFor(job, this.store.getSettings()),
        "Recover the original task using the latest investigation as context. Check for partial effects first. Fix the cause on this branch and verify the result. Do not repeat external actions or release.", "change");
      return this.store.updateRun(run.id, { decision, requestedBy: "Main Chat" });
    });
    this.note(next.id, `Queued recovery of run #${work.id} by Main Chat; owner release required`);
    this.pump();
    return this.store.getRun(next.id)!;
  }

  /**
   * Queues a release of the item's newest result using the job's release instructions.
   */
  async release(of: Run, { auto = false, expectedHead, requestedBy, decision, reauthorize }: {
    auto?: boolean; expectedHead?: string; requestedBy?: string; decision?: AgentDecision; reauthorize?: () => void;
  } = {}): Promise<Run> {
    if (decision) {
      if (decision.action !== "release" || decision.workId !== of.id || !expectedHead) throw new HttpError(409, "Review the exact commit first.");
      validateDecision(this.store, decision, of, expectedHead);
    }
    if (workspacePolicy(this.store, of.jobId).archived) throw new JobPausedError("Archived jobs cannot release");
    this.store.assertIndependent(of.itemId);
    if (this.store.batchFor(of.itemId)?.id === of.itemId && (auto || !expectedHead)) {
      throw new ReleaseRefusedError("Review coverage of every batch member and confirm the exact commit before releasing");
    }
    const job = this.store.getJob(of.jobId);
    if (job?.kind === "command") throw new ReleaseRefusedError("A command job's runs have nothing to release");
    if (!job?.releaseInstructions) throw new ReleaseRefusedError("This job has no release instructions");
    checkJobHome(job);
    const runs = this.store.itemRuns(of.itemId);
    if (runs.some((run) => ACTIVE_STATUSES.includes(run.status))) throw new ReleaseRefusedError("Wait for the item's runs to finish");
    const work = runs.filter((run) => !NON_WORK_MODES.includes(run.mode)).at(-1);
    if (work?.closedAt && !RELEASE_MODES.includes(work.mode)) throw new ReleaseRefusedError("Reopen the item before releasing it");
    if (!work || (work.status !== "succeeded" && !RELEASE_MODES.includes(work.mode))) {
      throw new ReleaseRefusedError("Only a succeeded result can be released: follow up until a run succeeds");
    }
    if (alreadyReleased(runs)) {
      throw new ReleaseRefusedError("This item is already released: make changes first to release something new");
    }
    const latest = runs.at(-1)!;
    const head = await this.itemHead(job, latest).catch((error: Error) => {
      throw new ReleaseRefusedError(error.message);
    });
    if (!head) throw new ReleaseRefusedError("Nothing to release: this item has no changes");
    // The owner approved what they reviewed: a follow-up that landed since must be reviewed too.
    if (expectedHead && head.commit !== expectedHead) {
      throw new ReleaseRefusedError(`The item changed since you reviewed it (it is now at ${head.commit.slice(0, 12)}); review it again`);
    }
    // A failed release may have pushed before deployment or verification failed.
    // Keep retries available, but don't trust a stale preview for a new release.
    if (!RELEASE_MODES.includes(work.mode)) {
      const target = decision ? await this.delegatedTarget(job, decision) : await this.fetchedBase(job);
      const integrated = await nothingToMerge(job.repoPath, head.commit, target).catch(() => {
        throw new ReleaseRefusedError("Could not compare the item with its base branch; check the repository before releasing");
      });
      if (integrated) throw new NothingToRelease("Nothing to release: no outstanding changes against the base branch");
    }
    // Checked again after the await above: another release of the item (autoRelease, a second tab) may have been queued meanwhile.
    const current = this.store.itemRuns(of.itemId);
    if (current.some((run) => ACTIVE_STATUSES.includes(run.status))) throw new ReleaseRefusedError("Wait for the item's runs to finish");
    if (current.at(-1)?.id !== latest.id || current.find((r) => r.id === work.id)?.closedAt !== work.closedAt) {
      throw new ReleaseRefusedError("The item changed while checking the base branch; review it again");
    }
    if (this.store.countRuns(job.id, WAITING_STATUSES) >= MAX_QUEUED_PER_JOB) {
      throw new QueueFullError(`Job already has ${MAX_QUEUED_PER_JOB} runs waiting to start`);
    }
    if (workspacePolicy(this.store, job.id).archived) throw new ReleaseRefusedError("This job is archived");
    if (auto && !this.canAutoRelease(job, of.itemId)) throw new ReleaseRefusedError("Release settings or finding links changed; review manually");
    const how = auto ? "automatically, as the job releases checked, implemented work" : `by ${requestedBy ?? "the owner"}`;
    const agentOverride = Boolean(latest.agentOverride);
    const agent = agentOverride ? latest.agent : (launcherFor(job, this.store.getSettings()));
    // A grant or the originating session can disappear during the asynchronous Git checks.
    reauthorize?.();
    if (decision) {
      validateDecision(this.store, decision, latest, head.commit);
      if (work.id !== decision.workId) throw new HttpError(409, "Review the latest work.");
    }
    const run = this.store.transaction(() => {
      const created = this.store.createRelease(latest, agent, job.releaseInstructions!, agentOverride);
      return this.store.updateRun(created.id, { requestedBy: auto ? "autoRelease" : (requestedBy ?? null), ...(decision && { decision }) });
    });
    this.note(run.id, `Queued (release of run #${latest.id}'s item ${how}, agent: ${agent})`);
    this.pump();
    return this.store.getRun(run.id)!;
  }

  /** The base branch on origin after a quick fetch, or the job's base ref when it isn't a branch on origin. */
  private async fetchedBase(job: Job, strict = false): Promise<string> {
    if (!(await isFetchableBranch(job.repoPath, job.baseRef))) return job.baseRef;
    const branch = baseBranch(job.baseRef);
    const target = `refs/remotes/${REMOTE}/${branch}`;
    await git(job.repoPath, ["fetch", "--quiet", "--no-tags", REMOTE, `+refs/heads/${branch}:${target}`], 15_000).catch(() => {
      if (strict) throw new HttpError(409, "Cannot verify the current release base. Review again when the remote is available.");
    });
    return target;
  }

  /** An agent can authorize only the exact pair it reviewed. Unlike a manual release, never
   * fall back to a cached ref or silently follow a newer remote base. */
  private async delegatedTarget(job: Job, decision: AgentDecision) {
    const target = await this.fetchedBase(job, true);
    const base = await git(job.repoPath, ["rev-parse", "--verify", `${target}^{commit}`]).catch(() => null);
    if (!base || base !== decision.base) throw new HttpError(409, "Release base changed. Review the exact commit again.");
    return base;
  }

  /**
   * What releasing an item would release, for the owner's confirmation: its newest commit, how far
   * the base branch on origin has moved since (after a quick fetch) and whether it merges cleanly,
   * the size of its changes, its check, and any touched hook/check files. Null when it has no changes.
   */
  async releasePreview(of: Run, strict = false) {
    const job = this.store.getJob(of.jobId);
    if (!job?.releaseInstructions) return null;
    checkJobHome(job);
    const runs = this.store.itemRuns(of.itemId);
    if (alreadyReleased(runs)) return null;
    const head = await this.itemHead(job, runs.at(-1)!);
    if (!head) return null;
    const target = await this.fetchedBase(job, strict);
    const baseCommit = await git(job.repoPath, ["rev-parse", "--verify", `${target}^{commit}`]);
    const latest = runs.findLast((run) => !NON_WORK_MODES.includes(run.mode))!;
    if (!RELEASE_MODES.includes(latest.mode) && await nothingToMerge(job.repoPath, head.commit, baseCommit)) return null;
    const range = `${baseCommit}...${head.commit}`;
    // Keep NUL delimiters and both sides of renames. A failed diff isn't an empty diff.
    const diff = (format: string) => gitRaw(job.repoPath, ["diff", format, "-z", "-M", range, "--"], 16 * 1024 * 1024);
    const [names, counts, distance] = await Promise.all([
      diff("--name-status"), diff("--numstat"), git(job.repoPath, ["rev-list", "--left-right", "--count", range]),
    ]);
    const [behind, ahead] = distance.split(/\s+/).map(Number) as [number, number];
    const conflicts = behind > 0 && ahead > 0 ? await git(job.repoPath, ["merge-tree", "--write-tree", "--name-only", baseCommit, head.commit]).then(() => false, () => true) : false;
    const stats = parseChangedFiles(names, counts);
    const changedFiles = stats.flatMap(f => f.oldPath ? [f.oldPath, f.path] : [f.path]);
    const hookText = [job.setupCommand, job.checkCommand, job.verifyCommand, job.watchCommand].filter(Boolean).join("\n");
    const touchedHooks = changedFiles.filter(
      (file) => /^(?:\.githooks|\.github\/workflows|\.husky)\//.test(file) || (hookText.length > 0 && hookText.includes(file)),
    );
    const work = runs.filter((run) => !NON_WORK_MODES.includes(run.mode) && !RELEASE_MODES.includes(run.mode)).at(-1);
    return {
      head: head.commit,
      headLabel: head.label,
      base: target.replace("refs/remotes/", ""),
      baseCommit,
      ahead,
      behind,
      conflicts,
      files: stats.length,
      additions: stats.reduce((sum, f) => sum + (f.additions ?? 0), 0),
      deletions: stats.reduce((sum, f) => sum + (f.deletions ?? 0), 0),
      checkCommand: job.checkCommand,
      checkStatus: work?.checkStatus ?? null,
      agent: runs.at(-1)!.agentOverride ? runs.at(-1)!.agent : (launcherFor(job, this.store.getSettings())),
      instructions: job.releaseInstructions,
      verifyCommand: job.verifyCommand,
      ...(touchedHooks.length > 0 ? { touchedHooks } : {}),
    };
  }

  async agentReleasePreview(run: Run) {
    const preview = await this.releasePreview(run, true).catch(error => {
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, "Could not verify the release comparison. Ask the owner to review it.");
    });
    if (!preview || !preview.files || preview.head !== run.headCommit || preview.conflicts || preview.touchedHooks?.length) {
      throw new HttpError(409, "The candidate changed, conflicts or modifies checks. Ask the owner to review it.");
    }
    return preview;
  }

  /** Changes (or resets to `null`, the job's default) the agent/model of a run waiting for approval. */
  setWaitingAgent(runId: number, explicitAgent: string | null): Run | null {
    const run = this.store.getRun(runId);
    if (run?.status !== "awaiting_approval") return null;
    this.store.assertCanStart(run.itemId);
    this.store.assertIndependent(run.itemId);
    const job = this.store.getJob(run.jobId);
    if (!job || job.kind === "command" || run.mode === "command") {
      throw new FollowUpRefusedError("Command jobs don't use an agent");
    }
    const defaultAgent = launcherFor(job, this.store.getSettings());
    const agentOverride = explicitAgent !== null;
    const agent = explicitAgent ?? defaultAgent;
    if (run.agent === agent && Boolean(run.agentOverride) === agentOverride) return run;
    const updated = this.store.updateRun(runId, { agent, agentOverride });
    this.note(runId, agentOverride ? `Agent set to ${agent} for this run` : `Agent reset to job default (${agent})`);
    return updated;
  }

  /** Explicitly re-run this command's original input, not a fresh manual trigger. */
  retryCommand(work: Run, owner: string): Run {
    if (work.mode !== "command" || ACTIVE_STATUSES.includes(work.status) || this.store.getJob(work.jobId)?.kind !== "command") {
      throw new FollowUpRefusedError("Only finished commands can be run again");
    }
    if (this.store.countRuns(work.jobId, WAITING_STATUSES) >= MAX_QUEUED_PER_JOB) throw new QueueFullError("Job queue is full");
    this.store.assertCanStart(work.itemId);
    this.store.assertIndependent(work.itemId);
    const next = this.store.createRetry(work, new Date());
    this.store.updateRun(next.id, { requestedBy: owner });
    this.note(next.id, `Command re-run requested by ${owner} for #${work.id}`);
    this.pump();
    return this.store.getRun(next.id)!;
  }

  /** Queues a run that was waiting for approval; null when the run isn't waiting. */
  approve(runId: number, requestedBy?: string, instructions?: string | null, explicitAgent?: string | null, decision?: AgentDecision): Run | null {
    const run = this.store.getRun(runId);
    if (run?.status !== "awaiting_approval") return null;
    if (decision) {
      if (decision.action !== "approve" || decision.workId !== runId || instructions || explicitAgent !== undefined) {
        throw new HttpError(409, "Approve only the reviewed run without overrides.");
      }
      validateDecision(this.store, decision, run);
    }
    this.store.assertIndependent(run.itemId);
    const job = this.store.getJob(run.jobId);
    this.store.assertCanStart(run.itemId);
    if (!job?.enabled) throw new JobPausedError("Job is paused; resume it to approve its runs");
    // Cancel any read-only proposal pass still running for this item so the approved run starts cleanly.
    for (const sibling of this.store.itemRuns(run.itemId)) {
      if (sibling.mode === "propose" && (sibling.status === "queued" || sibling.status === "running")) {
        this.cancel(sibling.id);
      }
    }
    const note = instructions?.trim() || null;
    const agentPatch =
      explicitAgent !== undefined && job.kind !== "command" && run.mode !== "command"
        ? {
            agent: explicitAgent ?? (launcherFor(job, this.store.getSettings())),
            agentOverride: explicitAgent !== null,
          }
        : {};
    const updated = this.store.updateRun(runId, {
      status: "queued",
      requestedBy: requestedBy ?? null,
      ...(decision && { decision }),
      ...(note ? { instructions: note } : {}),
      ...agentPatch,
    });
    const agentTag = updated.agentOverride ? ` (agent: ${updated.agent})` : "";
    this.note(runId, `${requestedBy ? `Approved by ${requestedBy}` : "Approved"}${agentTag}; queued`);
    this.pump();
    return this.store.getRun(runId);
  }

  /**
   * Queues a read-only triage/proposal run for a waiting agent run, so the owner sees what clicking
   * Start will do before approving. Returns null if the run isn't waiting for approval.
   */
  propose(runId: number, explicitAgent?: string | null, instructions?: string | null): Run | null {
    let run = this.store.getRun(runId);
    if (run?.status !== "awaiting_approval") return null;
    this.store.assertCanStart(run.itemId);
    this.store.assertIndependent(run.itemId);
    const job = this.store.getJob(run.jobId);
    if (!job || job.kind === "command" || run.mode === "command") {
      throw new FollowUpRefusedError("Command jobs don't have an agent to write a proposal");
    }
    const note = instructions?.trim() || null;
    const existing = this.store.itemRuns(run.itemId).find((r) => r.mode === "propose" && (r.status === "queued" || r.status === "running"));
    if (existing) {
      if (!note) return existing;
      this.cancel(existing.id);
    }
    if (explicitAgent !== undefined) {
      run = this.setWaitingAgent(runId, explicitAgent) ?? run;
    }
    const agentOverride = Boolean(run.agentOverride);
    const agent = agentOverride ? run.agent : (launcherFor(job, this.store.getSettings()));
    const proposal = this.store.createProposal(run, agent, "manual", agentOverride, note);
    this.note(run.id, `Preparing read-only proposal as run #${proposal.id} (agent: ${agent}${note ? ", with owner note" : ""})`);
    this.note(proposal.id, `Queued (read-only proposal before approval of run #${run.id}, agent: ${agent}${note ? ", with owner note" : ""})`);
    this.pump();
    return this.store.getRun(proposal.id)!;
  }

  /**
   * Queue a dedicated combined item. Originals remain untouched unless accepted or released.
   */
  batchItems(
    runIds: number[],
    {
      instructions,
      agent: explicitAgent,
      requestedBy,
      sourceChatId,
    }: { instructions?: string | null; agent?: string | null; requestedBy?: string; sourceChatId?: number } = {},
  ): { run: Run; primaryItemId: number; bundledItemIds: number[] } {
    const started = this.store.transaction(() => {
      const entries = runIds.map((id) => {
        const run = this.store.getRun(id);
        if (!run) throw new BatchRefusedError(`Run #${id} not found`);
        this.store.assertIndependent(run.itemId, false);
        this.store.assertCanStart(run.itemId);
        const runs = this.store.itemRuns(run.itemId);
        const work = runs.filter((r) => !NON_WORK_MODES.includes(r.mode)).at(-1);
        if (!work || work.mode !== "change" || work.closedAt || work.status === "canceled" || runs.some((r) => RELEASE_MODES.includes(r.mode))) {
          throw new BatchRefusedError(`Select open change items without release attempts (item #${run.itemId})`);
        }
        if (runs.some((r) => r.status === "running" || r.status === "queued") ||
            (run.id !== runs.at(-1)!.id && !(work.status === "awaiting_approval" && work.id === id))) {
          throw new BatchRefusedError(`Item #${run.itemId} changed or is busy; refresh and select again`);
        }
        return { work, runs };
      });
      const members = entries.map((entry) => entry.work);
      if (members.length < 2 || new Set(members.map((r) => r.itemId)).size !== members.length) {
        throw new BatchRefusedError("Select at least two distinct items (no duplicates)");
      }
      const first = members[0]!;
      if (members.some((r) => r.jobId !== first.jobId)) {
        throw new BatchRefusedError("Use items from one job in the same repository so every member has the same check and release policy");
      }
      const job = this.store.getJob(first.jobId);
      if (!job?.enabled) throw new JobPausedError("Resume this job before combining items");
      if (!members.some((r) => r.status === "awaiting_approval") && this.store.countRuns(job.id, WAITING_STATUSES) >= MAX_QUEUED_PER_JOB) {
        throw new QueueFullError(`Job already has ${MAX_QUEUED_PER_JOB} runs waiting to start`);
      }
      const combined = buildBatchInstructions({
        ownerNote: instructions,
        bundled: entries.map(({ work, runs }) => {
          const prior = runs.findLast((r) => r.summary?.trim() || r.error);
          return {
            itemId: work.itemId, latestRunId: runs.at(-1)!.id, jobName: job.name, payload: work.payload,
            priorNote: prior?.summary?.trim() || prior?.error || null,
            branchWithCommits: runs.findLast((r) => r.branch && (r.commits ?? 0) > 0)?.branch ?? null,
          };
        }),
      });
      const override = explicitAgent === undefined ? (first.agentOverride ? first.agent : null) : explicitAgent;
      const agent = override ?? launcherFor(job, this.store.getSettings());
      const created = this.store.createRun(job.id, "manual", agent, first.payload, "queued", "change", { agentOverride: !!override });
      this.store.linkBatch(created.id, members);
      return this.store.updateRun(created.id, { instructions: combined, requestedBy: requestedBy ?? null, sourceChatId: sourceChatId ?? null });
    });
    const bundledItemIds = this.store.batchFor(started.id)!.members.map((m) => m.itemId);
    this.note(started.id, `Combined items ${bundledItemIds.join(", ")}; manual review required`);
    this.pump();
    return { run: this.store.getRun(started.id)!, primaryItemId: started.id, bundledItemIds };
  }

  decideBatch(id: number, decision: "accepted" | "split", expectedRunId: number) {
    return this.store.transaction(() => {
      const batch = this.store.batchFor(id);
      if (batch?.id !== id || batch.outcome !== "active") throw new BatchRefusedError("Select an active batch");
      const runs = this.store.itemRuns(id);
      const work = runs.findLast((r) => !NON_WORK_MODES.includes(r.mode))!;
      if (runs.at(-1)!.id !== expectedRunId || runs.some((r) => ACTIVE_STATUSES.includes(r.status))) {
        throw new BatchRefusedError("The batch changed or is busy; review its latest result first");
      }
      if (runs.some((r) => RELEASE_MODES.includes(r.mode))) throw new BatchRefusedError("Reconcile this release first; it may already be out");
      if (decision === "accepted" && work.status !== "succeeded") throw new BatchRefusedError("Only successful work can be accepted");
      this.store.settleBatch(batch, work, decision);
      return this.store.batchFor(id)!;
    });
  }

  /**
   * Runs the job's watch command in its repository and starts one run for each item it prints that
   * wasn't seen before. A check already in progress for the job is joined, not repeated.
   */
  watch(job: Job): Promise<WatchResult> {
    const current = this.watching.get(job.id);
    if (current) return current;
    const check = this.checkWatch(job).finally(() => this.watching.delete(job.id));
    this.watching.set(job.id, check);
    return check;
  }

  /**
   * Resolves a clean detached checkout at `job.baseRef` (`origin/<branch>` when fetchable) for running
   * an agent job's `watchCommand`, so switching branches or dirty WIP edits in `job.repoPath` never
   * mutate or break repo-tracked watch scripts. Non-git command jobs run in `job.repoPath`.
   */
  private async withWatchCwd<T>(
    job: Pick<JobInput, "kind" | "repoPath" | "baseRef"> & { id?: number },
    fn: (cwd: string, env: NodeJS.ProcessEnv) => Promise<T>,
  ): Promise<T> {
    if (job.kind !== "agent" || !(await isGitRepo(job.repoPath))) {
      return fn(job.repoPath, this.env);
    }
    const ref = job.baseRef || "HEAD";
    const branch = baseBranch(ref);
    let baseCommit: string | null = null;
    if (await isFetchableBranch(job.repoPath, ref)) {
      const tracking = `refs/remotes/${REMOTE}/${branch}`;
      await git(job.repoPath, ["fetch", "--quiet", "--no-tags", REMOTE, `+refs/heads/${branch}:${tracking}`], 15_000).catch(() => undefined);
      if (await resolvesToCommit(job.repoPath, tracking)) {
        baseCommit = await git(job.repoPath, ["rev-parse", `${tracking}^{commit}`]);
      }
    }
    if (!baseCommit) {
      baseCommit = await git(job.repoPath, ["rev-parse", "--verify", `${ref}^{commit}`]);
    }
    const temporary = job.id === undefined;
    const watchDir = temporary
      ? path.join(this.worktreeDir, `preflight-watch-${randomUUID().slice(0, 8)}`)
      : path.join(this.worktreeDir, `job-${job.id}`, "watch");
    mkdirSync(path.dirname(watchDir), { recursive: true });
    try {
      if (existsSync(path.join(watchDir, ".git"))) {
        const synced = await git(watchDir, ["checkout", "--detach", "--force", baseCommit])
          .then(() => git(watchDir, ["clean", "-fd"]))
          .then(() => true, () => false);
        if (!synced) {
          await git(job.repoPath, ["worktree", "remove", "--force", watchDir]).catch(() => undefined);
          await rm(watchDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      if (!existsSync(path.join(watchDir, ".git"))) {
        if (existsSync(watchDir)) await rm(watchDir, { recursive: true, force: true }).catch(() => undefined);
        await git(job.repoPath, ["worktree", "add", "--detach", watchDir, baseCommit]);
      }
      const watchEnv: NodeJS.ProcessEnv = {
        ...this.env,
        PI_JOBS_REPO: job.repoPath,
        PI_JOBS_BASE_COMMIT: baseCommit,
      };
      return await fn(watchDir, watchEnv);
    } finally {
      if (temporary) {
        await git(job.repoPath, ["worktree", "remove", "--force", watchDir]).catch(() => undefined);
        if (existsSync(watchDir)) await rm(watchDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /** Removes all runner-managed worktrees (kept `item-*` checkouts and reusable `watch` checkout) for a job being deleted. */
  async cleanupJobWorktrees(job: Job): Promise<void> {
    const jobDir = path.join(this.worktreeDir, `job-${job.id}`);
    if (!existsSync(jobDir)) return;
    const isRepo = await isGitRepo(job.repoPath);
    const entries = await readdir(jobDir).catch(() => [] as string[]);
    for (const entry of entries) {
      const subDir = path.join(jobDir, entry);
      if (isRepo) {
        await git(job.repoPath, ["worktree", "remove", "--force", subDir]).catch(() => undefined);
      }
      await rm(subDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (isRepo) {
      await git(job.repoPath, ["worktree", "prune"]).catch(() => undefined);
    }
    await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
  }

  private async checkWatch(job: Job): Promise<WatchResult> {
    const result: WatchResult = { runs: [], seen: 0, error: null };
    if (!job.watchCommand) return { ...result, error: "This job has no watch command" };
    let stderr = "";
    let attempts = 1;
    let durationMs = 0;
    try {
      checkJobHome(job);
      const exec = await this.withWatchCwd(job, (cwd, watchEnv) =>
        executeWatchCommand(job.watchCommand!, cwd, watchEnv, {
          retries: this.watchRetries,
          retryDelayMs: this.watchRetryDelayMs,
        }),
      );
      stderr = exec.stderr;
      attempts = exec.attempts;
      durationMs = exec.durationMs;
      result.attempts = attempts;
      result.durationMs = durationMs;
      if (!exec.ok) {
        result.error = exec.error ?? "The watch command failed";
      } else {
        const parsed = parseWatchOutput(exec.stdout);
        result.error = parsed.error;
        const seen = this.store.seenItems(job.id, parsed.items.map((item) => item.id));
        result.seen = seen.size;
        for (const item of parsed.items) {
          if (seen.has(item.id)) continue;
          const latest = this.store.getJob(job.id);
          if (!latest?.enabled) {
            result.error = "The job was paused during the check; the rest wait for the next one";
            break;
          }
          try {
            // The run and the record of its item are written together, so a crash can't start an item twice.
            const started = this.store.transaction(() => {
              const triggered = this.trigger(latest, "watch", item.payload, { pump: false, announce: false });
              if ("run" in triggered) this.store.recordItem(job.id, item.id, triggered.run.id);
              return triggered;
            });
            if ("run" in started) {
              this.pump();
              result.runs.push(this.store.getRun(started.run.id)!);
            }
          } catch (error) {
            if (!(error instanceof QueueFullError)) throw error;
            // Unrecorded items start runs at a later check, once the queue has room.
            result.error = `${error.message}; the rest wait for the next check`;
            break;
          }
        }
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
    }
    this.writeWatchLog(job.id, {
      error: result.error,
      seen: result.seen,
      startedIds: result.runs.map((r) => r.id),
      attempts,
      durationMs,
      stderr,
    });
    const waiting = result.runs.filter(
      (run) => run.status === "awaiting_approval" && !this.store.itemRuns(run.itemId).some((r) => r.mode === "propose" && (r.status === "queued" || r.status === "running")),
    );
    if (waiting.length > 0) this.emit("awaiting", waiting);
    const before = this.store.getJob(job.id)?.watchError ?? null;
    this.store.setWatchResult(job.id, result.error, {
      seenCount: result.seen,
      startedCount: result.runs.length,
      attempts,
      durationMs,
      stderr: stderr || null,
    });
    if (result.error && !before) this.emit("watchFailed", job, result.error);
    return result;
  }

  private writeWatchLog(
    jobId: number,
    entry: { error: string | null; seen: number; startedIds: number[]; attempts: number; durationMs: number; stderr: string },
  ): void {
    const file = this.watchLogPath(jobId);
    const lines = [
      `[pi-jobs ${new Date().toISOString()}] Watch ${entry.error ? "failed" : "ok"} (${entry.durationMs} ms, attempt ${entry.attempts}, seen ${entry.seen}, started ${entry.startedIds.length ? entry.startedIds.map((id) => `#${id}`).join(", ") : "none"})`,
    ];
    if (entry.error) lines.push(`Error: ${entry.error}`);
    if (entry.stderr.trim()) lines.push("--- stderr ---", entry.stderr.trimEnd());
    lines.push("");
    try {
      // Cap watch log file growth by rotating above 256 KiB.
      if (existsSync(file) && statSync(file).size > 256 * 1024) {
        const tail = readFileSync(file, "utf8").slice(-128 * 1024);
        writeFileSync(file, tail, { mode: 0o600 });
      }
      appendFileSync(file, lines.join("\n"), { mode: 0o600 });
    } catch {
      // Ignore watch log disk errors.
    }
  }

  /** Queues another attempt of a failed run, with backoff, while its job allows more. */
  retry(run: Run): Run | null {
    // A release may have done part of something irreversible: only the owner starts another.
    if (RELEASE_MODES.includes(run.mode)) return null;
    const job = this.store.getJob(run.jobId);
    if (!job?.enabled || run.attempt > job.retries) return null;
    const notBefore = new Date(Date.now() + this.retryDelayMs * 4 ** (run.attempt - 1));
    const next = this.store.createRetry(run, notBefore);
    const attempt = `attempt ${next.attempt} of ${job.retries + 1}`;
    this.note(run.id, `Retrying as run #${next.id} after ${notBefore.toISOString()} (${attempt})`);
    this.note(next.id, `Queued (retry of run #${run.id}, ${attempt}, agent: ${next.agent}); starts after ${notBefore.toISOString()}`);
    return next;
  }

  cancel(runId: number): Run | null {
    const run = this.store.getRun(runId);
    if (!run) return null;
    if (run.status === "awaiting_approval") {
      this.store.assertCanStart(run.itemId);
      this.store.assertIndependent(run.itemId);
      for (const sibling of this.store.itemRuns(run.itemId)) {
        if (sibling.mode === "propose" && (sibling.status === "queued" || sibling.status === "running")) {
          this.cancel(sibling.id);
        }
      }
      this.note(runId, "Dismissed without running");
      return this.finish(runId, { status: "canceled" });
    }
    if (run.status === "queued") {
      this.note(runId, "Canceled before it started");
      return this.finish(runId, { status: "canceled" });
    }
    this.active.get(runId)?.stop("canceled");
    return this.store.getRun(runId);
  }

  drained = false;

  /** Include background checks and watches, not just runs visible in the queue. */
  busyForUpdate(): boolean {
    return this.sweepingReleases || this.active.size + this.executions.size + this.watching.size + this.awaitingWake.size > 0 ||
      this.store.queuedRuns().length > 0;
  }

  /** Re-verification keeps the original finished run status while using its files. */
  jobBusy(jobId: number): boolean {
    // Normal runs are covered by ACTIVE_STATUSES. Their post-finish branch pruning
    // can outlive the finished event, but no longer uses the job checkout.
    return this.watching.has(jobId) || [...this.reverifying.keys()].some((id) => this.active.get(id)?.jobId === jobId);
  }

  isActive(runId: number): boolean {
    return this.active.has(runId);
  }

  /**
   * Starts queued runs while slots are free; retries wait for their time. Items of a job run side by side
   * (each in its own worktree), but one run per item at a time, since its runs share a directory and session.
   * A command runs in its job's directory as it is, and a release pushes to the repository's base branch
   * and deploys from it, so those run one per directory at a time, whichever jobs they belong to: a
   * package job and a release in one repository would otherwise each change what the other is shipping.
   * Nothing but a run a person started (Run now, a message, a release)
   * starts on a machine that just woke until it has stayed awake: a sleeping Mac wakes for seconds at a
   * time, and a run started then is cut off at once.
   */
  pump(): void {
    if (this.stopping) return;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    const { maxConcurrent } = this.store.getSettings();
    const queued = this.store.queuedRuns();
    const settlesIn = queued.length > 0 ? this.wakefulness.settlesIn() : 0;
    let wakeIn = settlesIn > 0 ? settlesIn : Infinity;
    for (const run of queued) {
      const notBefore = run.notBefore ? Date.parse(run.notBefore) : 0;
      if (notBefore > Date.now()) {
        wakeIn = Math.min(wakeIn, notBefore - Date.now());
        continue;
      }
      if (settlesIn > 0 && run.trigger !== "manual") {
        if (!this.held.has(run.id)) {
          this.held.add(run.id);
          if (!run.delayedReason) this.store.updateRun(run.id, { delayedReason: "sleep_settle" });
          this.note(run.id, `Waiting to start until the Mac has stayed awake for ${Math.round(this.wakefulness.settleMs / 1000)} s: it just woke, and asleep it wakes for seconds at a time`);
        }
        continue;
      }
      const blocker = this.blocker(run);
      if (blocker) {
        if (!run.delayedReason) this.store.updateRun(run.id, { delayedReason: blocker.reason });
        if (blocker.reason === "directory" && blocker.runId !== null && this.waitingOn.get(run.id) !== blocker.runId) {
          this.waitingOn.set(run.id, blocker.runId);
          const other = this.store.getRun(blocker.runId);
          const otherJob = other && other.jobId !== run.jobId ? this.store.getJob(other.jobId) : null;
          this.note(run.id, `Waiting for run #${blocker.runId}${otherJob ? ` of "${otherJob.name}"` : ""} to finish: commands and releases run one at a time in a directory`);
        }
        continue;
      }
      if (this.active.size >= maxConcurrent) {
        if (!run.delayedReason) this.store.updateRun(run.id, { delayedReason: "slot" });
        continue;
      }
      this.start(run);
    }
    if (wakeIn !== Infinity) {
      // Re-check at least every minute: timers don't advance while the Mac sleeps, but the clock does.
      this.wakeTimer = setTimeout(() => this.pump(), Math.min(wakeIn, 60_000));
      this.wakeTimer.unref();
    }
  }

  /** Stops every running agent and waits (bounded) for their runs to wind down. */
  async shutdown(): Promise<void> {
    // Queued runs stay queued for the next start instead of starting mid-shutdown.
    this.stopping = true;
    this.wakefulness.stop();
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    for (const active of this.active.values()) active.stop("interrupted");
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(this.executions),
      new Promise((resolve) => (timer = setTimeout(resolve, this.killGraceMs + 5_000))),
    ]);
    clearTimeout(timer);
  }

  private start(queued: Run): void {
    // The job's agent when the run starts, not when it was queued or waited for approval (unless an
    // explicit per-run agent override was chosen): changing the job's agent or the default applies to
    // runs that haven't started. A release script runs no agent.
    let run = queued;
    const job = this.store.getJob(run.jobId);
    const agent = launcherFor(job, this.store.getSettings());
    if (job && !run.agentOverride && run.mode !== "command" && agent !== run.agent) {
      this.note(run.id, `Agent: ${agent} (the job's agent now; it was ${run.agent} when queued)`);
      run = this.store.updateRun(run.id, { agent });
    }
    const active: ActiveRun = {
      jobId: run.jobId,
      itemId: run.itemId,
      mode: run.mode,
      dir: job && inDirectory(run.mode) ? directoryKey(job.repoPath) : null,
      token: randomUUID(),
      child: null,
      killTimer: null,
      stopReason: null,
      stop: (reason) => {
        if (active.stopReason) return;
        active.stopReason = reason;
        if (active.child) terminate(active, this.killGraceMs);
      },
    };
    this.waitingOn.delete(run.id);
    this.active.set(run.id, active);
    const flowSnapshot = job?.kind === "agent" && run.mode === "change" ? (job.flow ?? null) : null;
    run = this.store.updateRun(run.id, { status: "running", startedAt: new Date().toISOString(), flowSnapshot });
    const execution = this.execute(run, active).finally(() => {
      // Unless a check of the run it just finished as (`reverify`) already holds its place.
      if (this.active.get(run.id) === active) this.active.delete(run.id);
      this.executions.delete(execution);
      this.pump();
      this.emit("settled", run.id);
    });
    this.executions.add(execution);
  }

  private async execute(run: Run, active: ActiveRun): Promise<void> {
    const job = this.store.getJob(run.jobId);
    if (!job) {
      this.finish(run.id, { status: "failed", error: "Job was deleted", failureKind: "config" });
      return;
    }
    if (run.decision) {
      try { validateDecision(this.store, run.decision, run); }
      catch (error) {
        this.finish(run.id, { status: "failed", error: (error as Error).message, failureKind: "config" });
        return;
      }
    }
    if (run.mode === "release" && run.requestedBy === "autoRelease" && !this.canAutoRelease(job, run.itemId)) {
      this.finish(run.id, { status: "failed", error: "Automatic release no longer authorised; review manually", failureKind: "config" });
      return;
    }
    if (job.kind === "command" && run.mode === "change") {
      if (!run.baseCommit) {
        this.finish(run.id, { status: "failed", error: "Review the repair plan again before starting" });
        return;
      }
      job.baseRef = run.baseCommit;
    }
    const started = Date.now();
    // The limit is on time awake: a run that sleeps with the Mac hasn't used its time.
    let timeoutError: string | null = null;
    let totalAwakeMs = 0;
    const timer = awakeTimeout(() => {
      const clock = Math.round((Date.now() - started) / 60_000);
      timeoutError = `Timed out after ${job.timeoutMinutes} min${clock > job.timeoutMinutes ? ` awake (${clock} min on the clock)` : ""}`;
      this.note(run.id, `${timeoutError}; stopping`);
      active.stop("timed_out");
    }, job.timeoutMinutes * 60_000);

    const phases: RunPhase[] = [];
    const logSize = () => {
      try {
        return statSync(this.logPath(run.id)).size;
      } catch {
        return 0;
      }
    };
    const beginPhase = (name: PhaseName): RunPhase => {
      const phase: RunPhase = {
        name,
        status: "running",
        startedAt: new Date().toISOString(),
        finishedAt: null,
        exitCode: null,
        logStart: logSize(),
        logEnd: null,
        error: null,
      };
      phases.push(phase);
      this.store.updateRun(run.id, { phases });
      return phase;
    };
    const endPhase = (phase: RunPhase, status: PhaseStatus, exitCode: number | null = null, error: string | null = null) => {
      phase.status = status;
      phase.finishedAt = new Date().toISOString();
      phase.exitCode = exitCode;
      phase.logEnd = logSize();
      phase.error = error;
      this.store.updateRun(run.id, { phases });
    };

    const finishWithAwake = (patch: Parameters<Store["updateRun"]>[1], retryable = false) => {
      totalAwakeMs += Math.round(timer.elapsedAwakeMs());
      timer.clear();
      return this.finish(run.id, { ...patch, phases, awakeMs: totalAwakeMs }, retryable);
    };

    let worktree: string | null = null;
    let branch: string | null = null;
    let baseCommit: string | null = null;
    let resultFile: string | null = null;
    // A command may have no Git repository. Diagnose its log in a disposable directory.
    const scratch = job.kind === "command" && run.mode === "ask";
    const tracker = new LiveTracker("prepare", run.mode === "command" ? "Starting command…" : "Preparing workspace…");
    this.live.set(run.id, tracker);
    let workspace: ReturnType<typeof prepareWorkspace> = null;
    try {
      checkJobHome(job);
      workspace = prepareWorkspace(this.store, path.dirname(this.logDir), job, run);
      if (run.mode === "command") {
        await this.executeCommand(job, run, active, tracker, workspace, () => timeoutError, () => Math.round(timer.elapsedAwakeMs()));
        return;
      }
      const ask = run.mode === "ask";
      const propose = run.mode === "propose";
      const readOnly = ask || propose;
      const release = run.mode === "release";
      // Never checkpoint a failed attempt's uncommitted files just to answer a question.
      const itemDir = path.join(this.worktreeDir, `job-${job.id}`, `item-${run.itemId}`);
      const dir = readOnly && existsSync(itemDir) ? `${itemDir}-inspect-${run.id}` : itemDir;
      if (!readOnly) await this.freeWorktree(job, run.id, dir);
      // Before making a checkout: a run whose agent is gone fails at once.
      const command = await this.agentCommand(run.agent);
      if (job.profile) {
        if (supportsSessions(command) && selectsSession(command)) throw new AgentMissingError("Choose a launcher without session selection flags");
        run = this.store.updateRun(run.id, {
          profileSnapshot: { ...job.profile, jobUpdatedAt: job.updatedAt, runtime: executionScope(job.profile, command, job.repoPath) },
        });
      }
      const previous = run.followUpOf === null || propose ? null : await this.previousRun(run.followUpOf);
      const head = previous ? await this.itemHead(job, previous.run) : null;
      const base = scratch ? { commit: "", label: "command log" } : head ??
        (job.kind === "command" ? { commit: job.baseRef, label: "command checkout" } : await this.resolveBase(job, run.id));
      baseCommit = base.commit;
      // Reusing a kept worktree can checkpoint new changes. Never release an unreviewed head.
      if (run.decision) validateDecision(this.store, run.decision, run, baseCommit);
      mkdirSync(path.dirname(dir), { recursive: true });
      worktree = scratch ? mkdtempSync(path.join(path.dirname(dir), "diagnose-")) : dir;
      if (scratch) {
        this.note(run.id, "Diagnosing command output in a temporary folder");
      } else if (readOnly) {
        await git(job.repoPath, ["worktree", "add", "--detach", worktree, baseCommit]);
        this.store.updateRun(run.id, { worktree, baseCommit });
        this.note(run.id, `Checkout ${worktree} (discarded after) at ${base.label} (${baseCommit.slice(0, 12)})`);
      } else {
        branch = `pi-jobs/${slugify(job.name)}/run-${run.id}`;
        await git(job.repoPath, ["worktree", "add", "-b", branch, worktree, baseCommit]);
        this.store.updateRun(run.id, { branch, worktree, baseCommit });
        this.note(run.id, `Worktree ${worktree} on ${branch} from ${base.label} (${baseCommit.slice(0, 12)})`);
      }
      if (!readOnly) await this.ensureGitExclude(job.repoPath, ".pi-jobs-result.json");
      resultFile = path.join(worktree, ".pi-jobs-result.json");

      // Optional worktree bootstrap (`setupCommand`) runs before the agent so dependencies are ready cleanly.
      if (job.setupCommand && !readOnly && !active.stopReason) {
        if (run.decision) validateDecision(this.store, run.decision, run, baseCommit);
        this.note(run.id, `Running setup: ${job.setupCommand}`);
        tracker.setPhase("setup", "Running setup…", "terminal");
        const setupPhase = beginPhase("setup");
        const setupCode = await this.runProcess(run.id, active, ["/bin/sh", "-c", job.setupCommand], worktree, {}, { tracker });
        const setupOut = this.slicePhaseText(run.id, setupPhase.logStart, logSize());
        if (setupCode !== 0 || active.stopReason) {
          const setupReason = extractFailureReason(setupOut);
          const setupErr =
            active.stopReason === "interrupted"
              ? INTERRUPTED
              : active.stopReason === "timed_out"
                ? timeoutError
                : `The setup command failed${setupReason ? `: ${setupReason}` : ""}`;
          endPhase(setupPhase, active.stopReason === "timed_out" ? "timed_out" : active.stopReason === "canceled" ? "canceled" : "failed", setupCode, setupErr);
          this.note(run.id, `Setup failed${setupCode === null ? "" : ` (code ${setupCode})`}; kept the worktree for inspection: ${worktree}`);
          finishWithAwake(
            {
              status: runStatus(active.stopReason, false),
              branch,
              worktree,
              baseCommit,
              headCommit: baseCommit,
              commits: 0,
              exitCode: setupCode,
              failureKind: "config",
              error: setupErr,
            },
            false,
          );
          return;
        }
        endPhase(setupPhase, "succeeded", 0);
        this.note(run.id, "Setup passed (code 0)");
      }

      // The verify command runs from the base branch as it was before the release, so the item's own
      // changes (or a release that went wrong) can't change how its release is checked.
      const trusted = !release ? null : run.decision ? await this.delegatedTarget(job, run.decision) : (await this.resolveBase(job, run.id)).commit;

      let exitCode: number | null = null;
      let structuredResult: StructuredRunResult | null = null;
      let agentPhase: RunPhase | null = null;
      const flowSnapshot = job.kind === "agent" && run.mode === "change" ? (run.flowSnapshot ?? null) : null;
      const localFix = release && run.decision?.profile === MANAGER && Boolean(run.decision.fixDigest);
      if (localFix && !active.stopReason) {
        // No coding agent, job instructions or model-generated command runs with release authority.
        const decision = run.decision!;
        const target = this.fixReleases.target(job);
        const work = this.store.getRun(decision.workId);
        if (!work || !target) throw new Error("The local release grant was removed.");
        const fix = await fixReview(job, work, target);
        if (fix.digest !== decision.fixDigest || fix.head !== baseCommit || fix.base !== trusted) throw new Error("The reviewed fix changed.");
        const authorize = () => {
          if (active.stopReason || this.stopping || this.drained || !this.fixReleases.target(job)) throw new Error("Automatic deployment stopped.");
          validateDecision(this.store, decision, run, fix.head);
        };
        tracker.setPhase("push", "Deploying the checked fix…", "terminal");
        const phase = beginPhase("push");
        try {
          await deployFix(target, fix.base, fix.head, worktree, authorize,
            argv => this.runProcess(run.id, active, argv, worktree!, { SERVER_CI_RUNNER: target.runner }, { tracker }));
          endPhase(phase, "succeeded", 0);
        } catch (e) {
          endPhase(phase, "failed", 1, (e as Error).message);
          throw e;
        }
        exitCode = 0;
        structuredResult = { released: true, summary: "Deployed the checked fix and confirmed the live revision and health." };
        this.store.updateRun(run.id, { exitCode, structuredResult });
      } else if (!active.stopReason && resultFile) {
        rmSync(resultFile, { force: true });
        const session = this.sessionFor(run, command, scratch || dir !== itemDir);
        if (session.id && !scratch && dir === itemDir) this.store.updateRun(run.id, { sessionId: session.id });
        const earlierProposal =
          !readOnly && run.followUpOf === null
            ? this.store
                .itemRuns(run.itemId)
                .filter((r) => r.mode === "propose" && r.status === "succeeded" && r.summary)
                .at(-1)?.summary ?? null
            : null;
        const actor = this.profileActor(job, run);
        const prompt = profileBrief(this.store.db, job.profile) + (actor ? agentBrief(this.store, actor) : "") + buildPrompt({ ...job, flow: flowSnapshot }, run, branch, baseCommit, previous, {
          baseLabel: base.label,
          outcomes: outcomeContext(this.store, [run.itemId]),
          commandRepair: scratch && !!(await repairBase(job, this.store.itemRuns(run.itemId))),
          resumed: session.resumed,
          proposal: earlierProposal,
          history: [
            ...this.store.handoffReports(run.itemId).map((r) => ({ time: r.createdAt, piReport: r.message })),
            ...this.store.itemRuns(run.itemId)
              .filter((r) => r.id !== run.id && r.finishedAt && (r.mode === "ask" || r.mode === "propose" || r.mode === "command" || readOnly))
              .map((r) => ({ time: r.finishedAt!, run: r.id, message: r.instructions, report: r.summary, error: r.error })),
          ].sort((a, b) => a.time.localeCompare(b.time)).map((r) => JSON.stringify(r)).join("\n").slice(-MAX_PREVIOUS_OUTPUT),
          alsoOpen: run.followUpOf === null || propose ? this.alsoOpen(run) : [],
        });
        const sessionArgv = withSession(buildArgv(command, workspace?.context ? prompt + "\n\n" + workspace.context : prompt), session.id);
        const { argv, protocol } = withLiveStream(sessionArgv);
        const extraEnv: Record<string, string> = {
          ...workspace?.env,
          PI_JOBS_RESULT_FILE: resultFile,
          ...(job.checkCommand ? { PI_JOBS_CHECK_COMMAND: job.checkCommand } : {}),
          ...(job.setupCommand ? { PI_JOBS_SETUP_COMMAND: job.setupCommand } : {}),
          ...(release ? releaseEnv(job, run, baseCommit, head?.branch ?? null) : {}),
        };
        this.note(run.id, `Starting ${run.agent}: ${command}${session.id ? ` (${session.resumed ? "resuming" : "new"} session ${session.id})` : ""}`);
        tracker.setPhase(
          "agent",
          release ? "Releasing…" : propose ? "Reviewing item…" : "Starting agent…",
          protocol === "text" ? "terminal" : "markdown",
        );
        agentPhase = beginPhase("agent");
        if (run.decision) {
          const actual = release ? await git(worktree, ["rev-parse", "HEAD"]) : baseCommit;
          if (release && await git(worktree, ["status", "--porcelain", "--untracked-files=no"])) {
            throw new HttpError(409, "Release setup changed tracked files. Review the candidate again.");
          }
          validateDecision(this.store, run.decision, run, actual);
        }
        // No scoped token in setup, command jobs, checks, verification, asks or proposals.
        const lease = actor && this.agentSessions.issue(actor, () => !active.stopReason);
        try {
          if (lease) Object.assign(extraEnv, lease.env, {
            PATH: [fileURLToPath(new URL("../bin", import.meta.url)), this.env.PATH].filter(Boolean).join(path.delimiter),
          });
          exitCode = await this.runProcess(run.id, active, argv, worktree, extraEnv, { protocol, tracker });
        } finally { lease?.close(); }
        endPhase(
          agentPhase,
          active.stopReason === "timed_out"
            ? "timed_out"
            : active.stopReason === "canceled"
              ? "canceled"
              : exitCode === 0
                ? "succeeded"
                : "failed",
          exitCode,
        );
        if (existsSync(resultFile)) {
          try {
            structuredResult = parseStructuredResult(readFileSync(resultFile, "utf8"), flowSnapshot);
          } catch {
            structuredResult = null;
          }
          rmSync(resultFile, { force: true });
        }
        this.store.updateRun(run.id, { exitCode, structuredResult });
        if (!active.stopReason && exitCode === 0) workspace?.publish(true);
        this.note(run.id, `Agent exited with ${exitCode === null ? "a signal" : `code ${exitCode}`}`);
      }

      const agentPhaseText = agentPhase ? this.slicePhaseText(run.id, agentPhase.logStart, agentPhase.logEnd ?? logSize()) : this.readSummary(run.id);
      const summaryText = structuredResult?.summary ?? (agentPhaseText.length > MAX_SUMMARY ? agentPhaseText.slice(-MAX_SUMMARY) : agentPhaseText);
      if (!readOnly && summaryText) {
        // Persist the agent's report before check/verify/push so the UI can show it immediately while remaining phases run.
        this.store.updateRun(run.id, { summary: summaryText });
      }

      if (readOnly) {
        if (scratch) rmSync(worktree, { recursive: true, force: true });
        else await this.removeWorktree(job, worktree);
        const status: RunStatus = runStatus(active.stopReason, exitCode === 0);
        this.note(run.id, propose ? "Removed the checkout; a proposal keeps no changes" : "Removed the checkout; a question keeps no changes");
        const failureReason = status === "failed" ? (extractFailureReason(summaryText) ?? (exitCode ? `The agent exited with code ${exitCode}` : null)) : null;
        const failureKind: FailureKind | null =
          status === "failed" || status === "timed_out"
            ? classifyFailureKind({ output: summaryText, error: timeoutError ?? failureReason, exitCode, timedOut: status === "timed_out" })
            : null;
        const retryable =
          !propose &&
          active.stopReason !== "canceled" &&
          (status === "timed_out" || status === "failed") &&
          failureKind !== null &&
          !NON_RETRYABLE_FAILURES.includes(failureKind);
        if ((status === "failed" || status === "timed_out") && !propose && !retryable && failureKind) {
          this.note(run.id, `Not retrying (${failureKind} failure requires attention)`);
        }
        finishWithAwake(
          {
            status,
            summary: summaryText,
            structuredResult,
            failureKind,
            worktree: null,
            headCommit: scratch ? null : baseCommit,
            commits: 0,
            error: active.stopReason === "interrupted" ? INTERRUPTED : active.stopReason === "timed_out" ? timeoutError : failureReason,
          },
          retryable,
        );
        if (propose && status !== "canceled" && run.followUpOf !== null) {
          const parent = this.store.getRun(run.followUpOf);
          if (parent?.status === "awaiting_approval") this.emit("awaiting", [parent]);
        }
        return;
      }

      // Checkpoint the agent's uncommitted changes to the branch BEFORE running `checkCommand`, so:
      // (1) a hung or failing check never loses completed agent work,
      // (2) pre-push / git-diff check hooks inspect the committed branch cleanly, and
      // (3) caches or build outputs generated by `checkCommand` itself never get swept into `git add -A`.
      tracker.setPhase("checkpoint", "Committing changes…", "terminal");
      const checkpointPhase = beginPhase("checkpoint");
      const committed = localFix ? { headCommit: baseCommit, commits: 0 } : await this.commitChanges(job, run, worktree, baseCommit);
      const { headCommit } = committed;
      endPhase(checkpointPhase, "succeeded", 0);
      if (run.decision?.profile === MANAGER && committed.commits > 0) {
        const paths = (await gitRaw(job.repoPath, ["diff", "--name-only", "--no-renames", "-z", baseCommit, headCommit!, "--"], 16 * 1024 * 1024)).split("\0");
        const commands = [job.setupCommand, job.checkCommand, job.verifyCommand, job.watchCommand].join("\n");
        if (paths.some(file => file && (commands.includes(file) || /^(?:\.githooks|\.github\/workflows|\.husky)\//.test(file)))) {
          throw new HttpError(409, "Changes to checks or hooks need owner review. Nothing was pushed.");
        }
      }

      // The agent phase is complete: stop its timer and give `checkCommand` its own independent budget.
      totalAwakeMs += Math.round(timer.elapsedAwakeMs());
      timer.clear();

      let checkStatus: Run["checkStatus"] = null;
      let checkOutput = "";
      let checkTimedOutError: string | null = null;
      // A release runs the repository's own tests and may already have pushed: a check after it would decide nothing.
      // Nor would one after a run that changed nothing (it answered a question, say): its code was checked before.
      if (job.checkCommand && !release && exitCode === 0 && !active.stopReason) {
        if (committed.commits > 0) {
          const checkCommand = job.checkCommand;
          const runCheck = async () => {
            checkTimedOutError = null;
            this.note(run.id, `Running check: ${checkCommand}`);
            tracker.setPhase("check", "Running check…", "terminal");
            const checkPhase = beginPhase("check");
            const checkLimitMinutes = job.checkTimeoutMinutes ?? Math.min(job.timeoutMinutes, DEFAULT_MAX_CHECK_MINUTES);
            const checkBudgetMs = this.checkTimeoutOverrideMs ?? checkLimitMinutes * 60_000;
            let checkTimedOut = false;
            const checkTimer = awakeTimeout(() => {
              checkTimedOut = true;
              checkTimedOutError = `The check command timed out after ${checkLimitMinutes} min`;
              this.note(run.id, `${checkTimedOutError}; stopping check`);
              if (active.child) terminate(active, this.killGraceMs);
            }, checkBudgetMs);
            let checkCode: number | null = null;
            try {
              checkCode = await this.runProcess(run.id, active, ["/bin/sh", "-c", checkCommand], worktree!, {}, { tracker });
            } finally {
              totalAwakeMs += Math.round(checkTimer.elapsedAwakeMs());
              checkTimer.clear();
            }
            const output = this.stripNotes(readFileSync(this.logPath(run.id)).subarray(checkPhase.logStart).toString("utf8"));
            checkOutput = output.slice(-MAX_SUMMARY);
            checkStatus = !checkTimedOut && checkCode === 0 ? "passed" : "failed";
            endPhase(
              checkPhase,
              active.stopReason === "canceled" ? "canceled" : checkTimedOut ? "timed_out" : checkStatus === "passed" ? "succeeded" : "failed",
              checkCode,
              checkTimedOut ? checkTimedOutError : null,
            );
            this.note(run.id, `Check ${checkStatus}${checkTimedOut ? " (timed out)" : checkCode === null ? "" : ` (code ${checkCode})`}`);
            return checkStatus === "failed" && !active.stopReason && onlyTimedOut(output, checkTimedOut);
          };
          // Tests that only ran out of time may pass once the Mac is less busy, so the same commit is
          // checked once more. Any other failure stops here: it needs a fix, not another try.
          if (await runCheck()) {
            this.note(run.id, `Only timeouts failed; checking the same commit once more in ${Math.round(this.checkRetryDelayMs / 1000)} s`);
            tracker.setPhase("check", "Waiting to check again…", "terminal");
            const due = Date.now() + this.checkRetryDelayMs;
            while (!active.stopReason && Date.now() < due) await delay(Math.min(250, this.checkRetryDelayMs));
            const unchanged =
              (await git(worktree, ["rev-parse", "HEAD"])) === headCommit &&
              (await git(worktree, ["status", "--porcelain", "--untracked-files=no"])) === "";
            if (!active.stopReason && unchanged) await runCheck();
            else if (!active.stopReason) this.note(run.id, "The check changed tracked files, so it isn't run again");
          }
        } else {
          this.note(run.id, "No changes; skipped the check");
        }
      }

      // A release is checked, not taken on the agent's word (agents often exit 0 after stopping at a failed
      // step): its report mustn't say "Not released", the item's result must be on the base branch on
      // origin, and the job's verify command must pass. An agent that says it didn't release may still
      // have pushed (it stopped at a later step), so git and the verify command are asked then too: the
      // run fails either way, but its error says how far the release got, and a release that is out can
      // be checked again later without releasing again.
      let releaseError: string | null = null;
      let releaseEvidence: Run["releaseEvidence"] = null;
      let leftToShip: string[] = [];
      if (release && exitCode === 0 && !active.stopReason) {
        const declined = releaseOutcome(summaryText, structuredResult);
        const notOut = await this.releasedCheck(job, run.id, baseCommit);
        releaseError = declined ?? notOut;
        if (!notOut) {
          const verifyPhase = job.verifyCommand && !active.stopReason ? beginPhase("verify") : null;
          if (verifyPhase) tracker.setPhase("verify", "Running verify command…", "terminal");
          const verified = verifyPhase ? await this.verify(job, run, active, trusted!, releaseEnv(job, run, headCommit, branch), tracker) : null;
          const verifyError = verified?.error ?? null;
          if (verifyPhase) endPhase(verifyPhase, verifyError ? "failed" : "succeeded", verifyError ? 1 : 0, verifyError);
          if (!job.verifyCommand) releaseEvidence = "base";
          else if (verified && !verifyError) releaseEvidence = "verified";
          leftToShip = mergeStillToShip(structuredResult?.stillToShip ?? stillToShip(summaryText), verified?.stillToShip ?? []);
          if (declined) {
            const on = `Its result is on ${baseBranch(job.baseRef)}`;
            releaseError = `${declined.replace(/[.\s]+$/, "")}. ${
              verifyError ? `${on}; ${lowerFirst(verifyError)}` : verified ? `${on} and the verify command passes: check what it left undone` : `${on}: it may have gone out`
            }`;
          } else {
            releaseError = verifyError;
          }
        }
      } else if (release && active.stopReason === "timed_out" && (await this.releasedCheck(job, run.id, baseCommit)) === null) {
        // Cut off by its timeout after its result went out: the owner must check before releasing again.
        releaseError = `It timed out, but the item's result is on ${baseBranch(job.baseRef)}: it may have gone out. Check it before releasing again`;
      }
      // What a release leaves unreleased: commits not on the base branch it pushed to (a rebase there brings in others' commits).
      const commits = release ? await this.unreleasedCommits(job, worktree, baseCommit) : committed.commits;
      let status: RunStatus = runStatus(active.stopReason, exitCode === 0 && checkStatus !== "failed" && !releaseError);

      let pushedTo: string | null = null;
      let pushError: string | null = null;
      if (status === "succeeded" && commits > 0 && job.pushBranch && !release) {
        if (run.decision?.profile === MANAGER) validateDecision(this.store, run.decision, run);
        tracker.setPhase("push", `Pushing ${branch} to ${REMOTE}…`, "terminal");
        const pushPhase = beginPhase("push");
        try {
          await git(job.repoPath, ["push", "--quiet", REMOTE, `refs/heads/${branch}:refs/heads/${branch}`], NETWORK_TIMEOUT_MS);
          pushedTo = REMOTE;
          endPhase(pushPhase, "succeeded", 0);
          this.note(run.id, `Pushed ${branch} to ${REMOTE}`);
        } catch (error) {
          pushError = `Could not push ${branch} to ${REMOTE}: ${(error as Error).message}`;
          endPhase(pushPhase, "failed", 1, pushError);
          this.note(run.id, pushError);
          status = "failed";
        }
      }

      if (status === "succeeded") {
        await this.removeWorktree(job, worktree);
        worktree = null;
        if (commits === 0 && branch) {
          await git(job.repoPath, ["branch", "-D", branch]);
          branch = null;
          this.note(
            run.id,
            release ? `Everything it committed is on ${job.baseRef}; removed the worktree and branch` : "No changes; removed the worktree and branch",
          );
        } else {
          this.note(run.id, `${commits} commit(s) on ${branch}; removed the worktree`);
        }
      } else {
        this.note(run.id, `Kept the worktree for inspection: ${worktree}`);
      }

      // The owner's message goes to the agent as is, and the agent decides whether it asks or asks for changes.
      // A follow-up that changed nothing and gave no verdict (or structured verdict "answered") answered a question.
      const structuredVerdict = structuredResult?.verdict;
      const answered =
        run.mode === "change" &&
        run.followUpOf !== null &&
        status === "succeeded" &&
        commits === 0 &&
        (structuredVerdict === "answered" || (structuredVerdict === undefined && explicitVerdict(summaryText) === null));
      if (answered) this.note(run.id, "It changed nothing: kept as an answer");

      const checkReason = checkStatus === "failed" ? extractFailureReason(this.stripNotes(checkOutput)) : null;
      const agentFailure =
        status === "failed" && !pushError && !releaseError
          ? checkStatus === "failed"
            ? checkTimedOutError
              ? `${checkTimedOutError}${checkReason ? `: ${checkReason}` : ""}`
              : `The check command failed${checkReason ? `: ${checkReason}` : ""}`
            : extractFailureReason(summaryText) ?? (exitCode !== null && exitCode !== 0 ? `The agent exited with code ${exitCode}` : null)
          : null;
      const finalError = active.stopReason === "interrupted" ? INTERRUPTED : (pushError ?? releaseError ?? (status === "timed_out" ? timeoutError : agentFailure));
      const failureKind: FailureKind | null =
        status === "failed" || status === "timed_out"
          ? classifyFailureKind({
              output: summaryText,
              error: finalError,
              exitCode,
              checkFailed: checkStatus === "failed",
              pushFailed: pushError !== null,
              release,
              timedOut: status === "timed_out",
            })
          : null;
      // Auth, config, check, push and release failures never retry from scratch: either human login/config is needed,
      // or the agent already committed its work on the branch and starting over would throw it away.
      const retryable =
        !release && job.kind !== "command" &&
        active.stopReason !== "canceled" &&
        (status === "timed_out" || status === "failed") &&
        failureKind !== null &&
        !NON_RETRYABLE_FAILURES.includes(failureKind);
      if ((status === "failed" || status === "timed_out") && !retryable && failureKind && !release && active.stopReason !== "canceled") {
        this.note(run.id, `Not retrying (${failureKind} failure; completed work or config needs direct resolution)`);
      }

      const finished = finishWithAwake(
        {
          status,
          summary: summaryText,
          structuredResult,
          failureKind,
          branch,
          worktree,
          headCommit,
          commits,
          checkStatus,
          ...(checkStatus === "passed" && checkedAgain({ phases }) && { autoReleaseNote: "The check timed out at first and passed on the second try" }),
          pushedTo,
          stillToShip: status === "succeeded" && leftToShip.length > 0 ? leftToShip.join("\n") : null,
          releaseEvidence: status === "succeeded" ? releaseEvidence : null,
          error: finalError,
          ...(answered && { mode: "ask" as const }),
        },
        retryable,
      );
      if (finished.status === "succeeded" && finished.mode === "change" && (finished.commits ?? 0) > 0) await this.autoRelease(job, finished);
      if (finished.status === "succeeded" && release) {
        await this.pruneItemBranches(job, finished);
        this.reverifyPartialForRepo(job.repoPath, finished.id);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.note(run.id, `Error: ${message}`);
      // A read-only checkout is never worth keeping.
      if (NON_WORK_MODES.includes(run.mode) && worktree) {
        if (scratch) rmSync(worktree, { recursive: true, force: true });
        else await this.removeWorktree(job, worktree).catch(() => undefined);
        worktree = null;
      }
      const isConfigErr = error instanceof AgentMissingError || error instanceof WorkspaceRunError || error instanceof HttpError;
      const failureKind = classifyFailureKind({ error: message, release: run.mode === "release", configError: isConfigErr });
      finishWithAwake(
        { status: "failed", failureKind, error: message.split("\n")[0] ?? message, branch, worktree, baseCommit },
        active.stopReason !== "canceled" && job.kind !== "command" && run.mode !== "release" && run.mode !== "propose" && !NON_RETRYABLE_FAILURES.includes(failureKind),
      );
      if (run.mode === "propose" && active.stopReason !== "canceled" && run.followUpOf !== null) {
        const parent = this.store.getRun(run.followUpOf);
        if (parent?.status === "awaiting_approval") this.emit("awaiting", [parent]);
      }
    } finally {
      this.live.delete(run.id);
      if (resultFile) rmSync(resultFile, { force: true });
      timer.clear();
      try {
        workspace?.cleanup();
      } catch {
        this.note(run.id, "Could not remove report staging directory");
      }
    }
  }

  /**
   * A command job's run: its shell command in the job's directory, as is (no checkout, branch or
   * commit), with the payload in PI_JOBS_PAYLOAD. A failure or timeout is retried like an agent's.
   */
  private async executeCommand(
    job: Job,
    run: Run,
    active: ActiveRun,
    tracker: LiveTracker,
    workspace: ReturnType<typeof prepareWorkspace>,
    getTimeoutError: () => string | null,
    getAwakeMs: () => number,
  ): Promise<void> {
    let exitCode: number | null = null;
    if (!job.command) throw new Error("This job has no command");
    if (!existsSync(job.repoPath)) throw new Error(`The directory ${job.repoPath} doesn't exist`);
    if (!active.stopReason) {
      this.note(run.id, `Starting command in ${job.repoPath}: ${job.command}`);
      tracker.setPhase("command", "Running command…", "terminal");
      const env: Record<string, string> = { ...workspace?.env, PI_JOBS_TRIGGER: run.trigger, PI_JOBS_ATTEMPT: String(run.attempt) };
      // A payload too big for the environment (macOS caps arguments plus environment near 1 MB) goes in a file.
      if (run.payload && Buffer.byteLength(run.payload) <= MAX_PAYLOAD_ENV) env.PI_JOBS_PAYLOAD = run.payload.replaceAll("\0", "");
      else if (run.payload) {
        const file = path.join(this.logDir, `${run.id}.payload`);
        writeFileSync(file, run.payload, { mode: 0o600 });
        env.PI_JOBS_PAYLOAD_FILE = file;
      }
      // The directory is shared, unlike a worktree: never sweep processes by working directory.
      exitCode = await this.runProcess(run.id, active, ["/bin/sh", "-c", job.command], job.repoPath, env, { sweepCwd: false, tracker });
      this.store.updateRun(run.id, { exitCode });
      if (!active.stopReason) workspace?.publish(exitCode === 0);
      this.note(run.id, `Command exited with ${exitCode === null ? "a signal" : `code ${exitCode}`}`);
    }
    const summaryText = this.readSummary(run.id);
    const status = runStatus(active.stopReason, exitCode === 0);
    const reason = status === "failed" ? extractFailureReason(summaryText) : null;
    const error =
      active.stopReason === "interrupted"
        ? INTERRUPTED
        : status === "timed_out"
          ? getTimeoutError()
          : status === "failed"
            ? reason
              ? `The command exited with ${exitCode === null ? "a signal" : `code ${exitCode}`}: ${reason}`
              : `The command exited with ${exitCode === null ? "a signal" : `code ${exitCode}`}`
            : null;
    const failureKind: FailureKind | null =
      status === "failed" || status === "timed_out"
        ? classifyFailureKind({ output: summaryText, error, exitCode, timedOut: status === "timed_out" })
        : null;
    const retryable =
      active.stopReason !== "canceled" &&
      (status === "timed_out" || status === "failed") &&
      failureKind !== null &&
      !NON_RETRYABLE_FAILURES.includes(failureKind);
    const finished = this.finish(run.id, { status, failureKind, error, awakeMs: getAwakeMs() }, retryable);
    if (finished.status === "succeeded") this.reverifyPartialForRepo(job.repoPath, finished.id);
  }

  /**
   * The command line of a run's agent, from Settings. A "pi:<alias>" agent runs only while Pi's launcher
   * has the alias: given an unknown one, it would take the alias as the start of the prompt instead.
   */
  private async agentCommand(agent: string): Promise<string> {
    const command = agentCommand(this.store.getSettings().agents, agent);
    if (command === null) throw new AgentMissingError(`The agent "${agent}" is no longer in Settings; add it back or change the job's agent`);
    const model = piModelOf(agent);
    const unavailable = model === null ? null : await this.piModels.unavailable(model);
    if (unavailable) throw new AgentMissingError(unavailable);
    return command;
  }

  /** Ensures `pattern` is listed in the repository's untracked `.git/info/exclude` so worktree scratch files stay invisible to git. */
  private async ensureGitExclude(repoPath: string, pattern: string): Promise<void> {
    try {
      const rel = await git(repoPath, ["rev-parse", "--git-path", "info/exclude"]);
      const excludeFile = path.resolve(repoPath, rel);
      mkdirSync(path.dirname(excludeFile), { recursive: true });
      const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
      if (!existing.split("\n").some((line) => line.trim() === pattern)) {
        const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
        appendFileSync(excludeFile, `${prefix}${pattern}\n`);
      }
    } catch {
      // Non-fatal: `rmSync(resultFile)` before checkpoint commit still prevents committing the scratch file.
    }
  }

  /**
   * Why a release that exited 0 isn't out: the item's result (`commit`) isn't on the job's base branch
   * on origin after a fetch (or locally, for a base that isn't a branch on origin). Null when it is.
   */
  private async releasedCheck(job: Job, runId: number, commit: string): Promise<string | null> {
    const branch = baseBranch(job.baseRef);
    let target = job.baseRef;
    if (await isFetchableBranch(job.repoPath, job.baseRef)) {
      target = `refs/remotes/${REMOTE}/${branch}`;
      try {
        await git(job.repoPath, ["fetch", "--quiet", "--no-tags", REMOTE, `+refs/heads/${branch}:${target}`], NETWORK_TIMEOUT_MS);
      } catch (error) {
        this.note(runId, `Could not fetch ${branch} to check the release (${(error as Error).message}); using the last fetched tip`);
      }
    }
    const released = await isReleased(job.repoPath, commit, target);
    this.note(runId, released ? `The item's result is on ${target.replace("refs/remotes/", "")}` : `The item's result (${commit.slice(0, 12)}) is not on ${target.replace("refs/remotes/", "")}`);
    return released ? null : `The item's result isn't on ${target.replace("refs/remotes/", "")}, so it wasn't released`;
  }

  /**
   * Releases cut off by a server stop (since `since`) may have gone out before it: each whose item
   * result is now on the base branch on origin says so, so the owner checks before releasing again.
   */
  async recheckInterruptedReleases(since: string): Promise<void> {
    for (const run of this.store.interruptedReleases(since)) {
      const job = this.store.getJob(run.jobId);
      if (!job || !run.baseCommit) continue;
      try { checkJobHome(job); } catch { continue; } // leave the original interruption for owner review
      if ((await this.releasedCheck(job, run.id, run.baseCommit)) !== null) continue;
      this.store.updateRun(run.id, {
        error: `${INTERRUPTED}, but the item's result is on ${baseBranch(job.baseRef)}: it may have gone out. Check it before releasing again`,
      });
    }
  }

  /**
   * After a release, deletes the item's run branches whose commits are all on the base branch: they
   * are released, so keeping them only clutters the repository. Runs keep the names for the record.
   */
  private async pruneItemBranches(job: Job, release: Run): Promise<void> {
    const target = (await isFetchableBranch(job.repoPath, job.baseRef)) ? `refs/remotes/${REMOTE}/${baseBranch(job.baseRef)}` : job.baseRef;
    const pruned: string[] = [];
    for (const run of this.store.itemRuns(release.itemId)) {
      if (!run.branch || run.worktree || run.id === release.id) continue;
      const tip = await git(job.repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${run.branch}`]).catch(() => null);
      if (!tip) continue;
      const released = await isReleased(job.repoPath, tip, target);
      if (released && (await git(job.repoPath, ["branch", "-D", run.branch]).then(() => true, () => false))) pruned.push(run.branch);
    }
    if (pruned.length > 0) this.note(release.id, `Deleted released branches: ${pruned.join(", ")}`);
  }

  /**
   * Runs the job's verify command after a release (its promote verify command after a promotion), with
   * what was released in PI_JOBS_RELEASE_*, in a temporary checkout of `trusted`: the base branch as it
   * was before the release, so the release can't change its own check. Why it failed (with the last line
   * it printed), or null, and its "Still to ship:" lines.
   */
  private async verify(
    job: Job,
    run: Run,
    active: ActiveRun,
    trusted: string,
    env: Record<string, string>,
    tracker?: LiveTracker,
  ): Promise<{ error: string | null; stillToShip: string[] }> {
    const command = job.verifyCommand;
    if (!command || active.stopReason) return { error: null, stillToShip: [] };
    checkJobHome(job);
    const dir = path.join(this.worktreeDir, `job-${job.id}`, `verify-${run.id}`);
    await git(job.repoPath, ["worktree", "remove", "--force", dir]).catch(() => undefined);
    if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
    mkdirSync(path.dirname(dir), { recursive: true });
    await git(job.repoPath, ["worktree", "add", "--detach", dir, trusted]);
    this.note(run.id, `Running verify command: ${command} (in a checkout of ${trusted.slice(0, 12)}, the base before the release)`);
    const from = statSync(this.logPath(run.id)).size;
    let code: number | null;
    try {
      code = await this.runProcess(run.id, active, ["/bin/sh", "-c", command], dir, env, { tracker });
    } finally {
      await this.removeWorktree(job, dir).catch(() => undefined);
    }
    const output = readFileSync(this.logPath(run.id)).subarray(from).toString("utf8");
    this.note(run.id, `Verify command ${code === 0 ? "passed" : `failed${code === null ? "" : ` (code ${code})`}`}`);
    if (code === 0) return { error: null, stillToShip: stillToShip(output) };
    const last = output.split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
    const why = `The verify command failed${code === null ? "" : ` with code ${code}`}`;
    return { error: last ? `${why}: ${last.slice(0, 300)}` : why, stillToShip: [] };
  }

  /**
   * Checks a release again without releasing again. For a partial release, whether what was "Still to
   * ship" has now gone out (after a Mac package job finished, say). For a failed release that is its
   * item's newest work, whether it is out after all: its item's result must be on the base branch, and
   * the verify command must pass; then the run counts as released. Both by the job's verify command,
   * or, with `manual: true`, on the owner's word (git still decides whether a failed release is out).
   */
  async reverify(given: Run, options: { triggerRunId?: number; manual?: boolean; background?: boolean } = {}): Promise<ReverifyResult> {
    // One check of a release at a time. A second check by the verify command shares the first's answer;
    // the owner's word waits for it and then acts on what it left, like any check of a run seen earlier.
    for (let running = this.reverifying.get(given.id); running; running = this.reverifying.get(given.id)) {
      if (!options.manual) return running;
      await running.catch(() => undefined);
    }
    if (workspacePolicy(this.store, given.jobId).archived) throw new ReleaseRefusedError("Archived jobs cannot verify releases");
    const run = this.store.getRun(given.id) ?? given;
    const failed = run.status === "failed" || run.status === "timed_out";
    // A scheduled or repository-triggered check may have waited behind another release.
    if (!failed && !run.stillToShip && (options.background || options.triggerRunId)) {
      return { run, stillToShip: [], error: null };
    }
    if (!RELEASE_MODES.includes(run.mode) || (run.status !== "succeeded" && !failed)) {
      throw new ReleaseRefusedError("Only a finished release can be checked again");
    }
    const job = this.store.getJob(run.jobId);
    checkJobHome(job);
    if (run.profileSnapshot?.repoPath) agentHome(run.profileSnapshot, "");
    if (failed) {
      const runs = this.store.itemRuns(run.itemId);
      if (runs.some((r) => ACTIVE_STATUSES.includes(r.status))) throw new ReleaseRefusedError("Wait for the item's runs to finish");
      if (runs.filter((r) => !NON_WORK_MODES.includes(r.mode)).at(-1)?.id !== run.id) {
        throw new ReleaseRefusedError("A later run of the item replaced this release");
      }
      if (!job || !run.baseCommit) throw new ReleaseRefusedError("This release has nothing to check: its job or its checkout is gone");
    }
    if (options.manual && !failed) {
      const updated = this.store.updateRun(run.id, {
        stillToShip: null,
        releaseEvidence: "manual",
        recheckError: null,
        verifiedAt: new Date().toISOString(),
        verifiedByRunId: options.triggerRunId ?? null,
      });
      this.note(run.id, "Marked fully released by owner");
      const result: ReverifyResult = { run: updated, stillToShip: [], error: null };
      this.emit("reverified", result);
      return result;
    }
    const command = job?.verifyCommand;
    // Without a verify command, git alone says whether a failed release is out; a partial one has nothing to ask.
    if (!job || (!command && !options.manual && !failed)) throw new ReleaseRefusedError("This job has no verify command; mark it released directly instead");
    const task = (async (): Promise<ReverifyResult> => {
      const active: ActiveRun = {
        jobId: job.id,
        itemId: run.itemId,
        mode: run.mode,
        dir: null,
        token: randomUUID(),
        child: null,
        killTimer: null,
        stopReason: null,
        stop: (reason) => {
          if (active.stopReason) return;
          active.stopReason = reason;
          if (active.child?.pid !== undefined) terminate(active, this.killGraceMs);
        },
      };
      const timer = awakeTimeout(() => active.stop("timed_out"), Math.min(job.timeoutMinutes, 10) * 60_000);
      const by = options.triggerRunId ? ` after run #${options.triggerRunId}` : options.background ? " in the background" : "";
      // Settling a failed release removes its checkout, which the item's next run would reuse: no run
      // of the item starts while this one is checked (it waits, as for any run of its item).
      this.active.set(run.id, active);
      const unchanged = (error: string): ReverifyResult => {
        this.note(run.id, `Checked again${by}: ${error}`);
        const updated = this.store.updateRun(run.id, { recheckedAt: new Date().toISOString(), recheckError: error });
        const result: ReverifyResult = { run: updated, stillToShip: run.stillToShip ? run.stillToShip.split("\n") : [], error };
        this.emit("reverified", result);
        return result;
      };
      try {
        if (failed) {
          const notOut = await this.releasedCheck(job, run.id, run.baseCommit!);
          if (notOut) return unchanged(notOut);
          if (options.manual) return await this.settleRelease(job, run, "manual", [], `Marked released by owner: its result is on ${baseBranch(job.baseRef)}`, options.triggerRunId);
          if (!command) {
            return await this.settleRelease(job, run, "base", [], `Checked again${by}: its result is on ${baseBranch(job.baseRef)} (the job has no verify command). It counts as released`, options.triggerRunId);
          }
        }
        const trusted = (await this.resolveBase(job, run.id)).commit;
        const commit = run.headCommit ?? run.baseCommit ?? trusted;
        const verified = await this.verify(job, run, active, trusted, releaseEnv(job, run, commit, run.branch));
        if (active.stopReason) return unchanged(`Verification ${active.stopReason === "timed_out" ? "timed out" : "interrupted"}`);
        if (verified.error) return unchanged(verified.error);
        if (failed) {
          const left = verified.stillToShip;
          const how = left.length > 0 ? `the verify command passes, still to ship: ${left.join("; ")}` : "the verify command passes";
          return await this.settleRelease(job, run, "verified", left, `Checked again${by}: its result is on ${baseBranch(job.baseRef)} and ${how}. It counts as released`, options.triggerRunId);
        }
        if (verified.stillToShip.length === 0) {
          const updated = this.store.updateRun(run.id, {
            stillToShip: null,
            releaseEvidence: "verified",
            recheckedAt: new Date().toISOString(),
            recheckError: null,
            verifiedAt: new Date().toISOString(),
            verifiedByRunId: options.triggerRunId ?? null,
          });
          this.note(run.id, `Re-verified release${by}: everything is now shipped`);
          if (options.triggerRunId) {
            this.note(options.triggerRunId, `Verified partial release run #${run.id} (item #${run.itemId} of "${job.name}"): now fully released`);
          }
          const result: ReverifyResult = { run: updated, stillToShip: [], error: null };
          this.emit("reverified", result);
          return result;
        }
        const updated = this.store.updateRun(run.id, {
          stillToShip: verified.stillToShip.join("\n"),
          releaseEvidence: "verified",
          recheckedAt: new Date().toISOString(),
          recheckError: null,
        });
        this.note(run.id, `Re-verified release${by}: still to ship: ${verified.stillToShip.join("; ")}`);
        const result: ReverifyResult = { run: updated, stillToShip: verified.stillToShip, error: null };
        this.emit("reverified", result);
        return result;
      } finally {
        timer.clear();
        if (this.active.get(run.id) === active) {
          this.active.delete(run.id);
          this.pump();
        }
      }
    })();
    this.reverifying.set(run.id, task);
    const tracked = task.then(() => undefined, () => undefined).finally(() => {
      this.reverifying.delete(run.id);
      this.executions.delete(tracked);
    });
    this.executions.add(tracked);
    return task;
  }

  /**
   * A failed release found to be out after all becomes a succeeded one, as if its own checks had
   * passed: its error goes, what is still to ship stays, and its kept worktree and released branches
   * are removed the way a release that succeeded removes them.
   */
  private async settleRelease(
    job: Job, run: Run, releaseEvidence: NonNullable<Run["releaseEvidence"]>, left: string[], note: string, triggerRunId?: number,
  ): Promise<ReverifyResult> {
    // The check took a while: a run queued on the item meanwhile (a message, Release again) is what
    // counts now. None can have started, but it was asked for with this release as failed.
    const replaced = (): ReverifyResult | null => {
      const runs = this.store.itemRuns(run.itemId);
      const current = runs.find((r) => r.id === run.id);
      const stale =
        !current ||
        (current.status !== "failed" && current.status !== "timed_out") ||
        runs.some((r) => ACTIVE_STATUSES.includes(r.status)) ||
        runs.filter((r) => !NON_WORK_MODES.includes(r.mode)).at(-1)?.id !== run.id;
      return stale ? { run: current ?? run, stillToShip: [], error: "A later run of the item replaced this release" } : null;
    };
    const before = replaced();
    if (before) return before;
    let { worktree, branch, commits } = run;
    if (worktree && existsSync(worktree)) {
      // Only a clean checkout goes (git refuses any other); leftovers stay where the owner can find them.
      const clean = (await git(worktree, ["status", "--porcelain"]).catch(() => "dirty")) === "";
      if (clean && (await git(job.repoPath, ["worktree", "remove", worktree]).then(() => true, () => false))) {
        await rmdir(path.dirname(worktree)).catch(() => undefined);
        worktree = null;
      }
    } else {
      worktree = null;
    }
    const after = replaced();
    if (after) {
      if (worktree !== run.worktree) this.store.updateRun(run.id, { worktree });
      return after;
    }
    if (branch && !worktree) {
      const target = (await isFetchableBranch(job.repoPath, job.baseRef)) ? `refs/remotes/${REMOTE}/${baseBranch(job.baseRef)}` : job.baseRef;
      const tip = await git(job.repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).catch(() => null);
      if (tip && (await isReleased(job.repoPath, tip, target)) && (await git(job.repoPath, ["branch", "-D", branch]).then(() => true, () => false))) {
        branch = null;
        commits = 0;
      }
    }
    const done = left.length === 0;
    const updated = this.store.updateRun(run.id, {
      status: "succeeded",
      error: null,
      failureKind: null,
      worktree,
      branch,
      commits,
      stillToShip: done ? null : left.join("\n"),
      releaseEvidence,
      recheckedAt: new Date().toISOString(),
      recheckError: null,
      verifiedAt: done ? new Date().toISOString() : null,
      verifiedByRunId: done ? (triggerRunId ?? null) : null,
    });
    this.note(run.id, note);
    if (triggerRunId) this.note(triggerRunId, `Checked failed release run #${run.id} (item #${run.itemId} of "${job.name}") again: it is out`);
    await this.pruneItemBranches(job, updated).catch(() => undefined);
    const result: ReverifyResult = { run: updated, stillToShip: left, error: null, settled: true };
    this.emit("reverified", result);
    return result;
  }

  /** One serial sweep, oldest first. Every check (including a manual one) resets the interval. */
  async reverifyDue(now = Date.now()): Promise<void> {
    if (this.stopping || this.sweepingReleases || this.wakefulness.settlesIn() > 0) return;
    this.sweepingReleases = true;
    try {
      for (const candidate of this.store.pendingReleases().reverse()) {
        if (this.stopping || this.active.size >= this.store.getSettings().maxConcurrent) break;
        const job = this.store.getJob(candidate.jobId);
        if (!job?.enabled || !job.autoReverify || !job.verifyCommand || this.blocker(candidate)) continue;
        const runs = this.store.itemRuns(candidate.itemId);
        const run = runs.filter((r) => !NON_WORK_MODES.includes(r.mode)).at(-1);
        if (run?.id !== candidate.id || run.closedAt || runs.some((r) => ACTIVE_STATUSES.includes(r.status))) continue;
        if (now - Date.parse(run.recheckedAt ?? run.finishedAt ?? run.createdAt) < 15 * 60_000) continue;
        try {
          await this.reverify(run, { background: true });
        } catch (error) {
          // A missing checkout or a git error shouldn't starve other releases or retry every tick.
          this.store.updateRun(run.id, { recheckedAt: new Date().toISOString(), recheckError: (error as Error).message.slice(0, 300) });
        }
      }
    } finally {
      this.sweepingReleases = false;
    }
  }

  /**
   * When a command or release run succeeds on `repoPath`, checks again the releases of jobs on the
   * same repository that it may have completed: partly-released items (a package-release job finishing
   * a triage release, say), and failed releases whose result went out but whose verify command failed,
   * since what it failed on may be what just shipped.
   */
  private reverifyPartialForRepo(repoPath: string, triggerRunId: number): void {
    if (this.stopping) return;
    const targetRepo = directoryKey(repoPath);
    const matches = this.store.pendingReleases().filter((release) => {
      if (release.id === triggerRunId || workspacePolicy(this.store, release.jobId).archived) return false;
      const job = this.store.getJob(release.jobId);
      if (!job || directoryKey(job.repoPath) !== targetRepo) return false;
      return Boolean(job.verifyCommand);
    });
    if (matches.length === 0) return;
    const task = (async () => {
      for (const release of matches) {
        if (this.stopping) break;
        await this.reverify(release, { triggerRunId }).catch(() => undefined);
      }
    })().finally(() => this.executions.delete(task));
    this.executions.add(task);
  }

  /** Commits on HEAD that the base branch on origin doesn't have (as last fetched or pushed), else since `baseCommit`. */
  private async unreleasedCommits(job: Job, worktree: string, baseCommit: string): Promise<number> {
    const tracking = `refs/remotes/${REMOTE}/${baseBranch(job.baseRef)}`;
    const upstream = (await resolvesToCommit(job.repoPath, tracking)) ? tracking : baseCommit;
    return Number(await git(worktree, ["rev-list", "--count", "HEAD", "--not", upstream, baseCommit]));
  }

  private profileActor(job: Job, run: Run) {
    const ref = job.profile;
    if (!this.agentSessions.origin || !ref || NON_WORK_MODES.includes(run.mode) || ref.version < epoch(this.store, ref.profile)) return;
    const rights = access(registry(this.store.db).config, ref.profile);
    if (rights.messages === "none" && !rights.approve && !rights.release) return;
    const actor = actorFor(this.store, ref, "run");
    actor.runId = run.id;
    if (run.mode === "release" || run.decision) actor.messagesOnly = true;
    return actor;
  }

  private fullAutoGeneration(): number | null {
    const row = this.store.db.prepare(`SELECT json_extract(value,'$.generation') AS generation FROM settings
      WHERE key='jobManager' AND json_extract(value,'$.heartbeat')=1
      AND json_extract(value,'$.autonomous')=1 AND json_extract(value,'$.fullAuto')=1`).get();
    const gen = Number(row?.generation);
    return Number.isSafeInteger(gen) && gen > 0 ? gen : null;
  }

  /**
   * When Main Chat full-auto mode is active, releases a checked candidate whose `checkCommand`,
   * `verifyCommand` and `releaseInstructions` are all configured and clean (no touched hooks/workflows).
   * If `origin/<baseRef>` moved ahead of the checked commit, queues an isolated worktree rebase + check
   * follow-up first so every released commit was verified at the exact base tip.
   */
  async tryFullAutoRelease(work: Run, generation?: number): Promise<{ action: "released" | "rebasing"; run: Run } | null> {
    const epoch = generation ?? this.fullAutoGeneration();
    if (!epoch || this.stopping || this.drained) return null;
    const currentWork = this.store.getRun(work.id);
    if (!currentWork || currentWork.closedAt || currentWork.status !== "succeeded" || !(currentWork.commits && currentWork.commits > 0) || !currentWork.headCommit) {
      return null;
    }
    if (currentWork.autoReleaseNote?.startsWith("Needs your release decision:") || currentWork.autoReleaseNote?.startsWith("Could not release automatically:")) {
      return null;
    }
    const job = this.store.getJob(currentWork.jobId);
    if (!job || job.kind !== "agent" || !job.enabled || !job.releaseInstructions || !job.checkCommand || !job.verifyCommand || workspacePolicy(this.store, job.id).archived) {
      return null;
    }
    try { checkJobHome(job); } catch { return null; }
    if (this.store.batchFor(currentWork.itemId) || this.store.managerHold(currentWork.itemId)) return null;
    if (this.store.handoffsForItem(currentWork.itemId, 1).some(h => !h.returnedAt)) return null;
    const runs = this.store.itemRuns(currentWork.itemId);
    if (runs.some(r => ACTIVE_STATUSES.includes(r.status))) return null;
    if (runs.findLast(r => !NON_WORK_MODES.includes(r.mode))?.id !== currentWork.id) return null;
    if (runs.some(r => RELEASE_MODES.includes(r.mode) && r.headCommit === currentWork.headCommit)) return null;
    if (alreadyReleased(runs)) return null;
    if (autoReleaseBlocker(job, currentWork) !== null) return null;

    // Serialize autonomous releases per repository checkout so sibling items never race origin/<baseRef>.
    const repoKey = directoryKey(job.repoPath);
    const activeReleases = this.store.db.prepare(
      "SELECT job_id FROM runs WHERE status IN ('queued','running') AND mode IN ('release','ship')",
    ).all();
    if (activeReleases.some(r => {
      const other = this.store.getJob(Number(r.job_id));
      return other && directoryKey(other.repoPath) === repoKey;
    })) {
      return null;
    }

    const preview = await this.releasePreview(currentWork, true).catch(() => undefined);
    if (!preview || !preview.files || preview.head !== currentWork.headCommit) return null;
    // Git preview yields. A follow-up, owner hold or grant change in that window
    // must stop an automatic rebase as well as an automatic release.
    if (this.stopping || this.drained || this.store.managerHold(currentWork.itemId)) return null;
    let decision;
    try {
      decision = managerReleaseDecision(this.store, job, currentWork, runs, epoch, preview.baseCommit);
      validateDecision(this.store, decision, currentWork, preview.head);
    } catch { return null; }
    if (preview.touchedHooks?.length) {
      this.store.updateRun(currentWork.id, {
        autoReleaseNote: "Needs your release decision: Changes touch checks, hooks or workflows.",
      });
      this.note(currentWork.id, "Automatic release withheld because changes touch checks, hooks or workflows.");
      return null;
    }
    const rebaseAttempts = runs.filter(
      r => r.id > currentWork.itemId && r.mode === "change" && r.requestedBy === "Main Chat" && r.instructions?.startsWith("[auto-rebase]"),
    ).length;
    if (preview.conflicts) {
      if (rebaseAttempts < 1) {
        try {
          const rebased = this.followUp(
            currentWork,
            "[auto-rebase] The base branch moved and conflicts with this branch. Rebase onto the latest base branch, resolve conflicts carefully without changing scope, and run all checks. If resolving requires a product decision, stop with verdict needs_decision.",
            "change",
          );
          if (rebased) {
            const updated = this.store.updateRun(rebased.id, { requestedBy: "Main Chat" });
            this.note(currentWork.id, `Base branch conflicted; queued automatic worktree rebase and check as run #${updated.id}`);
            return { action: "rebasing", run: updated };
          }
        } catch { /* Fall through to hold note below if follow-up refused. */ }
      }
      this.store.updateRun(currentWork.id, {
        autoReleaseNote: "Needs your release decision: Branch conflicts with the latest base branch.",
      });
      return null;
    }
    if (preview.behind > 0) {
      if (rebaseAttempts < 2) {
        try {
          const rebased = this.followUp(
            currentWork,
            "[auto-rebase] Base branch moved ahead. Rebase cleanly onto the latest base branch and run all checks so this verified change is at the tip of baseRef for release. Do not broaden scope.",
            "change",
          );
          if (rebased) {
            const updated = this.store.updateRun(rebased.id, { requestedBy: "Main Chat" });
            this.note(currentWork.id, `Base branch moved ahead (${preview.behind} commit(s)); queued automatic worktree rebase and check as run #${updated.id}`);
            return { action: "rebasing", run: updated };
          }
        } catch { /* Fall through to hold note below. */ }
      }
      this.store.updateRun(currentWork.id, {
        autoReleaseNote: "Needs your release decision: Base branch moved ahead and could not be automatically rebased.",
      });
      return null;
    }
    try {
      const shipped = await this.release(currentWork, {
        requestedBy: "Main Chat",
        expectedHead: preview.head,
        decision,
        reauthorize: () => {
          if (this.stopping || this.drained || this.fullAutoGeneration() !== epoch) {
            throw new Error("Verified autonomous release is no longer active.");
          }
        },
      });
      this.note(currentWork.id, `Verified change queued for automatic release: run #${shipped.id}`);
      return { action: "released", run: shipped };
    } catch (error) {
      if (error instanceof NothingToRelease) return null;
      const reason = (error as Error).message.split("\n")[0];
      this.store.updateRun(currentWork.id, { autoReleaseNote: `Needs your release decision: ${reason}` });
      return null;
    }
  }

  private canAutoRelease(job: Job, itemId: number): boolean {
    const current = this.store.getJob(job.id);
    return Boolean(current?.enabled && current.autoRelease && current.updatedAt === job.updatedAt &&
      !this.store.db.prepare("SELECT 1 FROM workspace_findings WHERE item_id=?").get(itemId));
  }

  /**
   * Releases an item whose run just succeeded with changes, when its job releases automatically and the
   * run earned it: its check passed and its report says the work was implemented or fixed (not a
   * proposal or a triage note waiting for the owner).
   */
  private async autoRelease(job: Job, run: Run): Promise<void> {
    if (this.store.batchFor(run.itemId)?.id === run.itemId) return;
    const target = run.decision?.profile === MANAGER && this.fixReleases.target(job);
    if (target && run.decision) {
      try {
        validateDecision(this.store, run.decision, run);
        const fix = await fixReview(job, run, target);
        if (!this.reviewFix || this.stopping || this.drained ||
            (await this.reviewFix(fix.prompt, target.reviewer)).trim() !== `FIX ${fix.head}`) {
          throw new Error("The independent review did not confirm a low-risk fix.");
        }
        const release = await this.release(run, {
          requestedBy: "Main Chat", expectedHead: fix.head,
          decision: { ...run.decision, action: "release", head: fix.head, base: fix.base, fixDigest: fix.digest },
          reauthorize: () => {
            if (this.stopping || this.drained || !this.fixReleases.target(job)) throw new Error("The release grant changed.");
          },
        });
        this.note(run.id, `Checked fix queued for local deployment: run #${release.id}`);
      } catch (err) {
        const reason = (err as Error).message.split("\n")[0];
        this.store.updateRun(run.id, { autoReleaseNote: `Needs your release decision: ${reason}` });
        this.note(run.id, "Automatic fix deployment withheld. Review the checked result.");
      }
      return;
    }
    const fullAutoEpoch = this.fullAutoGeneration();
    if (fullAutoEpoch !== null && job.enabled && job.releaseInstructions && job.checkCommand && job.verifyCommand) {
      const outcome = await this.tryFullAutoRelease(run, fullAutoEpoch);
      if (outcome || !job.autoRelease) return;
    }
    if (!job.autoRelease || !job.enabled || !job.releaseInstructions || !this.canAutoRelease(job, run.itemId)) return;
    const blocker = this.store.itemRuns(run.itemId).some(r => r.decision?.profile === MANAGER)
      ? "only the owner can release this item" : run.decision && !run.decision.autoRelease ? "the approving agent does not have release authority" : autoReleaseBlocker(job, run);
    if (blocker) {
      const note = `Not released automatically: ${blocker}`;
      this.store.updateRun(run.id, { autoReleaseNote: note });
      this.note(run.id, `Not releasing automatically: ${blocker}; release it by hand if it's ready`);
      return;
    }
    try {
      const delegated = run.decision;
      if (delegated) validateDecision(this.store, delegated, run);
      const release = await this.release(run, { auto: true, ...(delegated && {
        expectedHead: run.headCommit!,
        decision: { ...delegated, action: "release", workId: run.id, head: run.headCommit, base: (await this.agentReleasePreview(run)).baseCommit },
      }) });
      this.note(run.id, `Releasing automatically: run #${release.id}`);
    } catch (error) {
      const message = (error as Error).message;
      if (error instanceof NothingToRelease) {
        this.note(run.id, message);
        return;
      }
      this.store.updateRun(run.id, { autoReleaseNote: `Could not release automatically: ${message}` });
      this.note(run.id, `Could not release automatically: ${message}`);
      this.emit("autoReleaseFailed", run, message);
    }
  }

  /** The run a follow-up continues, with the end of what its agent printed. */
  private async previousRun(id: number): Promise<PreviousRun | null> {
    const run = this.store.getRun(id);
    if (!run) return null;
    const output = agentOutput(await readFile(this.logPath(id), "utf8").catch(() => ""));
    return { run, output: output.length > MAX_PREVIOUS_OUTPUT ? `[earlier output omitted]\n${output.slice(-MAX_PREVIOUS_OUTPUT)}` : output };
  }

  /**
   * Where a follow-up starts: the newest commits among the run it follows up on and that run's own
   * earlier runs (questions leave none), or null for the job's base when none of them committed.
   */
  private async itemHead(job: Job, previous: Run): Promise<{ commit: string; label: string; branch: string | null } | null> {
    for (let run: Run | null = previous; run; ) {
      // A release's head is the item's newest result whether or not it went out: it may have rebased,
      // committed a version bump or pushed before a later step failed, leaving nothing on a branch.
      if (run.mode === "release" && run.headCommit) {
        return { commit: run.headCommit, label: `run #${run.id}`, branch: null };
      }
      if (run.headCommit && (run.commits ?? 0) > 0) {
        if (!(await resolvesToCommit(job.repoPath, run.headCommit))) {
          throw new Error(`Run #${run.id}'s result (${run.headCommit.slice(0, 12)}) is no longer in the repository`);
        }
        return { commit: run.headCommit, label: `run #${run.id}`, branch: run.branch };
      }
      const parent: number | null = run.followUpOf ?? run.retryOf;
      run = parent === null ? null : this.store.getRun(parent);
    }
    return null;
  }

  /**
   * The agent session a run uses: the one the run it follows up on or retries used, when the same
   * agent ran it, so the conversation continues; a new one otherwise. None for agents without sessions.
   */
  /**
   * The job's other items that haven't finished, newest first, one line each for the agent looking at
   * `run`'s item: it may be a repeat of one of them, or depend on it.
   */
  private alsoOpen(run: Run): string[] {
    const state: Partial<Record<RunStatus, string>> = { awaiting_approval: "waiting for approval", queued: "queued", running: "running" };
    return this.store
      .listRuns({ jobId: run.jobId, limit: 200 })
      .filter((other) => other.itemId !== run.itemId && other.id === other.itemId && state[other.status] !== undefined)
      .slice(0, ALSO_OPEN_MAX)
      .map((other) => `Run #${other.id} (${state[other.status]}): ${summarizePayload(other.payload) ?? "no payload"}`);
  }

  private sessionFor(run: Run, command: string, separateDirectory = false): { id: string | null; resumed: boolean } {
    if (!supportsSessions(command)) return { id: null, resumed: false };
    // A retry starts over in a fresh checkout, so it must not inherit the failed attempt's conversation.
    if (run.retryOf !== null || separateDirectory) return { id: randomUUID(), resumed: false };
    const parent = run.followUpOf === null ? null : this.store.getRun(run.followUpOf);
    // A launcher can serve multiple profiles. A shared item is not a shared transcript.
    const compatible = (other: Run) => other.profileSnapshot?.runtime === run.profileSnapshot?.runtime;
    // Only an agent that actually ran left a session to continue.
    if (parent?.sessionId && parent.agent === run.agent && compatible(parent) && parent.itemId === run.itemId && parent.exitCode !== null) {
      return { id: parent.sessionId, resumed: true };
    }
    // An approved root run continues the read-only proposal run's session if it ran with the same agent.
    if (run.followUpOf === null && run.mode === "change") {
      const proposal = this.store
        .itemRuns(run.itemId)
        .filter((r) => r.mode === "propose" && r.sessionId && r.agent === run.agent && compatible(r) && r.exitCode !== null)
        .at(-1);
      if (proposal?.sessionId) return { id: proposal.sessionId, resumed: true };
    }
    return { id: randomUUID(), resumed: false };
  }

  /**
   * Clears an item's working directory for its next run. A run that failed (or was stopped by a
   * server restart) kept its worktree there; anything left uncommitted in it is committed to that
   * run's branch first, so removing the worktree loses nothing.
   */
  private async freeWorktree(job: Job, runId: number, worktree: string): Promise<void> {
    for (const kept of this.store.runsWithWorktree(worktree)) {
      if (existsSync(worktree) && kept.branch && kept.baseCommit) {
        const dirty = (await git(worktree, ["status", "--porcelain"]).catch(() => "")) !== "";
        if (dirty) {
          const { headCommit, commits } = await this.commitChanges(job, kept, worktree, kept.baseCommit);
          // Check evidence belongs to the previous head, never to a later checkpoint.
          this.store.updateRun(kept.id, { headCommit, commits, ...(kept.headCommit !== headCommit && { checkStatus: null }) });
          this.note(runId, `Committed run #${kept.id}'s uncommitted work to ${kept.branch}`);
        }
      } else if (existsSync(worktree) && (await git(worktree, ["status", "--porcelain"]).catch(() => "")) !== "") {
        throw new Error(`Run #${kept.id}'s worktree ${worktree} has uncommitted changes and no branch to keep them on`);
      }
      this.store.updateRun(kept.id, { worktree: null });
      this.note(runId, `Removing run #${kept.id}'s kept worktree to reuse its directory`);
    }
    if (!existsSync(worktree)) return;
    await git(job.repoPath, ["worktree", "remove", "--force", worktree]).catch(() => undefined);
    if (existsSync(worktree)) await rm(worktree, { recursive: true, force: true });
    await git(job.repoPath, ["worktree", "prune"]).catch(() => undefined);
  }

  private async removeWorktree(job: Job, worktree: string): Promise<void> {
    await git(job.repoPath, ["worktree", "remove", "--force", worktree]);
    // Drop the job's worktree directory once its last kept worktree is gone.
    await rmdir(path.dirname(worktree)).catch(() => undefined);
  }

  /**
   * The commit a run starts from. For a branch name (or `origin/<branch>`), fetch it from `origin`
   * and use the pushed tip, so runs see what was pushed from any machine and never unpushed local
   * work. Tags, revision expressions (`main~1`), `refs/...`, `HEAD`, commits and repos without
   * `origin` use local refs.
   */
  private async resolveBase(job: Job, runId: number): Promise<{ commit: string; label: string }> {
    const ref = job.baseRef;
    const branch = baseBranch(ref);
    if (await isFetchableBranch(job.repoPath, ref)) {
      const tracking = `refs/remotes/${REMOTE}/${branch}`;
      try {
        await git(job.repoPath, ["fetch", "--quiet", "--no-tags", REMOTE, `+refs/heads/${branch}:${tracking}`], NETWORK_TIMEOUT_MS);
      } catch (error) {
        this.note(runId, `Could not fetch ${branch} from ${REMOTE} (${(error as Error).message}); using the last fetched or local ref`);
      }
      if (await resolvesToCommit(job.repoPath, tracking)) {
        return { commit: await git(job.repoPath, ["rev-parse", `${tracking}^{commit}`]), label: `${REMOTE}/${branch}` };
      }
    }
    return { commit: await git(job.repoPath, ["rev-parse", "--verify", `${ref}^{commit}`]), label: ref };
  }

  private async commitChanges(job: Job, run: Run, worktree: string, baseCommit: string) {
    await git(worktree, ["add", "-A"]);
    if ((await git(worktree, ["status", "--porcelain"])) !== "") {
      await git(worktree, [
        "-c",
        "user.name=pi-jobs",
        "-c",
        "user.email=pi-jobs@localhost",
        "commit",
        "--no-verify",
        "--quiet",
        "-m",
        `pi-jobs: ${job.name} (run #${run.id})`,
        "-m",
        `Pi-Jobs-Run: ${run.id}`,
      ]);
      this.note(run.id, "Committed the agent's uncommitted changes");
    }
    const headCommit = await git(worktree, ["rev-parse", "HEAD"]);
    const commits = Number(await git(worktree, ["rev-list", "--count", `${baseCommit}..HEAD`]));
    return { headCommit, commits };
  }

  private async runProcess(
    runId: number,
    active: ActiveRun,
    argv: string[],
    cwd: string,
    extraEnv: Record<string, string> = {},
    { sweepCwd = true, protocol = "text", tracker }: { sweepCwd?: boolean; protocol?: StreamProtocol; tracker?: LiveTracker } = {},
  ): Promise<number | null> {
    const logFile = this.logPath(runId);
    const env = { ...this.env, PI_JOBS_RUN_ID: String(runId), PI_JOBS_JOB_ID: String(active.jobId), PI_JOBS_RUN_TOKEN: active.token, ...extraEnv };
    const effectiveTracker = tracker ?? new LiveTracker("run", "Running…");
    const parser = new StreamParser({
      protocol,
      tracker: effectiveTracker,
      cwd,
      onNote: (message) => this.note(runId, message),
      onPlainText: (text) => appendFileSync(logFile, text, { mode: 0o600 }),
    });
    const code = await runInGroup(active, {
      argv,
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      token: active.token,
      sweepCwd,
      onSpawn: (child) => {
        // Stopped while nothing of the run was running (during a git step, say): this must stop too.
        if (active.stopReason) terminate(active, this.killGraceMs);
        child.stdout!.on("data", (chunk: Buffer) => parser.pushStdout(chunk.toString("utf8")));
        child.stderr!.on("data", (chunk: Buffer) => parser.pushStderr(chunk.toString("utf8")));
      },
    });
    const streamResult = parser.finish();
    if (streamResult.structured) {
      if (streamResult.finalText) {
        appendFileSync(logFile, `${streamResult.finalText}\n`, { mode: 0o600 });
      }
      if (streamResult.errorMessage) {
        if (!streamResult.finalText.includes(streamResult.errorMessage)) {
          appendFileSync(logFile, `${streamResult.errorMessage}\n`, { mode: 0o600 });
        }
        if (code === 0) return 1;
      }
    }
    return code;
  }

  private finish(runId: number, patch: Parameters<Store["updateRun"]>[1], retryable = false): Run {
    const run = this.store.updateRun(runId, { summary: this.readSummary(runId), ...patch, finishedAt: new Date().toISOString() });
    this.held.delete(runId);
    this.waitingOn.delete(runId);
    this.note(runId, `Finished: ${run.status}`);
    const retry = retryable ? this.retry(run) : null;
    this.emit("finished", run, { retrying: retry !== null });
    return run;
  }

  /** Reads the exact byte slice of a recorded execution phase, without `[pi-jobs ...]` notes or session warnings. */
  private slicePhaseText(runId: number, from: number, to: number): string {
    try {
      const buf = readFileSync(this.logPath(runId));
      const slice = buf.subarray(Math.max(0, from), Math.min(buf.length, Math.max(from, to))).toString("utf8");
      return this.stripNotes(slice);
    } catch {
      return "";
    }
  }

  private stripNotes(raw: string): string {
    const note = /^\[pi-jobs [^\]]*\] /;
    return raw
      .split("\n")
      .filter((line) => !note.test(line) && !PI_NEW_SESSION.test(line))
      .join("\n")
      .trim();
  }

  /** Verifies an agent ID's command syntax, executable on PATH, and Pi model alias readiness. */
  async agentHealth(agentId: string): Promise<DoctorAgentCheck> {
    const settings = this.store.getSettings();
    const cmd = agentCommand(settings.agents, agentId);
    if (cmd === null) {
      return { id: agentId, command: "", executable: null, ok: false, error: `Agent "${agentId}" is not in Settings` };
    }
    let executable: string | null = null;
    try {
      const program = commandProgram(buildArgv(cmd, ""));
      executable = await resolveExecutable(program, this.env.PATH ?? "");
      if (!executable) {
        return { id: agentId, command: cmd, executable: null, ok: false, error: `Executable "${program}" not found on PATH` };
      }
    } catch (error) {
      return { id: agentId, command: cmd, executable: null, ok: false, error: (error as Error).message };
    }
    const model = piModelOf(agentId);
    if (model !== null) {
      const unavailable = await this.piModels.unavailable(model);
      if (unavailable) return { id: agentId, command: cmd, executable, ok: false, error: unavailable };
    }
    return { id: agentId, command: cmd, executable, ok: true, error: null };
  }

  /**
   * Dry-run validation for an existing or draft job: checks repo/directory, baseRef, agent availability,
   * shell syntax, cross-field consistency warnings, optional read-only watch dry-run, and optional
   * clean-base check execution in a temporary detached worktree.
   */
  async preflightJob(
    job: JobInput & { id?: number; webhookToken?: string | null; webhookEnabled?: boolean },
    options: { checkWatch?: boolean; runCheck?: boolean; checkTimeoutMs?: number } = {},
  ): Promise<JobPreflightResult> {
    if (job.id && workspacePolicy(this.store, job.id).archived) throw new JobPausedError("Archived jobs cannot run preflight");
    if (job.id) checkJobHome(this.store.getJob(job.id));
    else if (job.kind === "agent") {
      const team = registry(this.store.db);
      const owner = team.config.profiles.find(p => p.repoPath === job.repoPath);
      if (owner) agentHome(profileRef(team, { profile: owner.key, product: null }), "");
    }
    const steps: PreflightStep[] = [];
    const warnings: string[] = [];

    if (job.kind === "command") {
      const dirOk = await stat(job.repoPath).then((s) => s.isDirectory(), () => false);
      steps.push({
        name: "directory",
        ok: dirOk,
        status: dirOk ? "passed" : "failed",
        detail: dirOk ? `Directory ${job.repoPath} exists` : `Directory ${job.repoPath} does not exist`,
      });
      const syntaxErr = shellSyntaxError(job.command);
      steps.push({
        name: "consistency",
        ok: !syntaxErr,
        status: syntaxErr ? "failed" : "passed",
        detail: syntaxErr ? `Command syntax error: ${syntaxErr}` : "Command shell syntax is valid",
      });
      return { ok: steps.every((s) => s.ok), warnings, steps };
    }

    const repoOk = await isGitRepo(job.repoPath);
    steps.push({
      name: "repo",
      ok: repoOk,
      status: repoOk ? "passed" : "failed",
      detail: repoOk ? `Git repository ${job.repoPath} is accessible` : `${job.repoPath} is not a git repository`,
    });

    let baseCommit: string | null = null;
    if (repoOk) {
      try {
        const ref = job.baseRef || "HEAD";
        const branch = baseBranch(ref);
        if (await isFetchableBranch(job.repoPath, ref)) {
          const tracking = `refs/remotes/${REMOTE}/${branch}`;
          await git(job.repoPath, ["fetch", "--quiet", "--no-tags", REMOTE, `+refs/heads/${branch}:${tracking}`], 15_000).catch(() => undefined);
          if (await resolvesToCommit(job.repoPath, tracking)) {
            baseCommit = await git(job.repoPath, ["rev-parse", `${tracking}^{commit}`]);
          }
        }
        if (!baseCommit && (await resolvesToCommit(job.repoPath, ref))) {
          baseCommit = await git(job.repoPath, ["rev-parse", `${ref}^{commit}`]);
        }
      } catch {
        baseCommit = null;
      }
      steps.push({
        name: "baseRef",
        ok: baseCommit !== null,
        status: baseCommit !== null ? "passed" : "failed",
        detail: baseCommit ? `Base ref "${job.baseRef}" resolves to ${baseCommit.slice(0, 12)}` : `Base ref "${job.baseRef}" does not resolve to a commit`,
      });
    }

    const effectiveAgent = launcherFor(job, this.store.getSettings());
    const agentCheck = await this.agentHealth(effectiveAgent);
    steps.push({
      name: "agent",
      ok: agentCheck.ok,
      status: agentCheck.ok ? "passed" : "failed",
      detail: agentCheck.ok ? `Agent "${effectiveAgent}" ready (${agentCheck.executable})` : (agentCheck.error ?? `Agent "${effectiveAgent}" unavailable`),
    });

    const shellFields: [string, string | null | undefined][] = [
      ["setupCommand", job.setupCommand],
      ["checkCommand", job.checkCommand],
      ["watchCommand", job.watchCommand],
      ["verifyCommand", job.verifyCommand],
    ];
    const syntaxFailures: string[] = [];
    for (const [field, cmd] of shellFields) {
      const err = shellSyntaxError(cmd);
      if (err) syntaxFailures.push(`${field}: ${err}`);
    }
    const driftWarnings = jobConsistencyWarnings({
      kind: job.kind,
      prompt: job.prompt,
      watchCommand: job.watchCommand,
      webhookEnabled: job.webhookEnabled ?? Boolean(job.webhookToken),
    });
    warnings.push(...driftWarnings);
    steps.push({
      name: "consistency",
      ok: syntaxFailures.length === 0,
      status: syntaxFailures.length > 0 ? "failed" : driftWarnings.length > 0 ? "warning" : "passed",
      detail:
        syntaxFailures.length > 0
          ? `Shell syntax error — ${syntaxFailures.join("; ")}`
          : driftWarnings.length > 0
            ? driftWarnings.join(" ")
            : "Shell syntax and job field consistency look clean",
    });

    if (job.watchCommand && options.checkWatch !== false && repoOk) {
      const exec = await this.withWatchCwd(job, (cwd, watchEnv) =>
        executeWatchCommand(job.watchCommand!, cwd, watchEnv, {
          retries: 0,
          timeoutMs: Math.min(WATCH_TIMEOUT_MS, 30_000),
        }),
      );
      if (!exec.ok) {
        steps.push({
          name: "watch",
          ok: false,
          status: "failed",
          durationMs: exec.durationMs,
          detail: exec.error ?? "Watch command failed",
          meta: exec.stderr ? { stderr: exec.stderr.slice(0, 4000) } : undefined,
        });
      } else {
        const parsed = parseWatchOutput(exec.stdout);
        const seen = job.id !== undefined ? this.store.seenItems(job.id, parsed.items.map((i) => i.id)) : new Set<string>();
        const newItems = parsed.items.filter((i) => !seen.has(i.id));
        steps.push({
          name: "watch",
          ok: parsed.error === null,
          status: parsed.error ? "failed" : "passed",
          durationMs: exec.durationMs,
          detail: parsed.error
            ? `Watch output error: ${parsed.error}`
            : `Watch exited 0 in ${exec.durationMs} ms (${parsed.items.length} item(s): ${newItems.length} unseen, ${seen.size} already seen)`,
          meta: {
            totalItems: parsed.items.length,
            newItems: newItems.length,
            seenItems: seen.size,
            sampleTitles: newItems.slice(0, 5).map((i) => summarizePayload(i.payload) ?? i.id),
          },
        });
      }
    }

    if (options.runCheck === true && job.checkCommand && repoOk && baseCommit) {
      const startedCheck = Date.now();
      const tempDir = path.join(this.worktreeDir, `preflight-${randomUUID().slice(0, 8)}`);
      const tempLog = path.join(this.watchLogDir, `preflight-${randomUUID().slice(0, 8)}.log`);
      mkdirSync(path.dirname(tempDir), { recursive: true });
      let checkOk = false;
      let detail = "";
      try {
        await git(job.repoPath, ["worktree", "add", "--detach", tempDir, baseCommit]);
        const active: ActiveRun = {
          jobId: job.id ?? 0,
          itemId: 0,
          mode: "change",
          dir: null,
          token: randomUUID(),
          child: null,
          killTimer: null,
          stopReason: null,
          stop: (reason) => {
            if (active.stopReason) return;
            active.stopReason = reason;
            if (active.child) terminate(active, this.killGraceMs);
          },
        };
        const budget = options.checkTimeoutMs ?? Math.min(job.checkTimeoutMinutes ?? DEFAULT_MAX_CHECK_MINUTES, 15) * 60_000;
        const timer = awakeTimeout(() => active.stop("timed_out"), budget);
        const fd = openSync(tempLog, "a", 0o600);
        try {
          const combinedCmd = job.setupCommand ? `${job.setupCommand} && ${job.checkCommand}` : job.checkCommand;
          const code = await runInGroup(active, {
            argv: ["/bin/sh", "-c", combinedCmd],
            cwd: tempDir,
            env: { ...this.env, PI_JOBS_RUN_TOKEN: active.token },
            stdio: ["ignore", fd, fd],
            token: active.token,
            sweepCwd: true,
            onExit: () => closeSync(fd),
          });
          const out = existsSync(tempLog) ? readFileSync(tempLog, "utf8") : "";
          if (active.stopReason === "timed_out") {
            detail = `Baseline check timed out on ${baseCommit.slice(0, 12)}`;
          } else if (code === 0) {
            checkOk = true;
            detail = `Baseline check passed on clean ${job.baseRef} (${baseCommit.slice(0, 12)})`;
          } else {
            const reason = extractFailureReason(out);
            detail = `Baseline check ALREADY FAILS on clean ${job.baseRef} (${baseCommit.slice(0, 12)})${reason ? `: ${reason}` : ` (code ${code})`}`;
          }
        } finally {
          timer.clear();
        }
      } catch (error) {
        detail = `Could not run baseline check: ${(error as Error).message}`;
      } finally {
        await git(job.repoPath, ["worktree", "remove", "--force", tempDir]).catch(() => undefined);
        if (existsSync(tempDir)) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        rmSync(tempLog, { force: true });
      }
      steps.push({
        name: "baselineCheck",
        ok: checkOk,
        status: checkOk ? "passed" : "failed",
        durationMs: Date.now() - startedCheck,
        detail,
      });
    }

    return { ok: steps.every((s) => s.ok), warnings, steps };
  }

  /** Live system health report across configured agents, jobs, watches, and waiting Inbox failures. */
  async doctor(): Promise<DoctorReport> {
    const settings = this.store.getSettings();
    const agentIds = new Set<string>([...Object.keys(settings.agents), settings.defaultAgent]);
    for (const job of this.store.listJobs()) {
      if (job.kind === "agent") agentIds.add(launcherFor(job, settings));
    }
    const agents = await Promise.all([...agentIds].map((id) => this.agentHealth(id)));
    const agentById = new Map(agents.map((a) => [a.id, a]));

    const jobs: DoctorJobCheck[] = [];
    for (const job of this.store.listJobs()) {
      const errors: string[] = [];
      const warnings: string[] = [];
      if (job.kind === "command") {
        const dirOk = await stat(job.repoPath).then((s) => s.isDirectory(), () => false);
        if (!dirOk) errors.push(`Directory does not exist: ${job.repoPath}`);
        const syn = shellSyntaxError(job.command);
        if (syn) errors.push(`command syntax error: ${syn}`);
      } else {
        if (!(await isGitRepo(job.repoPath))) {
          errors.push(`Not a git repository: ${job.repoPath}`);
        } else if (!(await resolvesToCommit(job.repoPath, job.baseRef || "HEAD"))) {
          errors.push(`baseRef "${job.baseRef}" does not resolve in ${job.repoPath}`);
        }
        const eff = launcherFor(job, settings);
        const a = agentById.get(eff) ?? (await this.agentHealth(eff));
        if (!a.ok && a.error) errors.push(a.error);
        for (const [field, cmd] of [
          ["setupCommand", job.setupCommand],
          ["checkCommand", job.checkCommand],
          ["watchCommand", job.watchCommand],
          ["verifyCommand", job.verifyCommand],
        ] as const) {
          const syn = shellSyntaxError(cmd);
          if (syn) errors.push(`${field} syntax error: ${syn}`);
        }
        warnings.push(
          ...jobConsistencyWarnings({
            kind: job.kind,
            prompt: job.prompt,
            watchCommand: job.watchCommand,
            webhookEnabled: job.webhookToken !== null,
          }),
        );
        if (job.watchError) errors.push(`Watch failing (${job.watchFailures}x): ${job.watchError}`);
      }
      jobs.push({
        id: job.id,
        name: job.name,
        kind: job.kind,
        enabled: job.enabled,
        ok: errors.length === 0,
        errors,
        warnings,
      });
    }

    const items = await listItems(this.store, this.repos, undefined, (run) => this.wait(run));
    const waiting = items.filter((item) => WAITING_STATES.includes(item.state));
    const failedWaiting = waiting.filter((item) => item.state === "failed");
    const defaultOk = agentById.get(settings.defaultAgent)?.ok ?? false;
    const enabledJobsOk = jobs.filter((j) => j.enabled).every((j) => j.ok);
    return {
      ok: defaultOk && enabledJobsOk && failedWaiting.length === 0,
      defaultAgent: settings.defaultAgent,
      agents,
      jobs,
      waitingItems: waiting.length,
      failedWaitingItems: failedWaiting.length,
    };
  }

  /** Saves the summaries of runs that finished before pi-jobs kept them. */
  backfillSummaries(): void {
    for (const id of this.store.runsWithoutSummary()) this.store.updateRun(id, { summary: this.readSummary(id) });
  }

  /** The end of what the agent printed, which is where agents put their final report. */
  private readSummary(runId: number): string {
    let log = "";
    try {
      log = readFileSync(this.logPath(runId), "utf8");
    } catch {
      return "";
    }
    const output = agentOutput(log);
    return output.length > MAX_SUMMARY ? output.slice(-MAX_SUMMARY) : output;
  }

  private note(runId: number, message: string): void {
    appendFileSync(this.logPath(runId), `[pi-jobs ${new Date().toISOString()}] ${message}\n`, { mode: 0o600 });
  }
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** Runs that work in their job's directory itself, not a worktree of their own: a command, and a release (it pushes to the base branch and deploys from it). */
const inDirectory = (mode: RunMode) => mode === "command" || RELEASE_MODES.includes(mode);


/** What a rebase keeps of a commit even when resolving a conflict changes its patch: who wrote it, when, and its subject. */
const AUTHORED = "--format=%ae%x09%at%x09%s";

/**
 * Whether a commit is on the base branch: itself, or (after a rebase gave its commits new ids) every
 * change it made since it left the base, by patch (`git cherry`). A commit whose patch isn't there
 * still counts when the base has gained a commit by the same author at the same second with the same
 * subject: the rebase had to resolve a conflict, which changes the patch but none of those.
 */
async function isReleased(repo: string, commit: string, target: string): Promise<boolean> {
  if (await isAncestor(repo, commit, target)) return true;
  const missing = (await git(repo, ["cherry", target, commit]).catch(() => "+"))
    .split("\n")
    .filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1).trim());
  if (missing.length === 0) return true;
  if (missing.some((id) => !/^[0-9a-f]{40,64}$/.test(id))) return false;
  const fork = await git(repo, ["merge-base", commit, target]).catch(() => "");
  if (!fork) return false;
  const gained = new Set((await git(repo, ["log", AUTHORED, `${fork}..${target}`]).catch(() => "")).split("\n"));
  for (const id of missing) {
    const authored = await git(repo, ["show", "-s", AUTHORED, id]).catch(() => "");
    if (!authored || !gained.has(authored)) return false;
  }
  return true;
}

/** Whether `commit` itself is on `target`. */
function isAncestor(repo: string, commit: string, target: string): Promise<boolean> {
  return git(repo, ["merge-base", "--is-ancestor", commit, target]).then(() => true, () => false);
}

/** How a run ended: how it was stopped, if it was, else whether it did its work. */
function runStatus(stopReason: StopReason | null, ok: boolean): RunStatus {
  if (stopReason === "timed_out") return "timed_out";
  if (stopReason === "canceled") return "canceled";
  return stopReason || !ok ? "failed" : "succeeded";
}

function shellSyntaxError(command: string | null | undefined): string | null {
  if (!command || !command.trim()) return null;
  const res = spawnSync("/bin/sh", ["-n", "-c", command], { encoding: "utf8" });
  if (res.status === 0) return null;
  const first = (res.stderr || "").trim().split("\n")[0]?.trim();
  return first || "Invalid shell syntax";
}

/** What a release script or agent is told it releases; PI_JOBS_SHIP_* are the names from before releases. */
function releaseEnv(job: Job, run: Run, commit: string, branch: string | null): Record<string, string> {
  return {
    PI_JOBS_RELEASE_COMMIT: commit,
    PI_JOBS_RELEASE_BRANCH: branch ?? "",
    PI_JOBS_SHIP_COMMIT: commit,
    PI_JOBS_SHIP_BRANCH: branch ?? "",
    PI_JOBS_BASE_REF: job.baseRef,
    PI_JOBS_REPO: job.repoPath,
    PI_JOBS_ITEM_ID: String(run.itemId),
    ...(job.checkCommand ? { PI_JOBS_CHECK_COMMAND: job.checkCommand } : {}),
    ...(job.setupCommand ? { PI_JOBS_SETUP_COMMAND: job.setupCommand } : {}),
  };
}
