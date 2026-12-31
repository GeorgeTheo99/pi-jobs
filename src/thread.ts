import { createHash } from "node:crypto";
import { directoryKey, git } from "./git.ts";
import { cronError } from "./scheduler.ts";
import { MAX_RETRIES, type Handoff, type Job, type Run, type Settings } from "./store.ts";
import { launcherFor } from "./team.ts";
import { agentCommand } from "./agents.ts";

/** Only a diagnosis of this job's current settings can offer a settings edit. */
function settingsFix(job: Job, runs: Run[], last: Run, work: Run) {
  const fix = last.structuredResult?.jobFix;
  if (!fix || job.kind !== "command" || work.mode !== "command" || work.closedAt ||
      last.mode !== "ask" || !last.startedAt || job.updatedAt > last.startedAt ||
      !runs.some((r) => r.mode === "command" && (r.status === "failed" || r.status === "timed_out"))) return null;
  const { schedule, timeoutMinutes, retries } = fix;
  if (schedule !== undefined && (!job.schedule || cronError(schedule))) return null;
  if (timeoutMinutes !== undefined && (timeoutMinutes < 1 || timeoutMinutes > 1440)) return null;
  if (retries !== undefined && (retries < 0 || retries > MAX_RETRIES)) return null;
  const before = { schedule: job.schedule, timeoutMinutes: job.timeoutMinutes, retries: job.retries };
  if (Object.entries(fix).every(([key, value]) => before[key as keyof typeof before] === value)) return null;
  return { before, changes: fix };
}

/** Never promote an arbitrary working directory (including a subfolder of
 * some unrelated checkout) to an editable repository. */
export async function repairBase(job: Job, runs: Run[]): Promise<string | null> {
  if (job.kind !== "command") return null;
  const original = runs.findLast((r) => r.mode === "command");
  if (!original || !["failed", "timed_out"].includes(original.status)) return null;
  try {
    const root = await git(job.repoPath, ["rev-parse", "--show-toplevel"]);
    if (directoryKey(root) !== directoryKey(job.repoPath)) return null;
    return await git(job.repoPath, ["rev-parse", "--verify", "HEAD^{commit}"]);
  } catch {
    return null;
  }
}

/** Only the last turn can carry a pending decision. Bind replies to the exact snapshot
 * shown to the owner, including the policy that can turn a change into a release. */
export function threadView(runs: Run[], job: Job, handoff?: Pick<Handoff, "id" | "returnedAt">, base: string | null = null, settings?: Settings) {
  const last = runs.at(-1)!;
  const work = runs.findLast((r) => r.mode !== "ask" && r.mode !== "propose") ?? last;
  const waiting = work.status === "awaiting_approval";
  const command = job.kind === "command" || work.mode === "command";
  const returned = handoff?.returnedAt && handoff.returnedAt >= last.createdAt;
  const reviewed = !returned && (last.mode === "ask" || (waiting && last.mode === "propose")) && last.status === "succeeded" && !!last.summary?.trim();
  const plan = reviewed ? last.structuredResult?.plan : undefined;
  const choices = plan === "decision" ? last.structuredResult?.choices ?? [] : [];
  const ready = plan === "ready" || (plan === undefined && reviewed && last.mode === "propose");
  const repair = base && !work.closedAt && (ready || choices.length);
  const action = command ? (waiting ? "start" : repair ? "proceed" : "retry")
    : ready || choices.length ? "proceed"
    : waiting && !reviewed ? "start" : null;
  const jobFix = reviewed && plan === "answer" && !waiting ? settingsFix(job, runs, last, work) : null;
  const agent = !command && settings ? (work.agentOverride ? work.agent : launcherFor(job, settings)) : null;
  const revision = createHash("sha256").update(JSON.stringify([
    agent, agent && settings && agentCommand(settings.agents, agent), base, jobFix, handoff?.id, handoff?.returnedAt, job.updatedAt, job.enabled, job.autoRelease, job.agent, job.baseRef,
    job.prompt, job.command, job.repoPath, job.checkCommand, job.releaseInstructions, job.verifyCommand,
    runs.map((r) => [r.id, r.agent, r.agentOverride, r.status, r.closedAt, r.headCommit, r.instructions, r.summary, r.structuredResult]),
  ])).digest("hex");
  return { revision, action, choices, jobFix, autoRelease: !command && job.autoRelease && job.enabled, command: command ? job.command : null };
}

/** A whole direct reply, never a keyword search in a transcript or an agent verdict. */
export function approvalReply(message: string, choices: string[]): boolean {
  const reply = message.trim().toLowerCase().replace(/[.!]$/, "");
  if (!choices.length) return reply === "proceed";
  return choices.some((choice) => {
    const answer = choice.toLowerCase().replace(/[.!]$/, "");
    return [". ", ", ", "\n"].some((separator) => reply === `${answer}${separator}proceed`);
  });
}
