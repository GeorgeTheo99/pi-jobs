import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AGENT_ID_PATTERN, BUILTIN_AGENT_IDS, agentCommand, buildArgv, isBuiltinAgent, piModelOf } from "./agents.ts";
import type { PiModels } from "./models.ts";
import { isGitRepo, resolvesToCommit } from "./git.ts";
import { HttpError } from "./http.ts";
import { cronError } from "./scheduler.ts";
import { jobBody } from "./actions.ts";
import { DEFAULT_RETRIES, MAX_CONCURRENT, MAX_RETRIES, type Job, type JobInput, type Settings } from "./store.ts";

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

  // A job's kind is fixed once created: its runs, items and fields mean different things.
  const kind = existing?.kind ?? (body.kind === undefined ? "agent" : body.kind);
  if (kind !== "agent" && kind !== "command") fields.kind = 'Use "agent" or "command"';
  else if (existing && sent.kind !== undefined && sent.kind !== existing.kind) fields.kind = "A job's kind can't be changed; create a new job";
  const isCommand = kind === "command";

  const repoPath = text("repoPath").replace(/^~(?=$|\/)/, os.homedir());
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
  const command = isCommand ? text("command") : null;
  if (isCommand && !command) fields.command = "Say what to run";
  if (!isCommand && text("command")) fields.command = "Only command jobs run a command";
  else if (command && command.length > 4000) fields.command = "Keep the command under 4,000 characters";
  if (isCommand) {
    // These belong to agent runs: a command job has no checkout to check, branch to push or result to release.
    const agentOnly = ["setupCommand", "checkCommand", "watchCommand", "shipCommand", "releaseInstructions", "verifyCommand", "promoteInstructions", "promoteVerifyCommand"] as const;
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

  const shipCommand = text("shipCommand") || null;
  if (shipCommand && shipCommand.length > 4000) fields.shipCommand = "Keep the release script under 4,000 characters";

  const releaseInstructions = text("releaseInstructions") || null;
  if (releaseInstructions && releaseInstructions.length > MAX_INSTRUCTIONS) {
    fields.releaseInstructions = `Keep the release instructions under ${MAX_INSTRUCTIONS.toLocaleString("en-US")} characters`;
  }
  if (releaseInstructions && shipCommand) {
    fields.releaseInstructions = "Use release instructions or a release script, not both (the instructions can say to run the script)";
  }
  const verifyCommand = text("verifyCommand") || null;
  if (verifyCommand && verifyCommand.length > 4000) fields.verifyCommand = "Keep the verify command under 4,000 characters";
  if (verifyCommand && !releaseInstructions && !shipCommand) fields.verifyCommand = "Add release instructions or a release script first";

  const promoteInstructions = text("promoteInstructions") || null;
  if (promoteInstructions && promoteInstructions.length > MAX_INSTRUCTIONS) {
    fields.promoteInstructions = `Keep the promote instructions under ${MAX_INSTRUCTIONS.toLocaleString("en-US")} characters`;
  } else if (promoteInstructions && !releaseInstructions && !shipCommand) {
    fields.promoteInstructions = "Add release instructions or a release script first: they release to staging";
  }
  const promoteVerifyCommand = text("promoteVerifyCommand") || null;
  if (promoteVerifyCommand && promoteVerifyCommand.length > 4000) fields.promoteVerifyCommand = "Keep the verify command under 4,000 characters";
  if (promoteVerifyCommand && !promoteInstructions) fields.promoteVerifyCommand = "Add promote instructions first";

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

  const autoRelease = body.autoRelease === true;
  if (autoRelease && !releaseInstructions && !shipCommand) fields.autoRelease = "Add release instructions or a release script first";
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
    kind: kind as JobInput["kind"],
    repoPath,
    baseRef,
    prompt,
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
    shipCommand,
    releaseInstructions,
    verifyCommand,
    promoteInstructions,
    promoteVerifyCommand,
    autoRelease,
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
  // Clients from before notifications leave these out and keep them.
  const optional = (key: "notifyCommand" | "publicUrl") =>
    body[key] === undefined ? current[key] : typeof body[key] === "string" ? (body[key] as string).trim() || null : null;
  const notifyCommand = optional("notifyCommand");
  if (notifyCommand && notifyCommand.length > 4000) fields.notifyCommand = "Keep the notify command under 4,000 characters";
  const publicUrl = optional("publicUrl")?.replace(/\/+$/, "") ?? null;
  if (publicUrl && !/^https?:\/\/[^\s]+$/.test(publicUrl)) fields.publicUrl = "Use an http:// or https:// address";
  if (Object.keys(fields).length > 0) throw new HttpError(400, "Fix the highlighted fields", fields);
  return { defaultAgent: body.defaultAgent as string, agents, maxConcurrent, notifyCommand, publicUrl };
}

