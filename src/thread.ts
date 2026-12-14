import { createHash } from "node:crypto";
import type { Handoff, Job, Run } from "./store.ts";

/** Only the last turn can carry a pending decision. Bind replies to the exact snapshot
 * shown to the owner, including the policy that can turn a change into a release. */
export function threadView(runs: Run[], job: Job, handoff?: Pick<Handoff, "id" | "returnedAt">) {
  const last = runs.at(-1)!;
  const work = runs.findLast((r) => r.mode !== "ask" && r.mode !== "propose") ?? last;
  const waiting = work.status === "awaiting_approval";
  const command = job.kind === "command" || work.mode === "command";
  const returned = handoff?.returnedAt && handoff.returnedAt >= last.createdAt;
  const reviewed = !returned && (last.mode === "ask" || (waiting && last.mode === "propose")) && last.status === "succeeded" && !!last.summary?.trim();
  const plan = reviewed ? last.structuredResult?.plan : undefined;
  const choices = plan === "decision" ? last.structuredResult?.choices ?? [] : [];
  const ready = plan === "ready" || (plan === undefined && reviewed && last.mode === "propose");
  const action = command ? (waiting ? "start" : "retry")
    : ready || choices.length ? "proceed"
    : waiting && !reviewed ? "start" : null;
  const revision = createHash("sha256").update(JSON.stringify([
    handoff?.id, handoff?.returnedAt, job.updatedAt, job.enabled, job.autoRelease, job.agent, job.baseRef,
    job.prompt, job.command, job.repoPath, job.checkCommand, job.releaseInstructions, job.verifyCommand,
    runs.map((r) => [r.id, r.agent, r.status, r.closedAt, r.headCommit, r.instructions, r.summary, r.structuredResult]),
  ])).digest("hex");
  return { revision, action, choices, autoRelease: !command && job.autoRelease && job.enabled, command: command ? job.command : null };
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
