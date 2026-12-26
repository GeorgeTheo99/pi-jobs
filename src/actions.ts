import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseJobFlow } from "../shared/job-flow.ts";
import { agentCommand, isBuiltinAgent } from "./agents.ts";
import { baseBranch, directoryKey } from "./git.ts";
import { MAX_BULK_ITEMS, closableWork, itemHeadCommit, reverifyTarget } from "./items.ts";
import { parseVerdict, summarizePayload } from "./report.ts";
import { cronError } from "./scheduler.ts";
import { approvedBrief, workspacePolicy } from "./workspace.ts";
import { DEFAULT_RETRIES, MAX_RETRIES, NON_WORK_MODES, RELEASE_MODES, type ApiToken, type Chat, type ChatAction, type Job, type Run, type Settings, type Store } from "./store.ts";
import { MAX_INSTRUCTIONS, normalizeFolder } from "./validate.ts";

/**
 * What a chat's agent may propose. Each action is one call to pi-jobs' own API, made only when the
 * owner applies it, so it gets the same validation as the UI's buttons. Applying never hands a
 * secret back to the agent: token values reach the owner's card only.
 */

/** An API request, made in-process through the app's routes. */
export interface ApiCall {
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
}
export type CallApi = (call: ApiCall, owner?: ApiToken) => Promise<unknown>;

/** The proposal is malformed or its target is gone. */
export class ActionError extends Error {}

/** A chat's actions per turn beyond this are refused. */
export const MAX_ACTIONS = 20;

/** Fields an action may set on a job, in the order cards show them. */
const JOB_FIELDS = [
  "name",
  "description",
  "folder",
  "kind",
  "repoPath",
  "baseRef",
  "prompt",
  "flow",
  "command",
  "agent",
  "schedule",
  "webhookEnabled",
  "timeoutMinutes",
  "retries",
  "catchUp",
  "setupCommand",
  "checkCommand",
  "checkTimeoutMinutes",
  "pushBranch",
  "watchCommand",
  "approveRuns",
  "proposeBeforeApproval",
  "releaseInstructions",
  "verifyCommand",
  "autoRelease",
  "autoReverify",
  "enabled",
] as const;
type JobField = (typeof JOB_FIELDS)[number];

/** Changing these runs commands, publishes branches, opens a webhook or moves the job: always shown in full and applied alone. */
const RISKY_JOB_FIELDS: ReadonlySet<JobField> = new Set([
  "repoPath",
  "flow",
  "command",
  "setupCommand",
  "checkCommand",
  "watchCommand",
  "releaseInstructions",
  "verifyCommand",
  "autoRelease",
  "autoReverify",
  "pushBranch",
  "webhookEnabled",
]);

interface Plan {
  title: string;
  changes: ChatAction["changes"];
  risky: boolean;
  basis: string | null;
}

interface Definition {
  /** The action's arguments and effect, for the agent's prompt. */
  help: string;
  /** Checks the arguments against the current state and says what applying would do. */
  plan(args: Record<string, unknown>, store: Store): Plan;
  request(args: Record<string, unknown>, store: Store): ApiCall;
  /** What applying did; `secret` goes to the owner's card only. */
  outcome(response: unknown, args: Record<string, unknown>): { text: string; secret?: string; runId?: number; jobId?: number; chatId?: number };
}

function intArg(args: Record<string, unknown>, name: string): number {
  const value = args[name];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new ActionError(`${name} must be a positive integer`);
  return value;
}

function boolArg(args: Record<string, unknown>, name: string, fallback: boolean): boolean {
  const value = args[name] ?? fallback;
  if (typeof value !== "boolean") throw new ActionError(`${name} must be true or false`);
  return value;
}

function findJob(args: Record<string, unknown>, store: Store): Job {
  const id = intArg(args, "jobId");
  const job = store.getJob(id);
  if (!job) throw new ActionError(`Job #${id} doesn't exist`);
  return job;
}

function findRun(args: Record<string, unknown>, store: Store): Run {
  const id = intArg(args, "runId");
  const run = store.getRun(id);
  if (!run) throw new ActionError(`Run #${id} doesn't exist`);
  return run;
}

/** A job's settings as the API's job body. */
export function jobBody(job: Job): Record<JobField, unknown> {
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
    retries: job.retries,
    catchUp: job.catchUp,
    setupCommand: job.setupCommand ?? "",
    checkCommand: job.checkCommand ?? "",
    checkTimeoutMinutes: job.checkTimeoutMinutes,
    pushBranch: job.pushBranch,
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

/** The job fields an action sets, refusing unknown ones; the API validates their values. */
function jobFields(value: unknown, name: string): Partial<Record<JobField, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ActionError(`${name} must be an object of job fields`);
  const unknown = Object.keys(value).filter((key) => !(JOB_FIELDS as readonly string[]).includes(key));
  if (unknown.length > 0) throw new ActionError(`Unknown job field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`);
  const fields: Partial<Record<JobField, unknown>> = { ...(value as Partial<Record<JobField, unknown>>) };
  if (fields.agent !== undefined && fields.agent !== null && typeof fields.agent !== "string") {
    throw new ActionError('agent must be null (the default), the name of an agent in Settings, or "pi:<model alias>"');
  }
  return fields;
}

/** Synchronous field-limit and consistency checks matching `validateJob`, so invalid cards are caught at proposal time. */
function checkJobFieldsSync(sent: Partial<Record<JobField, unknown>>, existing: Job | null): void {
  const body: Record<string, unknown> = existing ? { ...jobBody(existing), ...sent } : { ...sent };
  const text = (key: string) => (typeof body[key] === "string" ? (body[key] as string).trim() : "");
  const problems: string[] = [];

  const name = text("name");
  if (!name) problems.push("name: Name is required");
  else if (name.length > 80) problems.push("name: Keep the name under 80 characters");

  if (body.description != null && typeof body.description !== "string") problems.push("description: Expected text");
  else if (text("description").length > 1000) problems.push("description: Use up to 1,000 characters");

  const { error: folderError } = normalizeFolder(body.folder);
  if (folderError) problems.push(`folder: ${folderError}`);

  const kind = existing?.kind ?? (body.kind === undefined ? "agent" : body.kind);
  if (kind !== "agent" && kind !== "command") problems.push('kind: Use "agent" or "command"');
  else if (existing && sent.kind !== undefined && sent.kind !== existing.kind) {
    problems.push("kind: A job's kind can't be changed; create a new job");
  }
  const isCommand = kind === "command";

  const command = isCommand ? text("command") : null;
  if (isCommand && !command) problems.push("command: Say what to run");
  if (!isCommand && text("command")) problems.push("command: Only command jobs run a command");
  else if (command && command.length > 4000) problems.push("command: Keep the command under 4,000 characters");

  if (!isCommand && !text("prompt")) problems.push("prompt: Tell the agent what to do");

  if (sent.flow !== undefined) {
    if (isCommand && sent.flow !== null) problems.push("flow: Command jobs don't use this");
    else {
      try { sent.flow = parseJobFlow(sent.flow); }
      catch (error) { problems.push(`flow: ${(error as Error).message}`); }
    }
  }

  if (isCommand) {
    const agentOnly = ["setupCommand", "checkCommand", "watchCommand", "releaseInstructions", "verifyCommand"] as const;
    for (const key of agentOnly) if (text(key)) problems.push(`${key}: Command jobs don't use this`);
    if (body.checkTimeoutMinutes != null && body.checkTimeoutMinutes !== "") problems.push("checkTimeoutMinutes: Command jobs don't use this");
    if (body.pushBranch === true) problems.push("pushBranch: Command jobs don't use this");
    if (body.autoRelease === true) problems.push("autoRelease: Command jobs don't use this");
    if (body.proposeBeforeApproval === true) problems.push("proposeBeforeApproval: Command jobs don't use this");
    if (body.agent != null) problems.push("agent: Command jobs don't use an agent");
  }

  const schedule = text("schedule") || null;
  const scheduleProblem = schedule ? cronError(schedule) : null;
  if (scheduleProblem) problems.push(`schedule: ${scheduleProblem}`);

  const timeoutMinutes = Number(body.timeoutMinutes ?? 30);
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 1440) {
    problems.push("timeoutMinutes: Use a whole number of minutes from 1 to 1440");
  }

  const retries = Number(body.retries ?? DEFAULT_RETRIES);
  if (!Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES) {
    problems.push(`retries: Use a whole number from 0 to ${MAX_RETRIES}`);
  }

  const watchCommand = text("watchCommand") || null;
  if (watchCommand && watchCommand.length > 4000) problems.push("watchCommand: Keep the watch command under 4,000 characters");

  const releaseInstructions = text("releaseInstructions") || null;
  if (releaseInstructions && releaseInstructions.length > MAX_INSTRUCTIONS) {
    problems.push(`releaseInstructions: Keep the release instructions under ${MAX_INSTRUCTIONS.toLocaleString("en-US")} characters`);
  }

  const verifyCommand = text("verifyCommand") || null;
  if (verifyCommand && verifyCommand.length > 4000) problems.push("verifyCommand: Keep the verify command under 4,000 characters");
  if (verifyCommand && !releaseInstructions) problems.push("verifyCommand: Add release instructions first");

  const setupCommand = isCommand ? null : (text("setupCommand") || null);
  if (setupCommand && setupCommand.length > 4000) problems.push("setupCommand: Keep the setup command under 4,000 characters");

  const checkCommand = text("checkCommand") || null;
  if (checkCommand && checkCommand.length > 4000) problems.push("checkCommand: Keep the check command under 4,000 characters");

  if (!isCommand && body.checkTimeoutMinutes !== undefined && body.checkTimeoutMinutes !== null && body.checkTimeoutMinutes !== "") {
    const ct = Number(body.checkTimeoutMinutes);
    if (!Number.isInteger(ct) || ct < 1 || ct > 1440) {
      problems.push("checkTimeoutMinutes: Use a whole number of minutes from 1 to 1440");
    }
  }
  if (body.autoReverify === true && !verifyCommand) problems.push("autoReverify: Add a verify command first");
  const autoRelease = body.autoRelease === true;
  if (autoRelease && !releaseInstructions) {
    problems.push("autoRelease: Add release instructions first");
  } else if (autoRelease && !checkCommand && (!existing || "autoRelease" in sent || "checkCommand" in sent)) {
    problems.push("autoRelease: Add a check command first: automatic releases need a passing check");
  } else if (autoRelease && !verifyCommand && (!existing || "autoRelease" in sent || "verifyCommand" in sent)) {
    problems.push("autoRelease: Add a verify command first: automatic releases need one that checks the release is live");
  }

  if (problems.length > 0) throw new ActionError(problems.join("; "));
}

/** Empty strings and null both mean "none" for a job's optional text fields. */
const same = (a: unknown, b: unknown) => (a ?? "") === (b ?? "");
const sameField = (field: JobField, a: unknown, b: unknown) =>
  field === "flow" ? JSON.stringify(a) === JSON.stringify(b) : same(a, b);

const label = (job: Job) => `job #${job.id} "${job.name}"`;

const updateJobTitle = (job: Job, changed: JobField[], fields: Partial<Record<JobField, unknown>>): string => {
  if (changed.length === 1 && changed[0] === "enabled") return `${fields.enabled ? "Resume" : "Pause"} ${label(job)}`;
  if (changed.length === 1 && changed[0] === "folder") {
    const dest = normalizeFolder(fields.folder).folder;
    return dest ? `Move ${label(job)} to folder "${dest}"` : `Remove ${label(job)} from folder "${job.folder}"`;
  }
  return `Change ${label(job)}: ${changed.join(", ")}`;
};

function runLabel(run: Run, store: Store): string {
  const job = store.getJob(run.jobId);
  return `run #${run.id}${job ? ` of ${label(job)}` : ""}`;
}

const settingsBody = (settings: Settings) => ({
  defaultAgent: settings.defaultAgent,
  agents: settings.agents,
  maxConcurrent: settings.maxConcurrent,
  notifyCommand: settings.notifyCommand,
  publicUrl: settings.publicUrl,
});

function settingsChanges(args: Record<string, unknown>, settings: Settings) {
  const value = args.changes;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ActionError("changes must be an object");
  const { defaultAgent, maxConcurrent, agents, notifyCommand, publicUrl, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw new ActionError(`Unknown setting: ${Object.keys(rest).join(", ")}`);
  const next = structuredClone(settingsBody(settings)) as ReturnType<typeof settingsBody>;
  const changes: ChatAction["changes"] = [];
  if (defaultAgent !== undefined) {
    if (typeof defaultAgent !== "string") throw new ActionError("defaultAgent must be the name of an agent");
    if (defaultAgent !== settings.defaultAgent) changes.push({ field: "defaultAgent", before: settings.defaultAgent, after: defaultAgent });
    next.defaultAgent = defaultAgent;
  }
  if (maxConcurrent !== undefined) {
    if (maxConcurrent !== settings.maxConcurrent) changes.push({ field: "maxConcurrent", before: settings.maxConcurrent, after: maxConcurrent });
    next.maxConcurrent = maxConcurrent as number;
  }
  for (const [field, after] of [["notifyCommand", notifyCommand], ["publicUrl", publicUrl]] as const) {
    if (after === undefined) continue;
    if (after !== null && typeof after !== "string") throw new ActionError(`${field} must be a string or null`);
    const cleaned = after ? after.trim() || null : null;
    if (field === "notifyCommand" && cleaned && cleaned.length > 4000) throw new ActionError("notifyCommand: Keep the notify command under 4,000 characters");
    if (field === "publicUrl" && cleaned && !/^https?:\/\/[^\s]+$/.test(cleaned)) throw new ActionError("publicUrl: Use an http:// or https:// address");
    if (cleaned !== settings[field]) changes.push({ field, before: settings[field], after: cleaned });
    next[field] = cleaned;
  }
  if (agents !== undefined) {
    if (!agents || typeof agents !== "object" || Array.isArray(agents)) throw new ActionError("agents must map agent ids to {command} (or null to remove one)");
    for (const [id, entry] of Object.entries(agents)) {
      const before = Object.hasOwn(settings.agents, id) ? settings.agents[id]!.command : null;
      if (entry === null) {
        if (isBuiltinAgent(id)) throw new ActionError(`The built-in agent ${id} can't be removed`);
        if (before === null) throw new ActionError(`There is no agent named ${id}`);
        changes.push({ field: `agents.${id}`, before, after: null });
        delete next.agents[id];
        continue;
      }
      const command = (entry as { command?: unknown }).command;
      if (typeof command !== "string") throw new ActionError(`agents.${id}.command must be a string`);
      if (command !== before) changes.push({ field: `agents.${id}.command`, before, after: command });
      next.agents[id] = { command };
    }
  }
  if (changes.length === 0) throw new ActionError("These settings are already in place");
  return { next, changes };
}

/**
 * The items a close_items action names, one per item whatever run named it, and those of them it would
 * close or reopen (the rest are there already). Refused when one can't be: the card lists what applying changes.
 */
function bulkCloseTargets(args: Record<string, unknown>, store: Store) {
  const ids = args.runIds;
  if (!Array.isArray(ids) || ids.length === 0) throw new ActionError("runIds must list the runs whose items to close");
  if (ids.length > MAX_BULK_ITEMS) throw new ActionError(`At most ${MAX_BULK_ITEMS} items at once`);
  const closed = boolArg(args, "closed", true);
  const items = new Map<number, { runId: number; job: Job | null; runs: Run[]; work: Run }>();
  for (const id of ids) {
    const run = findRun({ runId: id }, store);
    if (items.has(run.itemId)) continue;
    const runs = store.itemRuns(run.itemId);
    const target = closableWork(runs);
    if ("reason" in target) throw new ActionError(`Run #${run.id}'s item can't be ${closed ? "closed" : "reopened"} here: ${target.reason}`);
    items.set(run.itemId, { runId: run.id, job: store.getJob(run.jobId), runs, work: target.work });
  }
  const targets = [...items.values()].filter(({ work }) => (work.closedAt !== null) !== closed);
  if (targets.length === 0) throw new ActionError(`These items are already ${closed ? "closed" : "open"}`);
  return { closed, items: [...items.values()], targets };
}

/**
 * Validates and resolves 2+ items from the same repository and base branch for a `batch_items` action card.
 */
function batchTargets(args: Record<string, unknown>, store: Store) {
  const ids = args.runIds;
  if (!Array.isArray(ids) || ids.length < 2) throw new ActionError("runIds must list at least 2 runs whose items to combine");
  if (ids.length > MAX_BULK_ITEMS) throw new ActionError(`At most ${MAX_BULK_ITEMS} items at once`);
  const entries: { runId: number; itemId: number; job: Job; runs: Run[]; latestWork: Run; withChanges: boolean }[] = [];
  const seen = new Set<number>();
  for (const id of ids) {
    const run = findRun({ runId: id }, store);
    if (seen.has(run.itemId)) continue;
    seen.add(run.itemId);
    const job = store.getJob(run.jobId);
    if (!job) throw new ActionError(`Job #${run.jobId} for run #${run.id} doesn't exist`);
    if (job.kind === "command" || run.mode === "command") {
      throw new ActionError(`Run #${run.id} belongs to command ${label(job)}, which can't be combined into a worktree batch`);
    }
    const runs = store.itemRuns(run.itemId);
    const batch = store.batchFor(run.itemId);
    if (batch && (batch.id === run.itemId || batch.outcome !== "split")) throw new ActionError(`Review batch #${batch.id} instead`);
    if (runs.some((r) => r.status === "queued" || r.status === "running")) {
      throw new ActionError(`Run #${run.id}'s item already has a run in progress`);
    }
    const latestWork = runs.filter((r) => !NON_WORK_MODES.includes(r.mode)).at(-1) ?? runs.at(-1)!;
    if (runs.some((r) => RELEASE_MODES.includes(r.mode)) || latestWork.closedAt || latestWork.status === "canceled") {
      throw new ActionError(`Run #${run.id}'s item is already in or past release`);
    }
    const withChanges = runs.some((r) => Boolean(r.branch) && (r.commits ?? 0) > 0);
    entries.push({ runId: run.id, itemId: run.itemId, job, runs, latestWork, withChanges });
  }
  if (entries.length < 2) throw new ActionError("Select at least 2 distinct items to combine");
  const repoKey = directoryKey(entries[0]!.job.repoPath);
  const branchKey = baseBranch(entries[0]!.job.baseRef);
  for (const entry of entries.slice(1)) {
    if (directoryKey(entry.job.repoPath) !== repoKey) {
      throw new ActionError("batch_items requires items from the same repository");
    }
    if (entry.job.id !== entries[0]!.job.id) throw new ActionError("Combine items from one job so check and release policies match");
    if (baseBranch(entry.job.baseRef) !== branchKey) {
      throw new ActionError(`batch_items requires the same base branch (${entries[0]!.job.baseRef} vs ${entry.job.baseRef})`);
    }
  }
  const primary = entries[0]!;
  if (!primary.job.enabled) throw new ActionError(`${label(primary.job)} is paused; resume it first`);
  let note: string | undefined;
  if (args.instructions !== undefined && args.instructions !== null) {
    if (typeof args.instructions !== "string") throw new ActionError("instructions must be a string");
    if (args.instructions.trim().length > MAX_INSTRUCTIONS) {
      throw new ActionError(`instructions: Keep it under ${MAX_INSTRUCTIONS.toLocaleString("en-US")} characters`);
    }
    note = args.instructions.trim() || undefined;
  }
  const agent = optionalRunAgent(args, primary.job, store);
  return { entries, primary, note, agent };
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Commits an item left on a branch, from its runs. */
const itemCommits = (runs: Run[]) => [...runs].reverse().find((run) => (run.commits ?? 0) > 0)?.commits ?? 0;

/** What closing an item would set aside, for its line on a card: how its newest work ended, what it concluded, and commits waiting on its branch. */
function workLine(runs: Run[], work: Run): string {
  const verdict = work.mode === "command" ? "unknown" : parseVerdict(work.summary);
  const parts = [`${work.status.replace("_", " ")}${work.error ? `: ${work.error}` : ""}`];
  if (verdict !== "unknown") parts.push(verdict.replace("_", " "));
  const commits = itemCommits(runs);
  if (commits > 0) parts.push(`${plural(commits, "commit")} on its branch`);
  return parts.join(" · ");
}

const watchSummary = (response: unknown) => {
  const result = response as { runs: Run[]; seen: number; error: string | null };
  const started = result.runs.length ? `started run${result.runs.length > 1 ? "s" : ""} ${result.runs.map((r) => `#${r.id}`).join(", ")}` : "no new items";
  return `Checked the watch: ${started}${result.error ? `; ${result.error}` : ""}`;
};

const MAX_SESSION_DIRS = 20;

function sessionDirs(args: Record<string, unknown>): string[] {
  const raw: unknown[] = [];
  if (args.allowedDirs !== undefined) {
    if (!Array.isArray(args.allowedDirs)) throw new ActionError("allowedDirs must be an array of directory paths");
    raw.push(...args.allowedDirs);
  }
  if (args.cwd !== undefined && args.cwd !== null) {
    if (typeof args.cwd !== "string") throw new ActionError("cwd must be a directory path");
    raw.unshift(args.cwd);
  }
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) throw new ActionError("Each folder path must be a non-empty string");
    const expanded = item.trim().replace(/^~(?=$|\/)/, os.homedir());
    if (!path.isAbsolute(expanded)) throw new ActionError(`Use an absolute path: ${item}`);
    const normalized = path.resolve(expanded);
    let isDir = false;
    try {
      isDir = statSync(normalized).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw new ActionError(`Not an existing directory: ${normalized}`);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      dirs.push(normalized);
    }
  }
  if (dirs.length === 0) throw new ActionError("Provide cwd or allowedDirs with at least one existing directory");
  if (dirs.length > MAX_SESSION_DIRS) throw new ActionError(`At most ${MAX_SESSION_DIRS} folders at once`);
  return dirs;
}

const MAX_ORGANIZE_MOVES = 200;

function organizeTargets(args: Record<string, unknown>, store: Store) {
  const raw = args.moves;
  if (!Array.isArray(raw) || raw.length === 0) throw new ActionError("moves must list at least one {jobId, folder} entry");
  if (raw.length > MAX_ORGANIZE_MOVES) throw new ActionError(`At most ${MAX_ORGANIZE_MOVES} jobs at once`);
  const all: { job: Job; from: string | null; to: string | null }[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new ActionError("Each move must be {jobId, folder}");
    const entry = item as Record<string, unknown>;
    const job = findJob(entry, store);
    if (seen.has(job.id)) throw new ActionError(`Job #${job.id} is listed more than once`);
    const { folder, error } = normalizeFolder(entry.folder);
    if (error) throw new ActionError(`folder: ${error}`);
    seen.add(job.id);
    all.push({ job, from: job.folder, to: folder });
  }
  const targets = all.filter(({ from, to }) => from !== to);
  if (targets.length === 0) throw new ActionError("These jobs are already in those folders");
  return { all, targets };
}

function optionalRunAgent(args: Record<string, unknown>, job: Job | null, store: Store): string | undefined {
  if (args.agent === undefined || args.agent === null) return undefined;
  if (job?.kind === "command") throw new ActionError("Command jobs don't use an agent");
  const settings = store.getSettings();
  const value = typeof args.agent === "string" ? args.agent.trim() : "";
  if (!value || agentCommand(settings.agents, value) === null) {
    throw new ActionError(`Choose one of ${Object.keys(settings.agents).join(", ")}, "pi:<model alias>", or omit agent for the default`);
  }
  return value;
}

const DEFINITIONS: Record<string, Definition> = {
  create_job: {
    help: `create_job {"job": {name, repoPath, prompt, ...fields}, "checkWatchAfter"?: true, "runAfter"?: true}: new agent job (or {"kind": "command", name, repoPath, command} for a shell job). Fields: ${JOB_FIELDS.join(", ")}.`,
    plan(args) {
      const fields = jobFields(args.job, "job");
      checkJobFieldsSync(fields, null);
      const checkWatchAfter = boolArg(args, "checkWatchAfter", false);
      const runAfter = boolArg(args, "runAfter", false);
      if (checkWatchAfter && runAfter) throw new ActionError("Use checkWatchAfter or runAfter, not both");
      const hasWatch = typeof fields.watchCommand === "string" && fields.watchCommand.trim().length > 0;
      const usesPayload = typeof fields.prompt === "string" && fields.prompt.includes("{{payload}}");
      if (checkWatchAfter && !hasWatch) throw new ActionError("checkWatchAfter requires a watchCommand");
      if (runAfter && (hasWatch || usesPayload)) {
        throw new ActionError("Use checkWatchAfter: true for a watch job, or omit runAfter when the prompt expects {{payload}}");
      }
      if ((checkWatchAfter || runAfter) && fields.enabled === false) {
        throw new ActionError("Cannot run or check a job created in the paused state");
      }
      const changed = JOB_FIELDS.filter((field) => fields[field] !== undefined && (field !== "flow" || fields.flow !== null));
      const changes = changed.map((field) => ({ field: String(field), before: null as unknown, after: fields[field] }));
      if (checkWatchAfter) changes.push({ field: "checkWatchAfter", before: null, after: true });
      if (runAfter) changes.push({ field: "runAfter", before: null, after: true });
      const suffix = checkWatchAfter ? " and check its watch" : runAfter ? " and run it now" : "";
      return {
        title: `Create job "${String(fields.name ?? "")}"${suffix}`,
        changes,
        // A new job names its repository, which isn't a move: only flows, commands, pushes and webhooks count.
        risky: changed.some((field) => field !== "repoPath" && RISKY_JOB_FIELDS.has(field) && fields[field] !== null && fields[field] !== "" && fields[field] !== false),
        basis: null,
      };
    },
    request: (args) => {
      const fields = jobFields(args.job, "job");
      checkJobFieldsSync(fields, null);
      return {
        method: "POST",
        path: "/api/jobs",
        body: {
          ...fields,
          ...(args.checkWatchAfter === true ? { checkWatchAfter: true } : {}),
          ...(args.runAfter === true ? { runAfter: true } : {}),
        },
      };
    },
    outcome: (response) => {
      const job = response as Job & { initialRun?: Run | null; initialWatch?: { runs: Run[]; seen: number; error: string | null } | null };
      if (job.initialRun) {
        return { text: `Created job #${job.id} "${job.name}" and started run #${job.initialRun.id}`, jobId: job.id, runId: job.initialRun.id };
      }
      if (job.initialWatch) {
        const firstRun = job.initialWatch.runs[0];
        return {
          text: `Created job #${job.id} "${job.name}" (${watchSummary(job.initialWatch).toLowerCase()})`,
          jobId: job.id,
          ...(firstRun ? { runId: firstRun.id } : {}),
        };
      }
      return { text: `Created job #${job.id} "${job.name}"`, jobId: job.id };
    },
  },
  append_requirement: {
    help: 'append_requirement {"jobId", "text"}: propose adding a standing acceptance criterion for an enabled workspace. Never for commands, permissions, or one-off requests. Unsupported capabilities are requests, not implemented checks.',
    plan(args, store) {
      const job = findJob(args, store);
      const policy = workspacePolicy(store, job.id);
      if (!policy.enabled || policy.archived) throw new ActionError("Enable this job's workspace first");
      const brief = approvedBrief(store, job.id);
      const text = args.text;
      if (typeof text !== "string" || !text.trim() || text.includes("\0") || Buffer.byteLength(text) > 4000 ||
        Buffer.byteLength(brief + "\n\n" + text) > 32768) throw new ActionError("Use a shorter plain-text requirement");
      return {
        title: `Add standing requirement to ${label(job)}`,
        changes: [{ field: "Append to specification", before: null, after: text.trim() }],
        risky: true,
        basis: createHash("sha256").update(JSON.stringify([job.updatedAt, policy, brief])).digest("hex"),
      };
    },
    request(args, store) {
      const job = findJob(args, store);
      return { method: "POST", path: `/api/jobs/${job.id}/workspace/requirement`, body: {
        text: args.text, brief: approvedBrief(store, job.id),
      } };
    },
    outcome: (_response, args) => ({ text: "Added to standing requirements", jobId: Number(args.jobId) }),
  },
  update_job: {
    help: `update_job {"jobId", "changes": {job fields}}: change a job; only the given fields change. Pause with {"enabled": false}.`,
    plan(args, store) {
      const job = findJob(args, store);
      const fields = jobFields(args.changes, "changes");
      checkJobFieldsSync(fields, job);
      const before = jobBody(job);
      const nextValue = (field: JobField) => (field === "folder" ? normalizeFolder(fields.folder).folder : fields[field]);
      const changed = JOB_FIELDS.filter((field) => fields[field] !== undefined && !sameField(field, before[field], nextValue(field)));
      if (changed.length === 0) throw new ActionError(`${label(job)} already has these settings`);
      return {
        title: updateJobTitle(job, changed, fields),
        changes: changed.map((field) => ({ field, before: before[field], after: nextValue(field) })),
        risky: changed.some((field) => RISKY_JOB_FIELDS.has(field)),
        basis: changed.includes("flow") ? createHash("sha256").update(JSON.stringify([job.updatedAt, before])).digest("hex") : job.updatedAt,
      };
    },
    request(args, store) {
      const job = findJob(args, store);
      const fields = jobFields(args.changes, "changes");
      checkJobFieldsSync(fields, job);
      return { method: "PUT", path: `/api/jobs/${job.id}`, body: { ...jobBody(job), ...fields } };
    },
    outcome: (response) => {
      const job = response as Job;
      return { text: `Saved job #${job.id} "${job.name}"`, jobId: job.id };
    },
  },
  organize_jobs: {
    help: `organize_jobs {"moves": [{"jobId", "folder": "Folder" | null}, ...]}: move one or more jobs into folders (or null to unfile) in one card; folders are created automatically.`,
    plan(args, store) {
      const { all, targets } = organizeTargets(args, store);
      const destFolders = new Set(targets.map((t) => t.to).filter((f): f is string => f !== null));
      const unfilingCount = targets.filter((t) => t.to === null).length;
      const title =
        destFolders.size === 1 && unfilingCount === 0
          ? `Move ${plural(targets.length, "job")} to folder "${[...destFolders][0]}"`
          : destFolders.size === 0
            ? `Remove ${plural(targets.length, "job")} from folders`
            : `Organize ${plural(targets.length, "job")} into ${plural(destFolders.size, "folder")}`;
      return {
        title,
        changes: [
          {
            field: "moves",
            before: null,
            after: targets
              .map(({ job, from, to }) => `#${job.id} ${job.name}: ${from ?? "(unfiled)"} → ${to ?? "(unfiled)"}`)
              .join("\n"),
          },
        ],
        risky: false,
        basis: createHash("sha256")
          .update(all.map(({ job }) => `${job.id}:${job.folder ?? ""}`).join(" "))
          .digest("hex"),
      };
    },
    request(args, store) {
      const { targets } = organizeTargets(args, store);
      return {
        method: "POST",
        path: "/api/jobs/organize",
        body: { moves: targets.map(({ job, to }) => ({ jobId: job.id, folder: to })) },
      };
    },
    outcome(response) {
      const { changed } = response as { changed: number };
      return { text: `Organized ${plural(changed, "job")}` };
    },
  },
  rename_folder: {
    help: `rename_folder {"from": "Old", "to": "New" | null}: rename or merge a job folder (pass null to remove the folder and unfile its jobs).`,
    plan(args, store) {
      const fromRes = normalizeFolder(args.from);
      if (fromRes.error) throw new ActionError(`from: ${fromRes.error}`);
      if (!fromRes.folder) throw new ActionError("from must name an existing folder");
      const toRes = normalizeFolder(args.to);
      if (toRes.error) throw new ActionError(`to: ${toRes.error}`);
      const from = fromRes.folder;
      const to = toRes.folder;
      if (from === to) throw new ActionError(`Folder is already named "${from}"`);
      const allJobs = store.listJobs();
      const jobs = allJobs.filter((j) => j.folder === from && !workspacePolicy(store, j.id).archived);
      if (jobs.length === 0) throw new ActionError(`No jobs are in folder "${from}"`);
      const merging = to !== null && allJobs.some((j) => j.folder === to);
      const title =
        to === null
          ? `Remove folder "${from}" (${plural(jobs.length, "job")})`
          : merging
            ? `Merge folder "${from}" into "${to}" (${plural(jobs.length, "job")})`
            : `Rename folder "${from}" to "${to}" (${plural(jobs.length, "job")})`;
      return {
        title,
        changes: [
          { field: "folder", before: from, after: to },
          { field: "jobs", before: null, after: jobs.map((j) => `#${j.id} ${j.name}`).join(", ") },
        ],
        risky: false,
        basis: createHash("sha256")
          .update(`${from}:${jobs.map((j) => j.id).join(",")}`)
          .digest("hex"),
      };
    },
    request(args, store) {
      const from = normalizeFolder(args.from).folder!;
      return {
        method: "POST",
        path: "/api/jobs/folders/rename",
        body: { from, to: normalizeFolder(args.to).folder, expectedJobIds: store.folderJobIds(from) },
      };
    },
    outcome(response, args) {
      const { changed } = response as { changed: number };
      const from = normalizeFolder(args.from).folder!;
      const to = normalizeFolder(args.to).folder;
      return {
        text: to === null ? `Removed folder "${from}" (${plural(changed, "job")} unfiled)` : `Moved ${plural(changed, "job")} from "${from}" to "${to}"`,
      };
    },
  },
  delete_job: {
    help: `delete_job {"jobId"}: delete a job and its run history (its branches stay).`,
    plan(args, store) {
      const job = findJob(args, store);
      return { title: `Delete ${label(job)} and its run history`, changes: [], risky: true, basis: job.updatedAt };
    },
    request: (args, store) => ({ method: "DELETE", path: `/api/jobs/${findJob(args, store).id}` }),
    outcome: (_response, args) => ({ text: `Deleted job #${String(args.jobId)}` }),
  },
  run_job: {
    help: `run_job {"jobId", "payload"?, "allowEmptyPayload"?: true, "agent"?}: run now (for watch jobs, prefer check_watch).`,
    plan(args, store) {
      const job = findJob(args, store);
      const agent = optionalRunAgent(args, job, store);
      const hasPayload = args.payload !== undefined && args.payload !== null && String(args.payload).trim() !== "";
      const allowEmpty = boolArg(args, "allowEmptyPayload", false);
      if (!hasPayload && !allowEmpty && job.kind === "agent" && (job.watchCommand || job.prompt.includes("{{payload}}"))) {
        throw new ActionError(
          job.watchCommand
            ? `${label(job)} uses a watch command; propose check_watch instead, or pass payload / allowEmptyPayload: true`
            : `${label(job)} expects {{payload}}; pass payload or allowEmptyPayload: true`,
        );
      }
      const changes: ChatAction["changes"] = [];
      if (agent) changes.push({ field: "agent", before: job.agent ?? store.getSettings().defaultAgent, after: agent });
      if (hasPayload) changes.push({ field: "payload", before: null, after: typeof args.payload === "string" ? args.payload : JSON.stringify(args.payload) });
      return { title: `Run ${label(job)} now${agent ? ` with ${agent}` : ""}`, changes, risky: false, basis: null };
    },
    request: (args, store) => {
      const job = findJob(args, store);
      const agent = optionalRunAgent(args, job, store);
      return {
        method: "POST",
        path: `/api/jobs/${job.id}/run`,
        body: {
          ...(args.payload !== undefined ? { payload: args.payload } : {}),
          ...(args.allowEmptyPayload === true ? { allowEmptyPayload: true } : {}),
          ...(agent ? { agent } : {}),
        },
      };
    },
    outcome: (response) => {
      const run = response as Run;
      return { text: `Started run #${run.id}`, runId: run.id, jobId: run.jobId };
    },
  },
  check_watch: {
    help: `check_watch {"jobId"}: run a watch job's watch command now.`,
    plan(args, store) {
      const job = findJob(args, store);
      if (!job.watchCommand) throw new ActionError(`${label(job)} has no watch command`);
      return { title: `Check ${label(job)}'s watch now`, changes: [], risky: false, basis: null };
    },
    request: (args, store) => ({ method: "POST", path: `/api/jobs/${findJob(args, store).id}/watch` }),
    outcome: (response) => ({ text: watchSummary(response) }),
  },
  rotate_webhook_token: {
    help: `rotate_webhook_token {"jobId"}: replace a job's webhook token; callers using the old one stop working. The new token is shown to the owner only.`,
    plan(args, store) {
      const job = findJob(args, store);
      if (!job.webhookToken) throw new ActionError(`${label(job)}'s webhook is off`);
      return { title: `Replace ${label(job)}'s webhook token`, changes: [], risky: true, basis: job.updatedAt };
    },
    request: (args, store) => ({ method: "POST", path: `/api/jobs/${findJob(args, store).id}/webhook-token` }),
    outcome: (response) => ({ text: "Replaced the webhook token (shown once on this card)", secret: (response as Job).webhookToken ?? undefined }),
  },
  follow_up: {
    help: `follow_up {"runId", "instructions", "mode"?: "ask", "agent"?}: message an item's agent ("ask" answers read-only).`,
    plan(args, store) {
      const run = findRun(args, store);
      const job = store.getJob(run.jobId);
      if (job?.kind === "command" || run.mode === "command") throw new ActionError("A command job's runs have no agent to follow up with");
      const agent = optionalRunAgent(args, job, store);
      if (typeof args.instructions !== "string" || !args.instructions.trim()) throw new ActionError("instructions must say what the agent should do");
      if (args.instructions.trim().length > MAX_INSTRUCTIONS) {
        throw new ActionError(`instructions: Keep it under ${MAX_INSTRUCTIONS.toLocaleString("en-US")} characters`);
      }
      const mode = args.mode ?? "change";
      if (mode !== "change" && mode !== "ask") throw new ActionError('mode must be "change" or "ask"');
      const latest = store.itemRuns(run.itemId).at(-1)!;
      const beforeAgent = latest.agentOverride ? latest.agent : (job?.agent ?? store.getSettings().defaultAgent);
      return {
        title: `${mode === "ask" ? "Ask about" : "Message"} ${runLabel(run, store)}'s item${agent ? ` with ${agent}` : ""}`,
        changes: [
          ...(agent ? [{ field: "agent", before: beforeAgent, after: agent }] : []),
          { field: "instructions", before: null, after: args.instructions.trim() },
        ],
        risky: false,
        basis: null,
      };
    },
    request(args, store) {
      // The item's newest run, which the UI's composer follows up on too.
      const run = findRun(args, store);
      const job = store.getJob(run.jobId);
      const agent = optionalRunAgent(args, job, store);
      const latest = store.itemRuns(run.itemId).at(-1)!;
      return {
        method: "POST",
        path: `/api/runs/${latest.id}/follow-up`,
        body: { instructions: args.instructions, mode: args.mode ?? "change", ...(agent ? { agent } : {}) },
      };
    },
    outcome: (response) => {
      const run = response as Run;
      return { text: `Started run #${run.id}`, runId: run.id, jobId: run.jobId };
    },
  },
  approve_run: {
    help: `approve_run {"runId", "instructions"?, "agent"?}: approve a waiting run (optional start note or agent override).`,
    plan(args, store) {
      const run = findRun(args, store);
      if (run.status !== "awaiting_approval") throw new ActionError(`Run #${run.id} isn't waiting for approval (it is ${run.status})`);
      const job = store.getJob(run.jobId);
      const agent = optionalRunAgent(args, job, store);
      let note: string | undefined;
      if (args.instructions !== undefined && args.instructions !== null) {
        if (typeof args.instructions !== "string") throw new ActionError("instructions must be a string");
        if (args.instructions.trim().length > MAX_INSTRUCTIONS) {
          throw new ActionError(`instructions: Keep it under ${MAX_INSTRUCTIONS.toLocaleString("en-US")} characters`);
        }
        note = args.instructions.trim() || undefined;
      }
      const beforeAgent = run.agentOverride ? run.agent : (job?.agent ?? store.getSettings().defaultAgent);
      const changes: ChatAction["changes"] = [
        ...(agent ? [{ field: "agent", before: beforeAgent, after: agent }] : []),
        ...(note ? [{ field: "instructions", before: null, after: note }] : []),
      ];
      return { title: `Approve ${runLabel(run, store)}${agent ? ` with ${agent}` : ""}`, changes, risky: false, basis: null };
    },
    request: (args, store) => {
      const run = findRun(args, store);
      const job = store.getJob(run.jobId);
      const agent = optionalRunAgent(args, job, store);
      const note = typeof args.instructions === "string" && args.instructions.trim() ? args.instructions.trim() : undefined;
      return {
        method: "POST",
        path: `/api/runs/${run.id}/approve`,
        ...(agent || note ? { body: { ...(note ? { instructions: note } : {}), ...(agent ? { agent } : {}) } } : {}),
      };
    },
    outcome: (response) => {
      const run = response as Run;
      return { text: `Approved run #${run.id}`, runId: run.id, jobId: run.jobId };
    },
  },
  propose_run: {
    help: `propose_run {"runId", "instructions"?, "agent"?}: run a read-only first-look proposal on a waiting run (optional note or agent override).`,
    plan(args, store) {
      const run = findRun(args, store);
      if (run.status !== "awaiting_approval") throw new ActionError(`Run #${run.id} isn't waiting for approval (it is ${run.status})`);
      const job = store.getJob(run.jobId);
      if (job?.kind === "command" || run.mode === "command") throw new ActionError("Command jobs don't have an agent to write a proposal");
      const agent = optionalRunAgent(args, job, store);
      let note: string | undefined;
      if (args.instructions !== undefined && args.instructions !== null) {
        if (typeof args.instructions !== "string") throw new ActionError("instructions must be a string");
        if (args.instructions.trim().length > MAX_INSTRUCTIONS) {
          throw new ActionError(`instructions: Keep it under ${MAX_INSTRUCTIONS.toLocaleString("en-US")} characters`);
        }
        note = args.instructions.trim() || undefined;
      }
      const beforeAgent = run.agentOverride ? run.agent : (job?.agent ?? store.getSettings().defaultAgent);
      const changes: ChatAction["changes"] = [
        ...(agent ? [{ field: "agent", before: beforeAgent, after: agent }] : []),
        ...(note ? [{ field: "instructions", before: null, after: note }] : []),
      ];
      return { title: `Run read-only proposal on ${runLabel(run, store)}${agent ? ` with ${agent}` : ""}`, changes, risky: false, basis: null };
    },
    request(args, store) {
      const run = findRun(args, store);
      const job = store.getJob(run.jobId);
      const agent = optionalRunAgent(args, job, store);
      const note = typeof args.instructions === "string" && args.instructions.trim() ? args.instructions.trim() : undefined;
      return {
        method: "POST",
        path: `/api/runs/${run.id}/propose`,
        ...(agent || note ? { body: { ...(note ? { instructions: note } : {}), ...(agent ? { agent } : {}) } } : {}),
      };
    },
    outcome(response) {
      const run = response as Run;
      return { text: `Queued proposal run #${run.id}`, runId: run.id, jobId: run.jobId };
    },
  },
  batch_items: {
    help: `batch_items {"runIds": [primaryRunId, ...otherRunIds], "instructions"?, "agent"?}: hold 2+ open items of one job for one combined worktree run and manual review.`,
    plan(args, store) {
      const { entries, primary, note, agent } = batchTargets(args, store);
      const repoLabel = path.basename(primary.job.repoPath) || primary.job.repoPath;
      const beforeAgent = primary.runs.at(-1)!.agentOverride
        ? primary.runs.at(-1)!.agent
        : (primary.job.agent ?? store.getSettings().defaultAgent);
      const changes: ChatAction["changes"] = [
        {
          field: "items",
          before: null,
          after: entries
            .map(({ runId, itemId, job, runs, latestWork }) => {
              const role = itemId === primary.itemId ? "primary" : "bundled";
              const state = runs.some((r) => r.status === "awaiting_approval") ? "awaiting approval" : workLine(runs, latestWork);
              return `run #${runId} (${role}) · ${summarizePayload(runs[0]!.payload) ?? job.name} · ${state}`;
            })
            .join("\n"),
        },
        ...(agent ? [{ field: "agent", before: beforeAgent, after: agent }] : []),
        ...(note ? [{ field: "instructions", before: null, after: note }] : []),
      ];
      return {
        title: `Combine ${plural(entries.length, "item")} in ${repoLabel} into a new batch for manual review${agent ? ` with ${agent}` : ""}`,
        changes,
        risky: false,
        basis: createHash("sha256")
          .update(entries.map(({ itemId, runs, latestWork }) => `${itemId}:${runs.at(-1)!.id}:${runs.at(-1)!.status}:${latestWork.closedAt !== null}`).join(" "))
          .digest("hex"),
      };
    },
    request(args, store) {
      const { entries, note, agent } = batchTargets(args, store);
      return {
        method: "POST",
        path: "/api/items/batch",
        body: {
          runIds: entries.map((e) => e.runId),
          ...(note ? { instructions: note } : {}),
          ...(agent ? { agent } : {}),
        },
      };
    },
    outcome(response) {
      const res = response as { run: Run; primaryItemId: number; bundledItemIds: number[] };
      return {
        text: `Started combined run #${res.run.id} on item #${res.primaryItemId} (bundled ${res.bundledItemIds.map((id) => `#${id}`).join(", ")})`,
        runId: res.run.id,
        jobId: res.run.jobId,
      };
    },
  },
  cancel_run: {
    help: `cancel_run {"runId"}: dismiss a run waiting for approval, cancel a queued one or stop a running one.`,
    plan(args, store) {
      const run = findRun(args, store);
      if (!["awaiting_approval", "queued", "running"].includes(run.status)) throw new ActionError(`Run #${run.id} has already finished`);
      const verb = run.status === "awaiting_approval" ? "Dismiss" : run.status === "queued" ? "Cancel" : "Stop";
      return { title: `${verb} ${runLabel(run, store)}`, changes: [], risky: false, basis: null };
    },
    request: (args, store) => ({ method: "POST", path: `/api/runs/${findRun(args, store).id}/cancel` }),
    outcome: (response) => ({ text: `Run #${(response as Run).id}: ${(response as Run).status}` }),
  },
  release: {
    help: `release {"runId"}: release the item's result using the job's releaseInstructions.`,
    plan(args, store) {
      const run = findRun(args, store);
      const job = store.getJob(run.jobId);
      if (!job?.releaseInstructions) throw new ActionError("This job has no release instructions");
      return {
        title: `Release ${runLabel(run, store)}'s item`,
        changes: [{ field: "releaseInstructions", before: null, after: job.releaseInstructions }],
        risky: true,
        // Refused once the job or the item changed: a new run, or new commits, since the proposal.
        basis: `${job.updatedAt} ${store.itemRuns(run.itemId).at(-1)!.id} ${itemHeadCommit(store.itemRuns(run.itemId)) ?? ""}`,
      };
    },
    request(args, store) {
      const run = findRun(args, store);
      const head = itemHeadCommit(store.itemRuns(run.itemId));
      return { method: "POST", path: `/api/runs/${run.id}/release`, body: head ? { expectedHead: head } : {} };
    },
    outcome: (response) => {
      const run = response as Run;
      return { text: `Started release run #${run.id}`, runId: run.id, jobId: run.jobId };
    },
  },
  reverify_run: {
    help: `reverify_run {"runId", "manual"?: true}: check a release again without releasing again: whether a partial release's rest has shipped, or whether a failed release is out after all (its result on the base branch and verifyCommand passing). manual: true marks it released on the owner's word.`,
    plan(args, store) {
      const run = findRun(args, store);
      const manual = boolArg(args, "manual", false);
      const target = reverifyTarget(store.itemRuns(run.itemId), run);
      if (!target) throw new ActionError(`Run #${run.id}'s item has no finished release to check again`);
      const job = store.getJob(target.jobId);
      if (!manual && !job?.verifyCommand) throw new ActionError("This job has no verify command; pass manual: true to mark it released directly");
      return {
        title: manual ? `Mark ${runLabel(target, store)}'s item fully released` : `Re-check the release of ${runLabel(target, store)}'s item`,
        changes: [],
        risky: false,
        basis: null,
      };
    },
    request(args, store) {
      const run = findRun(args, store);
      return { method: "POST", path: `/api/runs/${run.id}/reverify`, body: boolArg(args, "manual", false) ? { manual: true } : {} };
    },
    outcome: (response) => {
      const res = response as { run: Run; stillToShip: string[]; error: string | null };
      if (res.error) return { text: `Checked again: ${res.error}`, runId: res.run.id, jobId: res.run.jobId };
      if (res.stillToShip.length === 0) return { text: `Verified run #${res.run.id} as fully released`, runId: res.run.id, jobId: res.run.jobId };
      return { text: `Still to ship: ${res.stillToShip.join("; ")}`, runId: res.run.id, jobId: res.run.jobId };
    },
  },
  close_item: {
    help: `close_item {"runId", "closed": true | false}: close an item without merging, or reopen it.`,
    plan(args, store) {
      const run = findRun(args, store);
      const closed = boolArg(args, "closed", true);
      const target = closableWork(store.itemRuns(run.itemId));
      if ("reason" in target) throw new ActionError(target.reason);
      return { title: `${closed ? "Close" : "Reopen"} ${runLabel(target.work, store)}'s item`, changes: [], risky: false, basis: `${target.work.id}:${target.work.closedAt}` };
    },
    request(args, store) {
      // Closing acts on the item's newest work, as in the UI.
      const runs = store.itemRuns(findRun(args, store).itemId);
      const work = runs.filter((r) => !NON_WORK_MODES.includes(r.mode)).at(-1) ?? runs.at(-1)!;
      return { method: "POST", path: `/api/runs/${work.id}/closed`, body: { value: boolArg(args, "closed", true) } };
    },
    outcome: (_response, args) => ({ text: boolArg(args, "closed", true) ? "Closed the item" : "Reopened the item" }),
  },
  close_items: {
    help: `close_items {"runIds": [...], "closed": true | false}: bulk close/reopen items (up to ${MAX_BULK_ITEMS}; group failures separately from succeeded work).`,
    plan(args, store) {
      const { closed, items, targets } = bulkCloseTargets(args, store);
      const perJob = new Map<string, number>();
      for (const { job } of targets) {
        const name = job ? label(job) : "a deleted job";
        perJob.set(name, (perJob.get(name) ?? 0) + 1);
      }
      return {
        title: `${closed ? "Close" : "Reopen"} ${plural(targets.length, "item")}: ${[...perJob].map(([name, count]) => `${count} of ${name}`).join(", ")}`,
        changes: [
          {
            field: "items",
            before: null,
            after: targets
              .map(({ runId, job, runs, work }) => `run #${runId} · ${summarizePayload(runs[0]!.payload) ?? job?.name ?? "a deleted job"} · ${workLine(runs, work)}`)
              .join("\n"),
          },
        ],
        // Closing a failure clears a notice; closing work that succeeded, or left commits, sets a proposal or changes aside: read those.
        risky: closed && targets.some(({ runs, work }) => work.status === "succeeded" || itemCommits(runs) > 0),
        // Refused once any of the items got a new run, or was closed or reopened, since the proposal:
        // applying changes exactly the items the card lists, as they were.
        basis: createHash("sha256")
          .update(items.map(({ runs, work }) => `${runs[0]!.itemId}:${runs.at(-1)!.id}:${work.closedAt !== null}`).join(" "))
          .digest("hex"),
      };
    },
    request(args, store) {
      const { closed, targets } = bulkCloseTargets(args, store);
      return { method: "POST", path: "/api/items/closed", body: { runIds: targets.map((target) => target.work.id), value: closed } };
    },
    outcome(response, args) {
      const { changed, skipped } = response as { changed: number[]; skipped: { runId: number; reason: string }[] };
      const left = skipped.length > 0 ? `; ${skipped.map((s) => `run #${s.runId} was left: ${s.reason}`).join("; ")}` : "";
      return { text: `${boolArg(args, "closed", true) ? "Closed" : "Reopened"} ${plural(changed.length, "item")}${left}` };
    },
  },
  mark_replied: {
    help: `mark_replied {"runId", "replied": true | false}: mark an item's reporter replied to (pi-jobs never sends replies).`,
    plan(args, store) {
      const run = findRun(args, store);
      const replied = boolArg(args, "replied", true);
      return { title: `Mark ${runLabel(run, store)}'s item ${replied ? "replied" : "not replied"}`, changes: [], risky: false, basis: null };
    },
    request: (args, store) => ({ method: "POST", path: `/api/runs/${findRun(args, store).id}/replied`, body: { value: boolArg(args, "replied", true) } }),
    outcome: (_response, args) => ({ text: boolArg(args, "replied", true) ? "Marked replied" : "Marked not replied" }),
  },
  update_settings: {
    help: `update_settings {"changes": {"defaultAgent"?, "maxConcurrent"?, "notifyCommand"?, "publicUrl"?, "agents"?: {"<id>": {"command"} | null}}}: update Settings ("pi:<alias>" uses Pi model aliases directly).`,
    plan(args, store) {
      const settings = store.getSettings();
      const { changes } = settingsChanges(args, settings);
      return {
        title: `Change settings: ${changes.map((c) => c.field).join(", ")}`,
        changes,
        risky: changes.some((c) => c.field.startsWith("agents.") || c.field === "notifyCommand" || c.field === "publicUrl"),
        basis: JSON.stringify(settingsBody(settings)),
      };
    },
    request: (args, store) => ({ method: "PUT", path: "/api/settings", body: settingsChanges(args, store.getSettings()).next }),
    outcome: () => ({ text: "Saved settings" }),
  },
  create_token: {
    help: `create_token {"name"}: a new API token; its value is shown to the owner only, never to you.`,
    plan(args) {
      if (typeof args.name !== "string" || !args.name.trim()) throw new ActionError("name is required");
      if (args.token !== undefined) throw new ActionError("Tokens are generated; never choose or repeat a token value");
      return { title: `Create API token "${args.name.trim()}"`, changes: [], risky: true, basis: null };
    },
    request: (args) => ({ method: "POST", path: "/api/tokens", body: { name: String(args.name).trim() } }),
    outcome: (response) => {
      const created = response as { token: { name: string }; secret: string };
      return { text: `Created API token "${created.token.name}" (shown once on this card)`, secret: created.secret };
    },
  },
  revoke_token: {
    help: `revoke_token {"name"}: revoke an API token; anything using it loses access.`,
    plan(args, store) {
      const token = store.listTokens().find((t) => t.name === args.name);
      if (!token) throw new ActionError(`No API token is named ${JSON.stringify(args.name)}`);
      return { title: `Revoke API token "${token.name}"`, changes: [], risky: true, basis: String(token.id) };
    },
    request(args, store) {
      const token = store.listTokens().find((t) => t.name === args.name);
      if (!token) throw new ActionError(`No API token is named ${JSON.stringify(args.name)}`);
      return { method: "DELETE", path: `/api/tokens/${token.id}` };
    },
    outcome: (_response, args) => ({ text: `Revoked API token "${String(args.name)}"` }),
  },
  start_session: {
    help: `start_session {"cwd"?: dir, "allowedDirs"?: [dir, ...], "message", "agent"?: agentId}: launch a folder-backed session for direct repo edits.`,
    plan(args, store) {
      const dirs = sessionDirs(args);
      const message = typeof args.message === "string" ? args.message.trim() : "";
      if (!message) throw new ActionError("message must tell the session what to do");
      if (message.length > MAX_INSTRUCTIONS) {
        throw new ActionError(`message: Keep it under ${MAX_INSTRUCTIONS.toLocaleString("en-US")} characters`);
      }
      let agent: string | undefined;
      if (args.agent !== undefined && args.agent !== null) {
        const settings = store.getSettings();
        if (typeof args.agent !== "string" || !args.agent.trim() || agentCommand(settings.agents, args.agent.trim()) === null) {
          throw new ActionError(
            `Choose one of ${Object.keys(settings.agents).join(", ")}, "pi:<model alias>", or omit agent for the default`,
          );
        }
        agent = args.agent.trim();
      }
      const changes: ChatAction["changes"] = [
        { field: dirs.length === 1 ? "cwd" : "allowedDirs", before: null, after: dirs.length === 1 ? dirs[0] : dirs.join("\n") },
        { field: "message", before: null, after: message },
        ...(agent ? [{ field: "agent", before: null, after: agent }] : []),
      ];
      return {
        title: dirs.length === 1 ? `Start session in ${dirs[0]}` : `Start session in ${plural(dirs.length, "folder")}`,
        changes,
        risky: true,
        basis: null,
      };
    },
    request(args) {
      const dirs = sessionDirs(args);
      const message = String(args.message).trim();
      const agent = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : undefined;
      return {
        method: "POST",
        path: "/api/chats",
        body: { allowedDirs: dirs, mode: "manage", message, ...(agent ? { agent } : {}) },
      };
    },
    outcome(response) {
      const chat = response as Chat;
      return { text: `Started chat #${chat.id}`, chatId: chat.id };
    },
  },
};

// The name from before releases; agents that learned it still get a card.
const ALIASES: Record<string, string> = { ship: "release" };

export const ACTION_TYPES = Object.keys(DEFINITIONS);

/** One line per action type, for the agent's prompt. */
export function actionHelp(): string {
  return Object.values(DEFINITIONS)
    .map((definition) => `- ${definition.help}`)
    .join("\n");
}

/** Turns what the agent proposed into an action card: planned against the current state, or invalid with the reason. */
export function planAction(proposal: unknown, store: Store): ChatAction {
  const record = proposal && typeof proposal === "object" && !Array.isArray(proposal) ? (proposal as Record<string, unknown>) : null;
  const type = typeof record?.type === "string" ? record.type : "";
  const { type: _type, summary: rawSummary, ...args } = record ?? {};
  const summary =
    typeof rawSummary === "string" && rawSummary.trim()
      ? rawSummary.trim().replace(/\s+/g, " ").slice(0, 240)
      : undefined;
  const base: ChatAction = {
    type,
    args,
    title: type || "Unreadable action",
    ...(summary ? { summary } : {}),
    changes: [],
    risky: false,
    basis: null,
    status: "proposed",
    result: null,
    error: null,
  };
  const definition = DEFINITIONS[ALIASES[type] ?? type];
  if (!definition) return { ...base, status: "invalid", error: `Unknown action type ${JSON.stringify(type)}` };
  try {
    return { ...base, ...definition.plan(args, store) };
  } catch (error) {
    if (!(error instanceof ActionError)) throw error;
    return { ...base, status: "invalid", error: error.message };
  }
}

/**
 * Applies a proposed action through the API, if its target hasn't changed since it was proposed.
 * Returns the action as applied or failed, and a secret for the owner's card when it made one.
 */
export async function applyAction(action: ChatAction, store: Store, callApi: CallApi): Promise<{ action: ChatAction; secret?: string }> {
  const definition = DEFINITIONS[ALIASES[action.type] ?? action.type];
  try {
    if (!definition) throw new ActionError(`Unknown action type ${JSON.stringify(action.type)}`);
    const now = definition.plan(action.args, store);
    if (now.basis !== action.basis) throw new ActionError("Its target changed since this was proposed; ask again for an up-to-date proposal");
    const response = await callApi(definition.request(action.args, store));
    const { text, secret, runId, jobId, chatId } = definition.outcome(response, action.args);
    return {
      action: {
        ...action,
        status: "applied",
        result: text,
        ...(runId !== undefined ? { resultRunId: runId } : {}),
        ...(jobId !== undefined ? { resultJobId: jobId } : {}),
        ...(chatId !== undefined ? { resultChatId: chatId } : {}),
        error: null,
      },
      ...(secret ? { secret } : {}),
    };
  } catch (error) {
    return { action: { ...action, status: "failed", error: errorText(error) } };
  }
}

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const fields = (error as { fields?: Record<string, string> }).fields;
  return fields ? `${error.message}: ${Object.entries(fields).map(([field, message]) => `${field}: ${message}`).join("; ")}` : error.message;
}
