import { approvalReply, repairBase, threadView } from "../thread.ts";
import { launcherFor } from "../team.ts";
import { stat } from "node:fs/promises";
import { summarizeHandoff } from "../handoff.ts";
import { HttpError, intParam, readChunk, readJson } from "../http.ts";
import { MAX_BULK_ITEMS, WAITING_STATES, closableWork, itemView, listItems, listRunView, reverifyTarget, runView } from "../items.ts";
import { resolve } from "../resolution.ts";
import { ACTIVE_STATUSES, type Run } from "../store.ts";
import { workspacePolicy } from "../workspace.ts";
import { MAX_INSTRUCTIONS, agentError } from "../validate.ts";
import { checkReviewedJob, type AppContext, type Route } from "./context.ts";

const MAX_LOG_TAIL = 64 * 1024;

export function runRoutes(ctx: AppContext): Route[] {
  const { store, runner, findJob } = ctx;
  return [
    [
      "GET",
      /^\/api\/runs\/active$/,
      async () => store.db.prepare(`SELECT r.id, r.status, j.name AS jobName
        FROM runs r JOIN jobs j ON j.id=r.job_id WHERE r.status IN ('running','queued')
        ORDER BY r.status='running' DESC, r.id`).all(),
    ],
    [
      "GET",
      /^\/api\/runs$/,
      async (_req, _params, url) => {
        const runs = store.listRuns({ jobId: intParam(url, "jobId"), limit: intParam(url, "limit") });
        const merged = await runner.repos.mergedRuns(runs);
        // Lists carry the first line of each summary, not the whole report.
        const holds = store.latestHandoffsByItem(runs.filter(r => r.status === "awaiting_approval").map(r => r.itemId));
        return runs.map(run => ({
          ...listRunView(run, merged.has(run.id), runner.wait(run), runner.liveStatus(run.id)),
          ...(run.status === "awaiting_approval" && holds.get(run.itemId)?.returnedAt === null && { heldByPi: true }),
        }));
      },
    ],
    [
      "GET",
      /^\/api\/items$/,
      async (_req, _params, url) => {
        // Newest activity first. ?waiting=1 keeps only items waiting on the owner; without it, items
        // waiting on the owner come too even when they are older than the newest `limit`, so the
        // Inbox never loses one. Include pending releases even beyond the newest 500 items.
        const limit = Math.min(Math.max(intParam(url, "limit") ?? 100, 1), 500);
        const items = await listItems(
          store,
          runner.repos,
          intParam(url, "jobId"),
          (run) => runner.wait(run),
          (run) => runner.liveStatus(run.id),
          (ids) => ctx.handoffs.summarizeByItem(ids),
        );
        const waiting = (item: (typeof items)[number]) => WAITING_STATES.includes(item.state);
        if (url.searchParams.get("waiting") === "1") return items.filter(waiting);
        return items.filter((item, index) => index < limit || waiting(item) || item.state === "partial" || item.state === "running");
      },
    ],
    [
      "GET",
      /^\/api\/runs\/(\d+)$/,
      async (_req, [id]) => {
        const run = store.getRun(Number(id));
        if (!run) throw new HttpError(404, "Run not found");
        const merged = await runner.repos.mergedRuns([run]);
        return { ...runView(run, merged.has(run.id), runner.wait(run), runner.liveStatus(run.id)), resolution: resolve(store, run) };
      },
    ],
    [
      "PATCH",
      /^\/api\/runs\/(\d+)$/,
      async (req, [id]) => {
        const run = store.getRun(Number(id));
        if (!run) throw new HttpError(404, "Run not found");
        const body = await readJson(req);
        if (!Object.hasOwn(body, "agent")) throw new HttpError(400, "Send {\"agent\": \"...\"} or {\"agent\": null}");
        if (run.status !== "awaiting_approval") throw new HttpError(409, "This run isn't waiting for approval");
        const job = store.getJob(run.jobId);
        const parsedAgent = await parseRunAgent(body, run.mode === "command" || job?.kind === "command");
        const updated = runner.setWaitingAgent(run.id, parsedAgent ?? null);
        if (!updated) throw new HttpError(409, "This run isn't waiting for approval");
        return runView(updated, false, runner.wait(updated));
      },
    ],
    [
      "GET",
      /^\/api\/runs\/(\d+)\/thread$/,
      async (_req, [id]) => {
        const run = store.getRun(Number(id));
        if (!run) throw new HttpError(404, "Run not found");
        // Every run of the item, oldest first, with their reports: the item's conversation.
        return (await itemOf(run)).runs;
      },
    ],
    [
      "GET",
      /^\/api\/runs\/(\d+)\/release-preview$/,
      async (_req, [id]) => {
        const preview = await runner.releasePreview(ctx.findRun(id)).catch((error: Error) => {
          throw new HttpError(409, error.message);
        });
        if (!preview) throw new HttpError(404, "This item has no changes to release");
        return preview;
      },
    ],
    [
      "GET",
      /^\/api\/runs\/(\d+)\/item$/,
      async (_req, [id]) => itemOf(ctx.findRun(id)),
    ],
    [
      "POST",
      /^\/api\/runs\/(\d+)\/(message|fix-job)$/,
      async (req, [id, operation]) => {
        const owner = ctx.sessions.get(req);
        if (!owner || ctx.chatSessions.has(req)) throw new HttpError(403, "Reply directly from the item");
        const body = await readJson(req);
        const message = typeof body.message === "string" ? body.message.trim() : "";
        const fixing = operation === "fix-job";
        if (fixing && Object.keys(body).some((key) => key !== "revision")) throw new HttpError(400, "Only the reviewed revision is accepted");
        if (!fixing && (!message || message.length > MAX_INSTRUCTIONS)) throw new HttpError(400, "Enter a shorter, non-empty message");
        const agent = fixing ? undefined : await parseRunAgent(body, false);
        const target = ctx.findRun(id);
        const snapshot = findJob(String(target.jobId));
        const base = await repairBase(snapshot, store.itemRuns(target.itemId));
        // No await between checking the snapshot and consuming it (enqueue or change status).
        const runs = store.itemRuns(target.itemId);
        const last = runs.at(-1)!;
        const work = runs.findLast((r) => r.mode !== "ask" && r.mode !== "propose") ?? last;
        const job = findJob(String(target.jobId));
        if (snapshot.repoPath !== job.repoPath) throw new HttpError(409, "The directory changed; refresh the item");
        const thread = threadView(runs, job, store.handoffsForItem(target.itemId, 1)[0], base, store.getSettings());
        if (body.revision !== thread.revision || runs.some((r) => r.status === "running" || r.status === "queued")) {
          throw new HttpError(409, "The item changed. Review the latest plan before replying.");
        }
        store.assertCanStart(target.itemId);
        store.assertIndependent(target.itemId);
        if (fixing) {
          if (!thread.jobFix || workspacePolicy(store, job.id).archived) throw new HttpError(409, "Ask for a new job fix before applying changes.");
          // Only the server's reviewed settings, never a patch supplied by the client.
          const updated = store.updateJob(job.id, { ...job, ...thread.jobFix.changes }, job.webhookToken)!;
          ctx.scheduler.sync(updated);
          return ctx.jobView(updated);
        }
        const waiting = work.status === "awaiting_approval";
        const command = job.kind === "command" || work.mode === "command";
        if (body.discussionOnly && body.action !== undefined) throw new HttpError(400, "Review the decision separately from the reply.");
        if (body.action === "retry" && command && !waiting && message === "Run again") {
          const original = runs.findLast((r) => r.mode === "command");
          if (original) return runner.retryCommand(original, owner.name);
        }
        if (body.action === "retry" || (body.action !== undefined && body.action !== thread.action)) throw new HttpError(409, "That action is no longer available");
        const proceed = thread.action === "proceed" && (approvalReply(message, thread.choices) ||
          (command && !thread.choices.length && /^approved[.!]?$/i.test(message)));
        if (body.discussionOnly && proceed) throw new HttpError(409, "This reply could approve work. Review the action before proceeding.");
        if (body.action === "proceed" && !proceed) throw new HttpError(409, "Choose an offered option before proceeding");
        if (body.action === "start" && message !== "Start work") throw new HttpError(400, "Use Start work or reply to discuss the plan");
        if (waiting && (body.action === "start" || proceed)) {
          const approved = runner.approve(work.id, owner.name, command ? null : message, agent);
          if (!approved) throw new HttpError(409, "This item is no longer waiting");
          return approved;
        }
        if (waiting && !command) return runner.propose(work.id, agent, message);
        // The initial proposal may have a higher ID than the work it preceded.
        const parent = last.mode === "propose" ? work : last;
        const next = runner.followUp(parent, message, proceed ? "change" : "ask", agent, command && proceed ? base : null);
        return store.updateRun(next.id, { requestedBy: owner.name });
      },
    ],
    [
      "GET",
      /^\/api\/runs\/(\d+)\/changes$/,
      async (_req, [id], url) => {
        const run = store.getRun(Number(id));
        if (!run) throw new HttpError(404, "Run not found");
        const job = findJob(String(run.jobId));
        const changes = await runner.repos.changes(job, run, url.searchParams.get("since") === "base");
        if (!changes) throw new HttpError(404, "This run left no commits to show");
        return changes;
      },
    ],
    [
      "GET",
      /^\/api\/runs\/(\d+)\/log$/,
      async (_req, [id], url) => {
        const run = store.getRun(Number(id));
        if (!run) throw new HttpError(404, "Run not found");
        const tail = intParam(url, "tail");
        let offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
        if (tail !== undefined) {
          const size = (await stat(runner.logPath(run.id)).catch(() => ({ size: 0 }))).size;
          offset = Math.max(0, size - Math.min(Math.max(tail, 0), MAX_LOG_TAIL));
        }
        const { text, next, size } = await readChunk(runner.logPath(run.id), offset);
        return { text, offset: next, size, done: !ACTIVE_STATUSES.includes(run.status) && next >= size };
      },
    ],
    [
      "POST",
      /^\/api\/runs\/(\d+)\/approve$/,
      async (req, [id]) => {
        const existing = store.getRun(Number(id));
        if (!existing) throw new HttpError(404, "Run not found");
        const body = await readJson(req);
        const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";
        if (instructions.length > MAX_INSTRUCTIONS) {
          throw new HttpError(400, "Fix the highlighted fields", { instructions: `Keep it under ${MAX_INSTRUCTIONS} characters` });
        }
        const job = store.getJob(existing.jobId);
        const parsedAgent = await parseRunAgent(body, existing.mode === "command" || job?.kind === "command");
        checkApproval(existing, body);
        const run = runner.approve(Number(id), ctx.sessions.get(req)?.name, instructions || null, parsedAgent);
        if (!run) throw new HttpError(409, "This run isn't waiting for approval");
        const sourceChatId = ctx.chatSessions.get(req)?.chatId;
        return sourceChatId !== undefined ? store.updateRun(run.id, { sourceChatId }) : run;
      },
    ],
    [
      "POST",
      /^\/api\/runs\/(\d+)\/propose$/,
      async (req, [id]) => {
        const existing = store.getRun(Number(id));
        if (!existing) throw new HttpError(404, "Run not found");
        const body = await readJson(req);
        const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";
        if (instructions.length > MAX_INSTRUCTIONS) {
          throw new HttpError(400, "Fix the highlighted fields", { instructions: `Keep it under ${MAX_INSTRUCTIONS} characters` });
        }
        const job = store.getJob(existing.jobId);
        const parsedAgent = await parseRunAgent(body, existing.mode === "command" || job?.kind === "command");
        const proposal = runner.propose(Number(id), parsedAgent, instructions || null);
        if (!proposal) throw new HttpError(409, "This run isn't waiting for approval");
        const sourceChatId = ctx.chatSessions.get(req)?.chatId;
        return sourceChatId !== undefined ? store.updateRun(proposal.id, { sourceChatId }) : proposal;
      },
    ],
    [
      "POST",
      /^\/api\/runs\/(\d+)\/(replied|closed)$/,
      async (req, [id, mark]) => {
        const run = store.getRun(Number(id));
        if (!run) throw new HttpError(404, "Run not found");
        if (ACTIVE_STATUSES.includes(run.status)) throw new HttpError(409, "Wait for the run to finish");
        const body = await readJson(req);
        if (typeof body.value !== "boolean") throw new HttpError(400, "Send {\"value\": true} or {\"value\": false}");
        const at = body.value ? new Date().toISOString() : null;
        if (mark === "closed") {
          store.assertIndependent(run.itemId, false);
          store.assertCanStart(run.itemId);
          const target = closableWork(store.itemRuns(run.itemId));
          if ("reason" in target) throw new HttpError(409, target.reason);
          if (target.work.id !== run.id) throw new HttpError(409, "Review the latest work before closing or reopening.");
        }
        return store.updateRun(run.id, mark === "replied" ? { repliedAt: at } : { closedAt: at });
      },
    ],
    [
      "POST",
      /^\/api\/items\/batch$/,
      async (req) => {
        const body = await readJson(req);
        const ids = body.runIds;
        if (!Array.isArray(ids) || ids.length < 2 || ids.length > MAX_BULK_ITEMS || !ids.every((id) => Number.isInteger(id) && id > 0)) {
          throw new HttpError(400, `Send {"runIds": [...]} with 2 to ${MAX_BULK_ITEMS} run ids`);
        }
        const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";
        if (instructions.length > MAX_INSTRUCTIONS) {
          throw new HttpError(400, "Fix the highlighted fields", { instructions: `Keep it under ${MAX_INSTRUCTIONS} characters` });
        }
        const parsedAgent = await parseRunAgent(body, false);
        if (ctx.unattended.has(req) && ids.some(id => store.managerHold(ctx.findRun(String(id)).itemId))) {
          throw new HttpError(403, "A selected attempt is reserved for the owner.");
        }
        checkReviewedJob(ctx, ctx.findRun(String(ids[0])).jobId, body);
        if (body.expectedRevisions !== undefined) {
          const revisions = body.expectedRevisions;
          if (!Array.isArray(revisions) || revisions.length !== ids.length) throw new HttpError(400, "Review every selected item.");
          // Same synchronous section as batchItems: new discussion or handoff needs another review.
          for (const [i, runId] of ids.entries()) {
            const run = ctx.findRun(String(runId));
            const thread = threadView(store.itemRuns(run.itemId), findJob(String(run.jobId)), store.handoffsForItem(run.itemId, 1)[0], null, store.getSettings());
            if (revisions[i] !== thread.revision) throw new HttpError(409, "A selected item changed. Review the batch again.");
          }
        }
        return runner.batchItems(ids as number[], {
          instructions: instructions || null,
          agent: parsedAgent,
          requestedBy: ctx.sessions.get(req)?.name,
          sourceChatId: ctx.chatSessions.get(req)?.chatId,
        });
      },
    ],
    [
      "POST",
      /^\/api\/items\/(\d+)\/batch\/(accept|split)$/,
      async (req, [id, decision]) => {
        const body = await readJson(req);
        if (!Number.isInteger(body.expectedRunId)) throw new HttpError(400, "Supply the latest reviewed run id as expectedRunId");
        if (ctx.unattended.has(req) && store.managerHold(Number(id))) throw new HttpError(403, "This batch is reserved for the owner.");
        return runner.decideBatch(Number(id), decision === "accept" ? "accepted" : "split", Number(body.expectedRunId));
      },
    ],
    [
      "POST",
      /^\/api\/items\/closed$/,
      async (req) => {
        // Closes (or reopens) the items of these runs at once, as Close item does for one. An item that
        // can't be is skipped with the reason, so one doesn't stop the rest.
        const body = await readJson(req);
        const ids = body.runIds;
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_BULK_ITEMS || !ids.every((id) => Number.isInteger(id) && id > 0)) {
          throw new HttpError(400, `Send {"runIds": [...]} with 1 to ${MAX_BULK_ITEMS} run ids`);
        }
        if (typeof body.value !== "boolean") throw new HttpError(400, "Send {\"value\": true} to close or {\"value\": false} to reopen");
        const at = body.value ? new Date().toISOString() : null;
        const changed: number[] = [];
        const skipped: { runId: number; reason: string }[] = [];
        const seen = new Set<number>();
        for (const id of ids as number[]) {
          const run = store.getRun(id);
          if (!run) {
            skipped.push({ runId: id, reason: "Run not found" });
            continue;
          }
          if (seen.has(run.itemId)) continue;
          seen.add(run.itemId);
          const batch = store.batchFor(run.itemId);
          if (batch && (batch.id === run.itemId || batch.outcome !== "split")) {
            skipped.push({ runId: id, reason: `Review batch #${batch.id} instead` });
            continue;
          }
          const target = closableWork(store.itemRuns(run.itemId));
          if ("reason" in target) {
            skipped.push({ runId: id, reason: target.reason });
            continue;
          }
          if (target.work.id !== id) {
            skipped.push({ runId: id, reason: "The work changed; review the latest run" });
            continue;
          }
          if (ctx.unattended.has(req) && store.managerHold(run.itemId)) {
            skipped.push({ runId: id, reason: "This attempt is reserved for the owner" });
            continue;
          }
          if (store.itemHeldByPi(run.itemId)) {
            skipped.push({ runId: id, reason: "Return this item from Pi first" });
            continue;
          }
          if ((target.work.closedAt !== null) === body.value) continue;
          store.updateRun(target.work.id, { closedAt: at });
          changed.push(id);
        }
        return { changed, skipped };
      },
    ],
    [
      "POST",
      /^\/api\/watches\/check$/,
      async () => {
        const jobs = store.listJobs().filter((job) => job.enabled && job.watchCommand);
        const results = [];
        for (const job of jobs) {
          const result = await runner.watch(job);
          results.push({ jobId: job.id, started: result.runs.length, error: result.error });
        }
        return results;
      },
    ],
    [
      "POST",
      /^\/api\/runs\/(\d+)\/follow-up$/,
      async (req, [id]) => {
        const previous = store.getRun(Number(id));
        if (!previous) throw new HttpError(404, "Run not found");
        if (ACTIVE_STATUSES.includes(previous.status)) throw new HttpError(409, "Follow up on a run once it has finished");
        const body = await readJson(req);
        const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";
        if (!instructions) throw new HttpError(400, "Fix the highlighted fields", { instructions: "Say what the agent should do" });
        if (instructions.length > MAX_INSTRUCTIONS) {
          throw new HttpError(400, "Fix the highlighted fields", { instructions: `Keep it under ${MAX_INSTRUCTIONS} characters` });
        }
        if (body.mode !== undefined && body.mode !== "ask" && body.mode !== "change") {
          throw new HttpError(400, "Fix the highlighted fields", { mode: 'Use "ask" or "change"' });
        }
        const job = store.getJob(previous.jobId);
        const parsedAgent = await parseRunAgent(body, previous.mode === "command" || job?.kind === "command");
        checkReviewedJob(ctx, previous.jobId, body);
        const run = runner.followUp(previous, instructions, body.mode === "ask" ? "ask" : "change", parsedAgent);
        const sourceChatId = ctx.chatSessions.get(req)?.chatId;
        return store.updateRun(run.id, {
          requestedBy: ctx.sessions.get(req)?.name ?? null,
          ...(sourceChatId !== undefined ? { sourceChatId } : {}),
        });
      },
    ],
    [
      "POST",
      /^\/api\/runs\/(\d+)\/(?:release|ship)$/,
      async (req, [id]) => {
        const run = ctx.findRun(id);
        // The head the owner reviewed (optional, for older clients): releasing refuses if the item moved on.
        const body = await readJson(req);
        if (body.expectedHead !== undefined && (typeof body.expectedHead !== "string" || !/^[0-9a-f]{40}$/.test(body.expectedHead))) {
          throw new HttpError(400, "expectedHead must be a full commit id");
        }
        checkReviewedJob(ctx, run.jobId, body);
        const released = await runner.release(run, { expectedHead: body.expectedHead as string | undefined, requestedBy: ctx.sessions.get(req)?.name,
          reauthorize: () => {
            checkReviewedJob(ctx, run.jobId, body);
            if (body.expectedReleaseAgent !== undefined) {
              const latest = store.itemRuns(run.itemId).at(-1);
              const currentAgent = latest?.agentOverride ? latest.agent : launcherFor(findJob(String(run.jobId)), store.getSettings());
              if (body.expectedReleaseAgent !== currentAgent) throw new HttpError(409, "The release agent changed. Review again.");
            }
          },
        });
        const sourceChatId = ctx.chatSessions.get(req)?.chatId;
        return sourceChatId !== undefined ? store.updateRun(released.id, { sourceChatId }) : released;
      },
    ],
    [
      "POST",
      /^\/api\/runs\/(\d+)\/reverify$/,
      async (req, [id]) => {
        const run = ctx.findRun(id);
        const body = await readJson(req);
        if (body.manual !== undefined && typeof body.manual !== "boolean") {
          throw new HttpError(400, 'Send {"manual": true} or {}');
        }
        const target = reverifyTarget(store.itemRuns(run.itemId), run);
        if (!target) throw new HttpError(409, "This item has no finished release to check again");
        const result = await runner.reverify(target, { manual: body.manual === true });
        return { ...result, item: await itemOf(target) };
      },
    ],
    [
      "POST",
      /^\/api\/runs\/(\d+)\/cancel$/,
      async (req, [id]) => {
        const body = await readJson(req);
        if (body.expectedStatus !== undefined) {
          const current = ctx.findRun(id);
          if (body.expectedStatus !== "awaiting_approval" || current.status !== "awaiting_approval") {
            throw new HttpError(409, "This run is no longer waiting for approval. Nothing was canceled.");
          }
          checkApproval(current, body);
        }
        const run = runner.cancel(Number(id));
        if (!run) throw new HttpError(404, "Run not found");
        return run;
      },
    ],
  ];

  function checkApproval(run: Run, body: Record<string, unknown>) {
    checkReviewedJob(ctx, run.jobId, body);
    if (body.expectedRunAgent !== undefined && store.getRun(run.id)?.agent !== body.expectedRunAgent) {
      throw new HttpError(409, "The selected agent changed. Review again before starting work.");
    }
    if (body.expectedRevision !== undefined && body.expectedRevision !== threadView(
      store.itemRuns(run.itemId), findJob(String(run.jobId)), store.handoffsForItem(run.itemId, 1)[0], null, store.getSettings(),
    ).revision) throw new HttpError(409, "The item changed. Review it again.");
  }

  async function parseRunAgent(body: Record<string, unknown>, isCommand: boolean): Promise<string | null | undefined> {
    if (body.agent === undefined) return undefined;
    if (body.agent === null || (typeof body.agent === "string" && body.agent.trim() === "")) return null;
    if (isCommand) throw new HttpError(400, "Fix the highlighted fields", { agent: "Command jobs don't use an agent" });
    const candidate = typeof body.agent === "string" ? body.agent.trim() : body.agent;
    const problem = await agentError(candidate, store.getSettings(), runner.piModels);
    if (problem) throw new HttpError(400, "Fix the highlighted fields", { agent: problem });
    return candidate as string;
  }

  /** A run's item, with every run's full report, related chats, and any partial releases this item's runs verified. */
  async function itemOf(run: Run) {
    const runs = store.itemRuns(run.itemId);
    const merged = await runner.repos.mergedRuns(runs);
    const verifiedReleases = runs.flatMap((r) =>
      store.verifiedByRun(r.id).map((v) => ({
        runId: v.id,
        itemId: v.itemId,
        jobId: v.jobId,
        jobName: store.getJob(v.jobId)?.name ?? `Job #${v.jobId}`,
      })),
    );
    const handoffs = await ctx.handoffs.enrich(store.handoffsForItem(run.itemId));
    const latest = handoffs[0] ?? null;
    const job = store.getJob(run.jobId);
    return {
      ...itemView(
        runs.map((r) => ({ ...runView(r, merged.has(r.id), runner.wait(r), runner.liveStatus(r.id)), resolution: resolve(store, r, runs) })),
        store.getJob(run.jobId),
        store.succeededItems().get(run.jobId) ?? null,
        store.batchFor(run.itemId),
      ),
      thread: job ? threadView(runs, job, latest ?? undefined, await repairBase(job, runs), store.getSettings()) : undefined,
      reports: store.handoffReports(run.itemId),
      latestHandoff: latest ? summarizeHandoff(latest) : null,
      handoffs,
      chats: store.chatsForItem(run.itemId),
      verifiedReleases,
    };
  }
}
