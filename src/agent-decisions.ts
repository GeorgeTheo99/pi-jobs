import { createHash, createHmac, randomBytes } from "node:crypto";
import { access, authorized, epoch, MANAGER, type AgentActor } from "./agent-access.ts";
import { agentCommand } from "./agents.ts";
import { HttpError, safeEqual } from "./http.ts";
import { autoReleaseBlocker } from "./items.ts";
import { NON_WORK_MODES, type AgentDecision, type Job, type Run, type Store } from "./store.ts";
import { executionScope, launcherFor, registry } from "./team.ts";
import { threadView } from "./thread.ts";
import { workspacePolicy } from "./workspace.ts";

/** Mint a receipt only for a specific session and reviewed state; never a bearer approval. */
const reviewKey = randomBytes(32);

export function assigned(actor: AgentActor, link: { profile: string; product: string | null }) {
  return actor.profile === link.profile && (actor.source === "channel" || actor.product === link.product);
}

function runtime(store: Store, job: Job) {
  const settings = store.getSettings();
  const command = agentCommand(settings.agents, launcherFor(job, settings));
  if (!command) throw new HttpError(409, "The assigned launcher is not available.");
  return job.profile ? executionScope(job.profile, command, job.repoPath)
    : createHash("sha256").update(JSON.stringify([command, job.repoPath])).digest("hex");
}

/** Independent of the queued work's own changing status and execution progress. */
function discussion(store: Store, runs: Run[]) {
  const itemId = runs[0]!.itemId;
  const handoff = store.handoffsForItem(itemId, 1)[0];
  const reports = store.handoffReports(itemId);
  const messages = runs.filter(r => NON_WORK_MODES.includes(r.mode)).map(r => ({
    id: r.id, mode: r.mode, status: r.status, question: r.instructions, reply: r.summary, result: r.structuredResult,
  }));
  const revision = createHash("sha256").update(JSON.stringify([handoff?.id, handoff?.returnedAt, reports, messages])).digest("hex");
  return { handoff, messages, reports, revision };
}

/** The built-in coordinator has an explicit, revocable implementation grant. It never
 * inherits a profile's release permission or the interactive owner's token. */
export function managerDecision(store: Store, job: Job, work: Run, runs: Run[], generation: number): AgentDecision {
  return {
    profile: MANAGER, product: job.profile?.product ?? null, epoch: generation, action: "approve", workId: work.id,
    jobUpdatedAt: job.updatedAt, runtime: runtime(store, job), head: null, discussion: discussion(store, runs).revision,
    base: null, autoRelease: false,
  };
}

/** Verified autonomous release decision bound to the exact checked commit, remote base commit, and fullAuto generation. */
export function managerReleaseDecision(store: Store, job: Job, work: Run, runs: Run[], generation: number, baseCommit: string): AgentDecision {
  return {
    profile: MANAGER, product: job.profile?.product ?? null, epoch: generation, action: "release", workId: work.id,
    jobUpdatedAt: job.updatedAt, runtime: runtime(store, job), head: work.headCommit, discussion: discussion(store, runs).revision,
    base: baseCommit, autoRelease: false,
  };
}

/** Reused after asynchronous Git checks and at dispatch, including after restart and on retries. */
export function validateDecision(store: Store, decision: AgentDecision, run: Run, head?: string) {
  const job = store.getJob(run.jobId);
  const coordinator = decision.profile === MANAGER;
  if (!job || job.kind !== "agent") throw new HttpError(403, "Agent job no longer available.");
  let fullAuto = false;
  if (coordinator) {
    const grant = store.db.prepare(`SELECT json_extract(value,'$.fullAuto') AS fullAuto FROM settings WHERE key='jobManager'
      AND json_extract(value,'$.heartbeat')=1 AND json_extract(value,'$.autonomous')=1
      AND json_extract(value,'$.generation')=?`).get(decision.epoch);
    fullAuto = Boolean(grant?.fullAuto);
    const allowed = decision.action === "approve" ? run.mode === "change" && !decision.fixDigest
      : decision.action === "release" && (
        (!!decision.fixDigest && ["change", "propose", "release"].includes(run.mode)) ||
        (fullAuto && !decision.fixDigest && ["change", "release"].includes(run.mode))
      );
    if (!grant || !allowed || decision.autoRelease) {
      throw new HttpError(403, "Autonomous implementation is no longer authorized.");
    }
  } else if (!job.profile || job.profile.profile !== decision.profile || job.profile.product !== decision.product ||
      epoch(store, decision.profile) !== decision.epoch || !access(registry(store.db).config, decision.profile)[decision.action]) {
    throw new HttpError(403, "Agent authority changed. Review this item again.");
  }
  const runs = store.itemRuns(run.itemId);
  const work = runs.find(r => r.id === decision.workId);
  if (!job.enabled || job.updatedAt !== decision.jobUpdatedAt || runtime(store, job) !== decision.runtime || workspacePolicy(store, job.id).archived ||
      !work || work.jobId !== job.id || work.mode !== "change" || work.agentOverride || run.agentOverride || work.closedAt) {
    throw new HttpError(409, "The job, launcher or work changed. Review this item again.");
  }
  store.assertIndependent(run.itemId, false);
  store.assertCanStart(run.itemId);
  if (!(coordinator && fullAuto) && store.db.prepare("SELECT 1 FROM workspace_findings WHERE item_id = ?").get(run.itemId)) {
    throw new HttpError(409, "Findings require owner review.");
  }
  // A queued release isn't its own candidate. Never overlook a new follow-up or handoff while it waited.
  const latest = runs.findLast(r => !NON_WORK_MODES.includes(r.mode) && !(run.mode === "release" && run.id === r.id));
  if (latest?.id !== (decision.action === "approve" ? run.id : work.id) || discussion(store, runs).revision !== decision.discussion) {
    throw new HttpError(409, "Work or discussion changed. Review the latest item.");
  }
  if (coordinator && !fullAuto && (runs.some(r => r.repliedAt || r.closedAt) || store.handoffsForItem(run.itemId, 1).length)) {
    throw new HttpError(409, "This item needs the owner's review.");
  }
  if (decision.action === "release") {
    if (coordinator) {
      if (decision.fixDigest) {
        if (work.decision?.profile !== MANAGER || work.decision.action !== "approve" || work.decision.epoch !== decision.epoch ||
            work.id !== work.itemId || work.baseCommit !== decision.base || work.structuredResult?.verdict !== "fixed" ||
            runs.some(r => r.id !== work.id && r.mode !== "propose" && !(run.mode === "release" && r.id === run.id))) {
          throw new HttpError(409, "This is not the original checked fix.");
        }
      } else if (!fullAuto || !decision.base || !job.checkCommand || !job.verifyCommand || !job.releaseInstructions) {
        throw new HttpError(409, "Verified autonomous release requires checkCommand, verifyCommand and releaseInstructions.");
      }
    } else if (decision.fixDigest || runs.some(r => r.decision?.profile === MANAGER)) {
      throw new HttpError(409, "Only the owner can release this item.");
    }
    if (!decision.head || !job.releaseInstructions || work.status !== "succeeded" || !work.commits || work.headCommit !== decision.head ||
        (head !== undefined && head !== decision.head) || (!coordinator &&
          (work.profileSnapshot?.runtime !== decision.runtime || work.profileSnapshot.jobUpdatedAt !== job.updatedAt))) {
      throw new HttpError(409, "The reviewed commit or its job changed. Review the latest checked result.");
    }
    const blocker = autoReleaseBlocker(job, work);
    if (blocker) throw new HttpError(409, `Agent release unavailable: ${blocker}.`);
  }
}

/** A profile can only review an existing assigned run. No agent, note, launcher or job overrides. */
export function reviewDecision(store: Store, actor: AgentActor, id: number, base: string | null = null) {
  const { rights } = authorized(store, actor);
  const run = store.getRun(id);
  const job = run && store.getJob(run.jobId);
  if (!run || !job?.profile || !assigned(actor, job.profile) || actor.messagesOnly) throw new HttpError(403, "Choose a run assigned to this agent and scope.");
  const action = run.status === "awaiting_approval" ? "approve" : "release";
  if (!rights[action]) throw new HttpError(403, `This agent cannot ${action}.`);
  const runs = store.itemRuns(run.itemId);
  const last = runs.at(-1)!;
  if (runs.some(r => r.status === "queued" || r.status === "running")) throw new HttpError(409, "Wait for active runs to finish.");
  const context = discussion(store, runs);
  const thread = threadView(runs, job, context.handoff);
  if ((NON_WORK_MODES.includes(last.mode) && (last.status !== "succeeded" || last.structuredResult?.plan === "decision")) ||
      (action === "approve" && (job.proposeBeforeApproval || last.id !== id) && thread.action !== "proceed")) {
    throw new HttpError(409, "An open question or missing proposal needs owner review.");
  }
  const decision: AgentDecision = {
    profile: actor.profile, product: job.profile.product, epoch: actor.epoch, action, workId: id,
    jobUpdatedAt: job.updatedAt, runtime: runtime(store, job), head: action === "release" ? run.headCommit : null,
    discussion: context.revision, base, autoRelease: action === "approve" && rights.release && !!job.autoRelease,
  };
  validateDecision(store, decision, run);
  const stamp = createHmac("sha256", reviewKey).update(JSON.stringify([actor, decision, thread.revision, runs])).digest("hex");
  // The base is public commit metadata and signed as part of the decision.
  const revision = base ? `${base}.${stamp}` : stamp;
  const review = {
    jobId: job.id, name: job.name, runId: id, itemId: run.itemId, action, revision, head: decision.head,
    payload: run.payload, brief: job.prompt, instructions: run.instructions, pushBranch: job.pushBranch, autoRelease: decision.autoRelease,
    priorInstructions: runs.filter(r => r.id !== id && r.mode === "change" && r.instructions)
      .slice(-8).map(r => ({ runId: r.id, instructions: r.instructions })),
    report: run.summary, check: run.checkStatus, discussion: context.messages.slice(-8), reports: context.reports.slice(-8),
    command: `pi-jobs agent ${action} ${id} ${revision}`,
  };
  return { decision, review, run };
}

export function checkReceipt(action: string, receipt: unknown, review: ReturnType<typeof reviewDecision>["review"]) {
  if (action !== review.action || typeof receipt !== "string" || !safeEqual(receipt, review.revision)) {
    throw new HttpError(409, "Review the exact item again before acting.");
  }
}
