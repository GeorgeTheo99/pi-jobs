import type { IncomingMessage } from "node:http";
import os from "node:os";
import { AGENT_PRESETS, agentLabel, buildArgv, commandProgram, isBuiltinAgent, resolveExecutable, supportsSessions } from "../agents.ts";
import type { CallApi } from "../actions.ts";
import type { ChatRunner } from "../chat.ts";
import type { Config } from "../config.ts";
import type { HandoffService } from "../handoff.ts";
import { failureCause } from "../items.ts";
import { launcherFor } from "../team.ts";
import type { JobManager } from "../manager.ts";
import type { Notifier } from "../notify.ts";
import { HttpError } from "../http.ts";
import type { Runner } from "../runner.ts";
import type { Scheduler } from "../scheduler.ts";
import { scanCheckouts, type Checkout } from "../repos.ts";
import { jobConsistencyWarnings } from "../result.ts";
import { workspacePolicy } from "../workspace.ts";
import { DESKTOP_NOTIFY_COMMAND, type ApiToken, type Job, type Run, type Settings, type Store } from "../store.ts";

export type Handler = (req: IncomingMessage, params: string[], url: URL) => Promise<unknown>;
export type Route = [method: string, pattern: RegExp, handler: Handler];

/** What every group of routes works with. */
export interface AppContext {
  config: Config;
  store: Store;
  runner: Runner;
  scheduler: Scheduler;
  chats: ChatRunner;
  manager?: JobManager;
  handoffs: HandoffService;
  notifier?: Notifier;
  /** The token each request signed in with. */
  sessions: WeakMap<IncomingMessage, ApiToken>;
  /** An unattended Main Chat request must not act on an owner-reserved item. */
  unattended: WeakSet<IncomingMessage>;
  /** Set when a request authenticated with an active Chat turn's ephemeral `pi-jobs` CLI credential. */
  chatSessions: WeakMap<IncomingMessage, { chatId: number; turnId: number; readOnly?: boolean }>;
  /** Checkouts under the repo roots, rescanned at most every 30 s. */
  checkouts: () => Promise<Checkout[]>;
  jobView: (
    job: Job,
    latest?: Run | null,
  ) => Job & { archived?: boolean; feedback: boolean; effectiveAgent: string; nextRunAt: string | null; lastRun: Run | null; webhookPath: string; warnings: string[] };
  findJob: (id: string | undefined) => Job;
  findRun: (id: string | undefined) => Run;
  settingsView: (settings: Settings) => Promise<unknown>;
  /** Calls a route in-process, as a chat action does; set once the routes exist. */
  callApi: CallApi;
}

/** Older clients don't send a job revision. A reviewed request must still match after async checks. */
export function checkReviewedJob(ctx: AppContext, jobId: number, body: Record<string, unknown>) {
  if (body.expectedUpdatedAt === undefined && body.expectedEffectiveAgent === undefined) return;
  const job = ctx.store.getJob(jobId);
  const agent = job?.kind === "command" ? "command" : launcherFor(job, ctx.store.getSettings());
  if (!job || (body.expectedUpdatedAt !== undefined && body.expectedUpdatedAt !== job.updatedAt) ||
      (body.expectedEffectiveAgent !== undefined && body.expectedEffectiveAgent !== agent)) {
    throw new HttpError(409, "The job changed during review. Check the new settings before starting work.");
  }
}

export function tildePath(fullPath: string): string {
  const home = os.homedir();
  if (fullPath === home) return "~";
  return fullPath.startsWith(`${home}/`) ? `~/${fullPath.slice(home.length + 1)}` : fullPath;
}

export function createContext(
  base: Pick<AppContext, "config" | "store" | "runner" | "scheduler" | "chats" | "manager" | "handoffs" | "notifier">,
  envPath: string,
): AppContext {
  const { config, store, scheduler } = base;
  let checkoutCache: { at: number; checkouts: Promise<Checkout[]> } | null = null;
  return {
    ...base,
    sessions: new WeakMap(),
    chatSessions: new WeakMap(),
    unattended: new WeakSet(),
    checkouts: () => {
      if (!checkoutCache || Date.now() - checkoutCache.at > 30_000) {
        checkoutCache = { at: Date.now(), checkouts: scanCheckouts(config.repoRoots) };
      }
      return checkoutCache.checkouts;
    },
    jobView: (job, latest = store.latestRuns().get(job.id) ?? null) => ({
      ...job,
      archived: workspacePolicy(store, job.id).archived,
      feedback: job.id === store.feedbackJobId(),
      ...(base.runner.fixReleases.target(job) && { localFixReleases: true }),
      effectiveAgent: job.kind === "command" ? "command" : (job.agent ?? job.profile?.launcher ?? store.getSettings().defaultAgent),
      nextRunAt: scheduler.nextRun(job.id),
      lastRun: latest && {
        ...latest,
        ...((latest.status === "failed" || latest.status === "timed_out") && { failureSummary: failureCause(latest) }),
        ...(latest.status === "awaiting_approval" && store.handoffsForItem(latest.itemId, 1)[0]?.returnedAt === null && { heldByPi: true }),
      },
      webhookPath: `/api/hooks/${job.id}`,
      warnings: jobConsistencyWarnings({
        kind: job.kind,
        prompt: job.prompt,
        watchCommand: job.watchCommand,
        webhookEnabled: job.webhookToken !== null,
      }),
    }),
    findJob: (id) => {
      const job = store.getJob(Number(id));
      if (!job) throw new HttpError(404, "Job not found");
      return job;
    },
    findRun: (id) => {
      const run = store.getRun(Number(id));
      if (!run) throw new HttpError(404, "Run not found");
      return run;
    },
    settingsView: async (settings) => ({
      ...settings,
      chatScratchDir: tildePath(base.chats.dir),
      desktopNotifyCommand: process.platform === "darwin" ? DESKTOP_NOTIFY_COMMAND : null,
      agentInfo: await Promise.all(
        Object.entries(settings.agents).map(async ([id, { command }]) => {
          let executable: string | null = null;
          try {
            executable = await resolveExecutable(commandProgram(buildArgv(command, "")), envPath);
          } catch {
            // Invalid commands are reported as unavailable.
          }
          const builtin = isBuiltinAgent(id);
          return { id, label: agentLabel(id), builtin, preset: builtin ? AGENT_PRESETS[id].command : null, executable, sessions: supportsSessions(command) };
        }),
      ),
    }),
    callApi: () => Promise.reject(new Error("callApi is set once the routes exist")),
  };
}
