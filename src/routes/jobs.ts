import { readFile, rm } from "node:fs/promises";
import { privateDir, workspacePolicy } from "../workspace.ts";
import { HttpError, bearerToken, newToken, prettyPayload, readBody, readJson, safeEqual } from "../http.ts";
import { ACTIVE_STATUSES, type Job, type Run } from "../store.ts";
import { agentError, normalizeFolder, validateJob } from "../validate.ts";
import type { AppContext, Route } from "./context.ts";

const MAX_ORGANIZE_MOVES = 200;

export function jobRoutes(ctx: AppContext): Route[] {
  const { store, runner, scheduler, findJob, jobView } = ctx;
  const update: Route[2] = async (req, [id]) => {
    const existing = findJob(id);
    const body = await readJson(req);
    const input = await validateJob(body, store.getSettings(), existing, runner.piModels);
    if (store.getJob(existing.id)?.updatedAt !== existing.updatedAt) throw new HttpError(409, "The job changed; reload it and retry");
    const policy = workspacePolicy(store, existing.id);
    if (policy.archived) throw new HttpError(409, "Clone this archived job to resume work");
    if (policy.configured && input.repoPath !== existing.repoPath) {
      throw new HttpError(409, "Clone without private history before moving this job to a different repository");
    }
    if (input.autoRelease && !existing.autoRelease && store.db.prepare(
      "SELECT 1 FROM workspace_findings f JOIN runs r ON f.item_id=r.id WHERE r.job_id=?"
    ).get(existing.id)) throw new HttpError(409, "Jobs linked to findings must keep manual release");
    if (policy.enabled && (input.command !== existing.command || input.prompt !== existing.prompt) &&
      (ctx.chatSessions.has(req) || body.reviewWorkspace !== true)) {
      throw new HttpError(409, "Review this workspace before changing the task. Confirm with reviewWorkspace: true or clone the job.");
    }
    const token =
      body.webhookEnabled === undefined
        ? existing.webhookToken
        : body.webhookEnabled === true
          ? (existing.webhookToken ?? newToken())
          : null;
    const job = store.updateJob(existing.id, input, token)!;
    scheduler.sync(job);
    return jobView(job);
  };
  return [
    [
      "GET",
      /^\/api\/jobs$/,
      async () => {
        const latest = store.latestRuns();
        return store.listJobs().map((job) => jobView(job, latest.get(job.id) ?? null));
      },
    ],
    [
      "POST",
      /^\/api\/jobs$/,
      async (req) => {
        const body = await readJson(req);
        const input = await validateJob(body, store.getSettings(), null, runner.piModels);
        const job = store.createJob(input, body.webhookEnabled === true ? newToken() : null);
        scheduler.sync(job);
        let initialRun: Run | null = null;
        let initialWatch = null;
        if (job.enabled && body.checkWatchAfter === true && job.watchCommand) {
          initialWatch = await runner.watch(job);
        } else if (job.enabled && body.runAfter === true) {
          const started = startRun(job, "manual", null);
          const sourceChatId = ctx.chatSessions.get(req)?.chatId;
          initialRun = store.updateRun(started.id, {
            requestedBy: ctx.sessions.get(req)?.name ?? null,
            ...(sourceChatId !== undefined ? { sourceChatId } : {}),
          });
        }
        const refreshed = store.getJob(job.id)!;
        return {
          ...jobView(refreshed),
          ...(initialRun ? { initialRun } : {}),
          ...(initialWatch ? { initialWatch } : {}),
        };
      },
    ],
    [
      "POST",
      /^\/api\/jobs\/organize$/,
      async (req) => {
        const body = await readJson(req);
        if (!Array.isArray(body.moves) || body.moves.length === 0) {
          throw new HttpError(400, "Fix the highlighted fields", { moves: "Provide at least one {jobId, folder} move" });
        }
        if (body.moves.length > MAX_ORGANIZE_MOVES) {
          throw new HttpError(400, "Fix the highlighted fields", { moves: `At most ${MAX_ORGANIZE_MOVES} jobs at once` });
        }
        const moves: { jobId: number; folder: string | null }[] = [];
        const seen = new Set<number>();
        for (let i = 0; i < body.moves.length; i++) {
          const entry = body.moves[i];
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            throw new HttpError(400, "Fix the highlighted fields", { [`moves.${i}`]: "Each move must be {jobId, folder}" });
          }
          const { jobId, folder: rawFolder } = entry as { jobId?: unknown; folder?: unknown };
          if (typeof jobId !== "number" || !Number.isInteger(jobId) || jobId < 1) {
            throw new HttpError(400, "Fix the highlighted fields", { [`moves.${i}.jobId`]: "jobId must be a positive integer" });
          }
          if (seen.has(jobId)) {
            throw new HttpError(400, "Fix the highlighted fields", { [`moves.${i}.jobId`]: `Job #${jobId} is listed more than once` });
          }
          if (!store.getJob(jobId)) {
            throw new HttpError(404, `Job #${jobId} not found`);
          }
          const { folder, error: folderError } = normalizeFolder(rawFolder);
          if (folderError) {
            throw new HttpError(400, "Fix the highlighted fields", { [`moves.${i}.folder`]: folderError });
          }
          seen.add(jobId);
          moves.push({ jobId, folder });
        }
        const updated = store.organizeJobs(moves);
        const latest = store.latestRuns();
        return { changed: updated.length, jobs: updated.map((job) => jobView(job, latest.get(job.id) ?? null)) };
      },
    ],
    [
      "POST",
      /^\/api\/jobs\/folders\/rename$/,
      async (req) => {
        const body = await readJson(req);
        const fromResult = normalizeFolder(body.from);
        const toResult = normalizeFolder(body.to);
        const fields: Record<string, string> = {};
        if (fromResult.error) fields.from = fromResult.error;
        else if (!fromResult.folder) fields.from = "Current folder name is required";
        if (toResult.error) fields.to = toResult.error;
        if (Object.keys(fields).length > 0) throw new HttpError(400, "Fix the highlighted fields", fields);
        const from = fromResult.folder!;
        const to = toResult.folder;
        if (from === to) return { changed: 0, jobs: [] };
        const updated = store.renameFolder(from, to);
        if (updated.length === 0) throw new HttpError(404, `No jobs are in folder "${from}"`);
        const latest = store.latestRuns();
        return { changed: updated.length, jobs: updated.map((job) => jobView(job, latest.get(job.id) ?? null)) };
      },
    ],
    [
      "POST",
      /^\/api\/jobs\/preflight$/,
      async (req) => {
        const body = await readJson(req);
        const draftBody = body.job && typeof body.job === "object" && !Array.isArray(body.job) ? (body.job as Record<string, unknown>) : body;
        const input = await validateJob(draftBody, store.getSettings(), null, runner.piModels);
        return runner.preflightJob(
          { ...input, webhookEnabled: draftBody.webhookEnabled === true },
          { checkWatch: body.checkWatch !== false, runCheck: body.runCheck === true },
        );
      },
    ],
    [
      "GET",
      /^\/api\/jobs\/(\d+)$/,
      async (_req, [id]) => {
        const job = findJob(id);
        const handoffs = await ctx.handoffs.enrich(store.handoffsForJob(job.id));
        return { ...jobView(job), chats: store.chatsForJob(job.id), watchRuns: store.listWatchRuns(job.id, 10), handoffs };
      },
    ],
    [
      "GET",
      /^\/api\/jobs\/(\d+)\/watches$/,
      async (_req, [id], url) => {
        const job = findJob(id);
        const logPath = runner.watchLogPath(job.id);
        const log = url.searchParams.get("log") === "1" ? await readFile(logPath, "utf8").then((s) => s.slice(-32_768), () => "") : undefined;
        return { runs: store.listWatchRuns(job.id, 25), ...(log !== undefined ? { log } : {}) };
      },
    ],
    [
      "POST",
      /^\/api\/jobs\/(\d+)\/preflight$/,
      async (req, [id]) => {
        const job = findJob(id);
        const body = await readJson(req);
        return runner.preflightJob(job, { checkWatch: body.checkWatch !== false, runCheck: body.runCheck === true });
      },
    ],
    ["PUT", /^\/api\/jobs\/(\d+)$/, update],
    ["PATCH", /^\/api\/jobs\/(\d+)$/, update],
    [
      "DELETE",
      /^\/api\/jobs\/(\d+)$/,
      async (req, [id], url) => {
        const job = findJob(id);
        const hasWorkspace = workspacePolicy(store, job.id).configured;
        if (hasWorkspace && (url.searchParams.get("workspace") !== "delete" || !ctx.sessions.get(req)?.id)) {
          throw new HttpError(409, "Confirm deletion of this job, its private workspace, reports and evidence in Jobs");
        }
        if (store.countRuns(job.id, ACTIVE_STATUSES) > 0) {
          throw new HttpError(409, "Cancel or dismiss this job's waiting, queued and running runs before deleting it");
        }
        const runIds = store.runIdsForJob(job.id);
        scheduler.remove(job.id);
        await runner.cleanupJobWorktrees(job);
        if (store.countRuns(job.id, ACTIVE_STATUSES)) throw new HttpError(409, "The job started a new run");
        const dirs = hasWorkspace ? ["workspaces", "workspace-reports"].map((root) =>
          privateDir(ctx.config.stateDir, [root, String(job.id)], false)) : [];
        store.deleteJob(job.id);
        await Promise.all([
          ...dirs.map((dir) => rm(dir, { recursive: true, force: true })),
          rm(runner.watchLogPath(job.id), { force: true }),
          ...runIds.flatMap((runId) => [rm(runner.logPath(runId), { force: true }), rm(runner.logPath(runId).replace(/\.log$/, ".payload"), { force: true })]),
        ]);
        return { ok: true };
      },
    ],
    [
      "POST",
      /^\/api\/jobs\/(\d+)\/run$/,
      async (req, [id]) => {
        const job = findJob(id);
        const body = await readJson(req);
        let payload: string | null = null;
        if (typeof body.payload === "string") {
          payload = body.payload.trim() ? prettyPayload(body.payload.trim()) : null;
        } else if (body.payload !== undefined && body.payload !== null) {
          payload = JSON.stringify(body.payload, null, 2);
        }
        if (payload === null && body.allowEmptyPayload !== true && job.kind === "agent" && (job.watchCommand !== null || job.prompt.includes("{{payload}}"))) {
          throw new HttpError(
            409,
            job.watchCommand
              ? 'This job runs on items from its watch command. Check its watch instead, pass {"payload": ...}, or pass {"allowEmptyPayload": true} to run anyway'
              : 'This job expects {{payload}} in its instructions. Pass {"payload": ...}, or pass {"allowEmptyPayload": true} to run without one',
          );
        }
        let explicitAgent: string | undefined;
        if (body.agent !== undefined && body.agent !== null && body.agent !== "") {
          if (job.kind === "command") throw new HttpError(400, "Fix the highlighted fields", { agent: "Command jobs don't use an agent" });
          const candidate = typeof body.agent === "string" ? body.agent.trim() : body.agent;
          const problem = await agentError(candidate, store.getSettings(), runner.piModels);
          if (problem) throw new HttpError(400, "Fix the highlighted fields", { agent: problem });
          explicitAgent = candidate as string;
        }
        const run = startRun(job, "manual", payload, explicitAgent);
        const sourceChatId = ctx.chatSessions.get(req)?.chatId;
        return store.updateRun(run.id, {
          requestedBy: ctx.sessions.get(req)?.name ?? null,
          ...(sourceChatId !== undefined ? { sourceChatId } : {}),
        });
      },
    ],
    [
      "POST",
      /^\/api\/jobs\/(\d+)\/watch$/,
      async (_req, [id]) => {
        const job = findJob(id);
        if (!job.watchCommand) throw new HttpError(409, "This job has no watch command");
        if (!job.enabled) throw new HttpError(409, "Job is paused");
        return runner.watch(job);
      },
    ],
    [
      "POST",
      /^\/api\/jobs\/(\d+)\/webhook-token$/,
      async (_req, [id]) => {
        const job = findJob(id);
        if (!job.webhookToken) throw new HttpError(409, "The webhook trigger is off for this job");
        return jobView(store.updateJob(job.id, job, newToken())!);
      },
    ],
    [
      "POST",
      /^\/api\/hooks\/(\d+)$/,
      async (req, [id], url) => {
        const job = store.getJob(Number(id));
        const supplied = bearerToken(req) ?? url.searchParams.get("token");
        if (!job?.webhookToken || !supplied || !safeEqual(supplied, job.webhookToken)) {
          throw new HttpError(401, "Unknown job or invalid token");
        }
        if (!job.enabled) throw new HttpError(409, "Job is paused");
        const raw = (await readBody(req)).trim();
        return startRun(job, "webhook", raw ? prettyPayload(raw) : null);
      },
    ],
  ];

  function startRun(job: Job, trigger: "manual" | "webhook", payload: string | null, agent?: string) {
    const result = runner.trigger(job, trigger, payload, agent ? { agent } : {});
    if ("skipped" in result) throw new HttpError(409, result.skipped);
    return result.run;
  }
}
