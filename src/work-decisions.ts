import { createHash } from "node:crypto";
import { agentCommand } from "./agents.ts";
import { HttpError } from "./http.ts";
import type { WorkDecision } from "./manager-types.ts";
import { ACTIVE_STATUSES, type Store } from "./store.ts";
import { launcherFor, resolveManualTaskJobId } from "./team.ts";
import { MAX_INSTRUCTIONS } from "./validate.ts";
import { workspacePolicy } from "./workspace.ts";
import type { Runner } from "./runner.ts";

export const decisionPrompt = 'When autonomous execution is off and a new agent task or implementation follow-up needs consent, end your answer with one fenced `pi-jobs-request` JSON block: {"jobId":12,"instructions":"exact task payload"} or {"runId":123,"instructions":"exact follow-up"}. Use verified IDs inside the JSON only, not examples. In your visible message, describe the product change in plain language without internal job names, IDs, SHAs or branch disclaimers. Include an optional "success" string describing observable evidence. This presents one durable decision without waiting in Pi. Never also start or ask for the same work via another tool. For releases, automatic releases, commands, batches, or other changes use the existing dedicated review path instead.';

function preview(store: Store, input: unknown): WorkDecision | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { instructions, runId, jobId, success } = input as Record<string, unknown>;
  if (success !== undefined && (typeof success !== "string" || !success.trim() || success.length > 1500 ||
      /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(success))) return null;
  if (Object.keys(input).length !== (success === undefined ? 2 : 3) || (runId !== undefined) === (jobId !== undefined) ||
      !Number.isSafeInteger(runId ?? jobId) || typeof instructions !== "string" || !instructions.trim() ||
      instructions.length > MAX_INSTRUCTIONS || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(instructions)) return null;
  const run = runId !== undefined ? store.getRun(Number(runId)) : null;
  if (runId !== undefined && (!run || run.closedAt || run.mode === "release" || run.mode === "command" ||
      ACTIVE_STATUSES.includes(run.status) || store.batchFor(run.itemId) || store.itemRuns(run.itemId).some(r => ACTIVE_STATUSES.includes(r.status) || r.mode === "release") ||
      store.itemRuns(run.itemId).at(-1)?.id !== run.id || store.handoffsForItem(run.itemId, 1).some(h => !h.returnedAt))) return null;
  const job = store.getJob(run?.jobId ?? Number(jobId));
  if (!job || !job.enabled || job.kind !== "agent" || job.autoRelease || workspacePolicy(store, job.id).archived) return null;
  const settings = store.getSettings();
  const agent = run?.agentOverride ? run.agent : launcherFor(job, settings);
  const latest = run ? store.itemRuns(run.itemId) : store.listRuns({ jobId: job.id, limit: 1 });
  // Bind the owner-visible action to the exact execution settings and item history.
  const revision = createHash("sha256").update(JSON.stringify([job, agent, agentCommand(settings.agents, agent), latest, instructions, success])).digest("hex");
  return { jobId: job.id, jobName: job.name, repo: job.repoPath, agent, push: job.pushBranch,
    ...(run && { runId: run.id, head: run.headCommit }), ...(success ? { success } : {}), instructions, revision };
}

/** Only a terminal assistant reply can propose. Tool arguments, partial streams and reviews cannot. */
export function parseDecision(store: Store, text: string) {
  const marker = "```pi-jobs-request";
  const start = text.indexOf(marker);
  if (start < 0) return;
  const body = /^```pi-jobs-request\s*\n([\s\S]*?)\n```\s*$/.exec(text.slice(start));
  if (!body || !body[1] || body[1].includes("```")) return null;
  try {
    const input = JSON.parse(body[1]);
    const { profile, project, ...rest } = input;
    const target = typeof profile === "string" && typeof project === "string" && !("jobId" in rest)
      ? { ...rest, jobId: resolveManualTaskJobId(store, profile, project) } : input;
    const card = preview(store, target);
    return card ? { card, text: text.slice(0, start).trim() } : null;
  } catch { return null; }
}

export function assertCurrentWork(store: Store, card: WorkDecision) {
  const fresh = preview(store, { ...(card.runId ? { runId: card.runId } : { jobId: card.jobId }),
    instructions: card.instructions, ...(card.success && { success: card.success }) });
  if (fresh?.revision !== card.revision) throw new HttpError(409, "The work changed. Decline this draft and ask for a new review.");
}

export function resolveWork(store: Store, runner: Runner, assignment: number, revision: unknown, accept: unknown, owner: string) {
  const row = store.db.prepare("SELECT decision FROM manager_assignments WHERE id=? AND status='completed'").get(assignment);
  const card: WorkDecision | undefined = row?.decision ? JSON.parse(String(row.decision)) : undefined;
  if (!card || typeof accept !== "boolean" || card.revision !== revision) throw new HttpError(409, "That decision is no longer available.");
  // One synchronous claim before queueing. Even a crash between queue and receipt cannot replay it.
  if (accept) assertCurrentWork(store, card);
  const claimed = store.db.prepare("UPDATE manager_assignments SET decision=NULL,declined_run=?,updated_at=? WHERE id=? AND decision=?")
    .run(!accept ? card.runId ?? null : null, Date.now(), assignment, String(row!.decision));
  if (!claimed.changes) throw new HttpError(409, "This decision has already been handled.");
  const record = store.db.prepare("INSERT INTO manager_messages(assignment_id,role,text,at) VALUES(?,?,?,?)");
  const action = card.runId ? `Follow up on run #${card.runId}` : `Start ${card.jobName} (#${card.jobId})`;
  record.run(assignment, "decision", `${action}\n\n${card.push ? "May push the branch" : "Local branch"}. No release.\n\nInstructions:\n${card.instructions}`, Date.now());
  record.run(assignment, "user", accept ? "Confirmed" : "Declined", Date.now());
  if (!accept) return { ok: true };
  try {
    const result = card.runId ? { run: runner.followUp(store.getRun(card.runId)!, card.instructions) }
      : runner.trigger(store.getJob(card.jobId)!, "manual", card.instructions);
    if ("skipped" in result) throw new HttpError(409, result.skipped);
    const run = store.updateRun(result.run.id, { requestedBy: owner });
    store.db.prepare("UPDATE manager_assignments SET run_id=?,success=? WHERE id=?").run(run.id, card.success ?? null, assignment);
    record.run(assignment, "review", `Started [run #${run.id}](/runs/${run.id}).`, Date.now());
    return { ok: true, runId: run.id };
  } catch (error) {
    record.run(assignment, "notice", "Could not confirm startup. Check Activity before trying again.", Date.now());
    throw error;
  }
}
