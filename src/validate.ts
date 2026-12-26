import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AGENT_ID_PATTERN, BUILTIN_AGENT_IDS, agentCommand, buildArgv, isBuiltinAgent, piModelOf } from "./agents.ts";
import type { PiModels } from "./models.ts";
import { isGitRepo, resolvesToCommit } from "./git.ts";
import { HttpError } from "./http.ts";
import { cronError } from "./scheduler.ts";
import { jobBody } from "./actions.ts";
import { DEFAULT_HANDOFF_TMUX_SESSION, DEFAULT_RETRIES, MAX_CONCURRENT, MAX_RETRIES, type Job, type JobInput, type Settings, type Store } from "./store.ts";
import { workspacePolicy } from "./workspace.ts";
import { parseJobFlow, type JobFlow } from "../shared/job-flow.ts";

/**
 * Why an agent can't be chosen, or null: it must be in Settings, or Pi on a model alias its launcher
 * lists now ("pi:<alias>"). Without the list (no piModels), a "pi:<alias>" agent is checked when it runs.
 */
export async function agentError(agent: unknown, settings: Settings, piModels?: PiModels): Promise<string | null> {
  if (typeof agent !== "string" || agentCommand(settings.agents, agent) === null) {
    return `Choose one of ${Object.keys(settings.agents).join(", ")}, "pi:<model alias>", or the default`;
  }
  const model = piModelOf(agent);
  return model === null || !piModels ? null : piModels.unavailable(model);
}

/** The longest instructions, messages and release instructions the API takes. */
export const MAX_INSTRUCTIONS = 20_000;
/** The longest folder name allowed on a job. */
export const MAX_FOLDER_LENGTH = 60;

/** Validates and normalizes an optional job folder name (`""` and `null` both mean unfiled). */
export function normalizeFolder(value: unknown): { folder: string | null; error: string | null } {
  if (value === undefined || value === null) return { folder: null, error: null };
  if (typeof value !== "string") return { folder: null, error: "Folder must be text or null" };
  if (/[\x00-\x1f\x7f]/.test(value)) return { folder: null, error: "Keep the folder name on one line" };
  const cleaned = value.trim().replace(/\s+/g, " ");
  if (!cleaned) return { folder: null, error: null };
  if (cleaned.length > MAX_FOLDER_LENGTH) {
    return { folder: null, error: `Keep the folder name under ${MAX_FOLDER_LENGTH} characters` };
  }
  return { folder: cleaned, error: null };
}

export function jobRepoPath(value: string): string {
  return value.trim().replace(/^~(?=$|\/)/, os.homedir());
}

/** Check live workspace and linked finding restrictions immediately before updating a job. */
export function checkJobUpdate(store: Store, existing: Job, input: JobInput, reviewedWorkspace = false): void {
  const policy = workspacePolicy(store, existing.id);
  if (policy.archived) throw new HttpError(409, "Clone this archived job to resume work");
  if (policy.configured && input.repoPath !== existing.repoPath) {
    throw new HttpError(409, "Clone without private history before moving this job to a different repository");
  }
  if (input.autoRelease && !existing.autoRelease && store.db.prepare(
    "SELECT 1 FROM workspace_findings f JOIN runs r ON f.item_id=r.id WHERE r.job_id=?"
  ).get(existing.id)) throw new HttpError(409, "Jobs linked to findings must keep manual release");
  const taskChanged = input.command !== existing.command || input.prompt !== existing.prompt ||
    JSON.stringify(input.flow ?? null) !== JSON.stringify(existing.flow ?? null);
  if (policy.enabled && taskChanged && !reviewedWorkspace) {
    throw new HttpError(409, "Review this workspace before changing the task. Confirm with reviewWorkspace: true or clone the job.");
  }
}

/**
 * Builds a job from a request body. For an update, every field the body leaves out keeps the job's
 * value, so PUT and PATCH both change only what they send.
 */
export async function validateJob(request: Record<string, unknown>, settings: Settings, existing: Job | null = null, piModels?: PiModels): Promise<JobInput> {
  const sent = Object.fromEntries(Object.entries(request).filter(([, value]) => value !== undefined));
  const body: Record<string, unknown> = existing ? { ...jobBody(existing), ...sent } : sent;
  const fields: Record<string, string> = {};
  const text = (key: string) => (typeof body[key] === "string" ? (body[key] as string).trim() : "");

  const name = text("name");
  if (!name) fields.name = "Name is required";
  else if (name.length > 80) fields.name = "Keep the name under 80 characters";

  const description = text("description") || null;
  if (body.description != null && typeof body.description !== "string") fields.description = "Description must be text";
  else if (description && description.length > 1000) fields.description = "Use up to 1,000 characters";

  const { folder, error: folderError } = normalizeFolder(body.folder);
  if (folderError) fields.folder = folderError;

  // A job's kind is fixed once created: its runs, items and fields mean different things.
  const kind = existing?.kind ?? (body.kind === undefined ? "agent" : body.kind);
  if (kind !== "agent" && kind !== "command") fields.kind = 'Use "agent" or "command"';
  else if (existing && sent.kind !== undefined && sent.kind !== existing.kind) fields.kind = "A job's kind can't be changed; create a new job";
  const isCommand = kind === "command";

  const repoPath = jobRepoPath(text("repoPath"));
  if (isCommand) {
    if (!path.isAbsolute(repoPath)) fields.repoPath = "Use an absolute path to the directory to run in";
    else if (!(await stat(repoPath).then((s) => s.isDirectory(), () => false))) fields.repoPath = "Not a directory";
  } else if (!path.isAbsolute(repoPath)) fields.repoPath = "Use an absolute path to a git repository";
  else if (!(await isGitRepo(repoPath))) fields.repoPath = "Not a git repository";

  const baseRef = isCommand ? "" : text("baseRef") || "HEAD";
  if (!isCommand && !fields.repoPath && !(await resolvesToCommit(repoPath, baseRef))) {
    fields.baseRef = `"${baseRef}" does not resolve to a commit in this repository`;
  }

  const prompt = isCommand ? "" : text("prompt");
  if (!isCommand && !prompt) fields.prompt = "Tell the agent what to do";
  let flow: JobFlow | null = null;
  if (isCommand) {
    if (body.flow != null) fields.flow = "Command jobs don't use this";
  } else {
    try {
      flow = parseJobFlow(body.flow);
    } catch (error) {
      fields.flow = error instanceof Error ? error.message : "Invalid flow";
    }
  }
  const command = isCommand ? text("command") : null;
  if (isCommand && !command) fields.command = "Say what to run";
  if (!isCommand && text("command")) fields.command = "Only command jobs run a command";
  else if (command && command.length > 4000) fields.command = "Keep the command under 4,000 characters";
  if (isCommand) {
    // These belong to agent runs: a command job has no checkout to check, branch to push or result to release.
    const agentOnly = ["setupCommand", "checkCommand", "watchCommand", "releaseInstructions", "verifyCommand"] as const;
    for (const key of agentOnly) if (text(key)) fields[key] = "Command jobs don't use this";
    if (body.checkTimeoutMinutes != null && body.checkTimeoutMinutes !== "") fields.checkTimeoutMinutes = "Command jobs don't use this";
    if (body.pushBranch === true) fields.pushBranch = "Command jobs don't use this";
    if (body.autoRelease === true) fields.autoRelease = "Command jobs don't use this";
    if (body.proposeBeforeApproval === true) fields.proposeBeforeApproval = "Command jobs don't use this";
    if (body.agent != null) fields.agent = "Command jobs don't use an agent";
  }

  const agent = isCommand ? null : (body.agent ?? null);
  // A job keeps an agent that was since removed from Settings (or a Pi model alias since dropped) until
  // it is changed; its runs say so.
  if (agent !== null && agent !== existing?.agent) {
    const error = await agentError(agent, settings, piModels);
    if (error) fields.agent = error;
  }

  const schedule = text("schedule") || null;
  const scheduleError = schedule ? cronError(schedule) : null;
  if (scheduleError) fields.schedule = scheduleError;

  const timeoutMinutes = Number(body.timeoutMinutes ?? 30);
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 1440) {
    fields.timeoutMinutes = "Use a whole number of minutes from 1 to 1440";
  }

  const watchCommand = text("watchCommand") || null;
  if (watchCommand && watchCommand.length > 4000) fields.watchCommand = "Keep the watch command under 4,000 characters";

  if (text("shipCommand")) fields.shipCommand = "Use releaseInstructions instead of shipCommand (e.g. 'Run scripts/ship.sh')";
  if (text("promoteInstructions")) fields.promoteInstructions = "Two-stage promotion was retired; include staging steps in releaseInstructions";
  if (text("promoteVerifyCommand")) fields.promoteVerifyCommand = "Two-stage promotion was retired; use verifyCommand";

  const releaseInstructions = text("releaseInstructions") || null;
  if (releaseInstructions && releaseInstructions.length > MAX_INSTRUCTIONS) {
    fields.releaseInstructions = `Keep the release instructions under ${MAX_INSTRUCTIONS.toLocaleString("en-US")} characters`;
  }
  const verifyCommand = text("verifyCommand") || null;
  if (verifyCommand && verifyCommand.length > 4000) fields.verifyCommand = "Keep the verify command under 4,000 characters";
  if (verifyCommand && !releaseInstructions) fields.verifyCommand = "Add release instructions first";

  const setupCommand = isCommand ? null : (text("setupCommand") || null);
  if (setupCommand && setupCommand.length > 4000) fields.setupCommand = "Keep the setup command under 4,000 characters";

  const checkCommand = text("checkCommand") || null;
  if (checkCommand && checkCommand.length > 4000) fields.checkCommand = "Keep the check command under 4,000 characters";

  const rawCheckTimeout = body.checkTimeoutMinutes;
  let checkTimeoutMinutes: number | null = null;
  if (!isCommand && rawCheckTimeout !== undefined && rawCheckTimeout !== null && rawCheckTimeout !== "") {
    const parsed = Number(rawCheckTimeout);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1440) {
      fields.checkTimeoutMinutes = "Use a whole number of minutes from 1 to 1440";
    } else {
      checkTimeoutMinutes = parsed;
    }
  }

  const autoReverify = body.autoReverify === true;
  if (autoReverify && !verifyCommand) fields.autoReverify = "Add a verify command first";
  const autoRelease = body.autoRelease === true;
  if (autoRelease && !releaseInstructions) fields.autoRelease = "Add release instructions first";
  // Without a check, "succeeded" means only that the agent exited 0: too little to release on. Checked
  // only when the request sets either, so a job saved before this rule can still be paused or renamed.
  else if (autoRelease && !checkCommand && (!existing || "autoRelease" in sent || "checkCommand" in sent)) {
    fields.autoRelease = "Add a check command first: automatic releases need a passing check";
  } else if (autoRelease && !verifyCommand && (!existing || "autoRelease" in sent || "verifyCommand" in sent)) {
    // Landing on the base branch isn't reaching people: the verify command checks the release is live.
    fields.autoRelease = "Add a verify command first: automatic releases need one that checks the release is live";
  }

  const retries = Number(body.retries ?? DEFAULT_RETRIES);
  if (!Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES) {
    fields.retries = `Use a whole number from 0 to ${MAX_RETRIES}`;
  }

  if (Object.keys(fields).length > 0) throw new HttpError(400, "Fix the highlighted fields", fields);
  return {
    name,
    description,
    folder,
    kind: kind as JobInput["kind"],
    repoPath,
    baseRef,
    prompt,
    flow,
    command,
    agent: agent as JobInput["agent"],
    schedule,
    timeoutMinutes,
    setupCommand,
    checkCommand,
    checkTimeoutMinutes,
    pushBranch: body.pushBranch === true,
    catchUp: body.catchUp !== false,
    retries,
    watchCommand,
    approveRuns: body.approveRuns === true,
    proposeBeforeApproval: !isCommand && body.approveRuns === true && body.proposeBeforeApproval === true,
    releaseInstructions,
    verifyCommand,
    autoRelease,
    autoReverify,
    enabled: body.enabled !== false,
  };
}

/**
 * Settings from a request body. The built-in agents are always there; others are added by naming them
 * and removed by leaving them out, unless a job still uses them.
 */
export function validateSettings(body: Record<string, unknown>, current: Settings, jobs: Job[]): Settings {
  const fields: Record<string, string> = {};
  const agentsBody = body.agents && typeof body.agents === "object" && !Array.isArray(body.agents) ? (body.agents as Record<string, unknown>) : {};
  const agents: Settings["agents"] = {};
  const ids = [...BUILTIN_AGENT_IDS, ...Object.keys(agentsBody).filter((id) => !isBuiltinAgent(id))];
  for (const id of ids) {
    if (!AGENT_ID_PATTERN.test(id)) {
      fields[`agents.${id}`] = "Name it with lowercase letters, digits and dashes (up to 32), starting with a letter";
      continue;
    }
    const entry = agentsBody[id] as { command?: unknown } | undefined;
    const command = typeof entry?.command === "string" ? entry.command.trim() : "";
    try {
      buildArgv(command, "");
    } catch (error) {
      fields[`agents.${id}`] = error instanceof Error ? error.message : "Invalid command";
    }
    agents[id] = { command };
  }
  for (const job of jobs) {
    if (job.agent && Object.hasOwn(current.agents, job.agent) && !Object.hasOwn(agents, job.agent)) {
      fields[`agents.${job.agent}`] = `Job #${job.id} "${job.name}" uses this agent; change its agent first`;
    }
  }
  if (typeof body.defaultAgent !== "string" || agentCommand(agents, body.defaultAgent) === null) fields.defaultAgent = "Choose one of the agents, or Pi on one of its models";
  const maxConcurrent = Number(body.maxConcurrent);
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > MAX_CONCURRENT) {
    fields.maxConcurrent = `Use a whole number from 1 to ${MAX_CONCURRENT}`;
  }
  // Clients from before notifications or handoffs leave these out and keep them.
  const optional = (key: "notifyCommand" | "publicUrl" | "handoffTerminalUrl") =>
    body[key] === undefined ? current[key] : typeof body[key] === "string" ? (body[key] as string).trim() || null : null;
  const notifyCommand = optional("notifyCommand");
  if (notifyCommand && notifyCommand.length > 4000) fields.notifyCommand = "Keep the notify command under 4,000 characters";
  const publicUrl = optional("publicUrl")?.replace(/\/+$/, "") ?? null;
  if (publicUrl && !/^https?:\/\/[^\s]+$/.test(publicUrl)) fields.publicUrl = "Use an http:// or https:// address";
  const handoffTmuxSession =
    body.handoffTmuxSession === undefined
      ? current.handoffTmuxSession
      : typeof body.handoffTmuxSession === "string"
        ? body.handoffTmuxSession.trim() || DEFAULT_HANDOFF_TMUX_SESSION
        : DEFAULT_HANDOFF_TMUX_SESSION;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(handoffTmuxSession)) {
    fields.handoffTmuxSession = "Use 1 to 64 letters, digits, dots, underscores or dashes";
  }
  const handoffTerminalUrl = optional("handoffTerminalUrl");
  if (handoffTerminalUrl && !/^(?:https?:\/\/|\/)[^\s]+$/.test(handoffTerminalUrl)) {
    fields.handoffTerminalUrl = "Use an http://, https://, or root-relative /path address";
  }
  if (Object.keys(fields).length > 0) throw new HttpError(400, "Fix the highlighted fields", fields);
  return { defaultAgent: body.defaultAgent as string, agents, maxConcurrent, notifyCommand, publicUrl, handoffTmuxSession, handoffTerminalUrl };
}

