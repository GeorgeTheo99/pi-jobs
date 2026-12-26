import { createHmac, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { parseJobFlow } from "../../shared/job-flow.ts";
import { directoryKey } from "../git.ts";
import { bearerToken, HttpError, MAX_BODY_BYTES, newToken, readJson, safeEqual } from "../http.ts";
import { MAX_JOB_FILE, type JobDefinition as Fields, type JobOperation as Operation } from "../job-file.ts";
import { MAX_QUEUED_PER_JOB, type Runner } from "../runner.ts";
import { ACTIVE_STATUSES, ItemHandedOffError, WAITING_STATUSES, type Job, type JobInput, type Store } from "../store.ts";
import { agentError, checkJobUpdate, jobRepoPath, validateJob } from "../validate.ts";
import { workspacePolicy, workspaceView } from "../workspace.ts";
import type { AppContext, Route } from "./context.ts";

const LIMIT = 200;
interface Row {
  index: number;
  id: number | null;
  name: string;
  status: "create" | "update" | "run" | "archive" | "delete" | "skip" | "error";
  changes: Record<string, { before: unknown; after: unknown }>;
  warning?: string;
  error?: string;
  runId?: number;
}

// Only definition fields cross this boundary, in either direction. Never spread a stored job into a response.
const fields = {
  name: "string", description: "text", folder: "text", kind: "string", repoPath: "string", baseRef: "string",
  prompt: "string", flow: "flow", command: "text", agent: "text", schedule: "text", timeoutMinutes: "number", retries: "number",
  setupCommand: "text", checkCommand: "text", checkTimeoutMinutes: "minutes", watchCommand: "text",
  pushBranch: "boolean", catchUp: "boolean", approveRuns: "boolean", proposeBeforeApproval: "boolean",
  releaseInstructions: "text", verifyCommand: "text", autoRelease: "boolean", autoReverify: "boolean",
  enabled: "boolean", webhookEnabled: "boolean",
} satisfies Record<keyof JobInput | "webhookEnabled", "boolean" | "string" | "text" | "number" | "minutes" | "flow">;

function definition(job: JobInput, webhookEnabled: boolean): Fields {
  return Object.fromEntries((Object.keys(fields) as (keyof typeof fields)[]).map((key) =>
    [key, key === "webhookEnabled" ? webhookEnabled : job[key] ?? null]));
}

function plainObject(value: unknown): value is Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function checkFields(input: Fields, editing: boolean) {
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_BODY_BYTES) throw new HttpError(413, "Job definition exceeds 256 KiB");
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(fields, key)) throw new HttpError(400, `Unknown job field: ${key}`);
    if (editing && ["name", "kind", "repoPath", "flow"].includes(key)) throw new HttpError(400, `Edit ${key} on one job at a time`);
    const type = fields[key as keyof typeof fields];
    if (type === "flow") {
      if (value !== null && !plainObject(value)) throw new HttpError(400, "Invalid value for flow");
      try {
        parseJobFlow(value);
      } catch (error) {
        throw new HttpError(400, `flow: ${(error as Error).message}`);
      }
      continue;
    }
    if (type === "text" ? value !== null && typeof value !== "string" :
        type === "minutes" ? value !== null && typeof value !== "number" : typeof value !== type) {
      throw new HttpError(400, `Invalid value for ${key}`);
    }
    if (typeof value === "string" && value.includes("\0")) throw new HttpError(400, `Invalid character in ${key}`);
  }
}

function only(body: Fields, keys: string[]) {
  if (Object.keys(body).some((key) => !keys.includes(key))) throw new HttpError(400, "Unexpected request field");
}

function ids(value: unknown): number[] {
  if (!Array.isArray(value) || !value.length || value.length > LIMIT || value.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw new HttpError(400, `Provide 1–${LIMIT} positive integer jobIds`);
  }
  if (new Set(value).size !== value.length) throw new HttpError(400, "Duplicate jobIds");
  return value;
}

function flat(value: unknown): value is Fields {
  return plainObject(value) &&
    Object.entries(value).every(([key, v]) => v === null || typeof v !== "object" || key === "flow");
}

function operation(body: Fields): Operation {
  const { action, jobs, updateExisting, changes } = body;
  if (action === "import") {
    only(body, ["action", "jobs", "updateExisting"]);
    if (!Array.isArray(jobs) || !jobs.length || jobs.length > LIMIT || !jobs.every(flat)) {
      throw new HttpError(400, `Provide 1–${LIMIT} plain job definitions`);
    }
    if (updateExisting !== undefined && typeof updateExisting !== "boolean") throw new HttpError(400, "Expected boolean updateExisting");
    return { action, jobs, updateExisting: updateExisting === true };
  }
  if (action === "edit") {
    only(body, ["action", "jobIds", "changes"]);
    if (!flat(changes) || !Object.keys(changes).length) throw new HttpError(400, "Provide changes to apply");
    const jobIds = ids(body.jobIds);
    if (Buffer.byteLength(JSON.stringify(changes)) * jobIds.length > MAX_JOB_FILE) throw new HttpError(413, "Apply this edit to fewer jobs at once");
    return { action, jobIds, changes };
  }
  if (action === "run" || action === "archive" || action === "delete") {
    only(body, ["action", "jobIds"]);
    return { action, jobIds: ids(body.jobIds) };
  }
  throw new HttpError(400, "Unknown bulk action");
}

function identity({ name, repoPath }: { name?: unknown; repoPath?: unknown }) {
  const repo = typeof repoPath === "string" ? jobRepoPath(repoPath) : "";
  if (typeof name !== "string" || !name.trim() || !path.isAbsolute(repo)) return null;
  return JSON.stringify([name.trim(), directoryKey(repo)]);
}

interface Target { job: Job | null; fields: Fields; error?: string }
function targets(store: Store, op: Operation): Target[] {
  if (op.action !== "import") return op.jobIds.map((id) => ({ job: store.getJob(id), fields: op.action === "edit" ? op.changes : {} }));
  const existing = Map.groupBy(store.listJobs(), identity);
  const incoming = Map.groupBy(op.jobs, identity);
  return op.jobs.map((fields) => {
    const key = identity(fields);
    const matches = key ? existing.get(key) ?? [] : [];
    if (key && incoming.get(key)!.length > 1) return { job: null, fields, error: "Duplicate job name and repository in this import" };
    if (matches.length > 1) return { job: null, fields, error: "More than one existing job matches this name and repository" };
    return { job: matches[0] ?? null, fields };
  });
}

function errorText(error: unknown): string {
  if (error instanceof ItemHandedOffError) return error.message;
  if (!(error instanceof HttpError)) return "Job validation failed";
  return error.fields ? Object.entries(error.fields).map(([key, message]) => `${key}: ${message}`).join("; ") : error.message;
}

/** No lock is held while git and Pi validate a draft. The caller rechecks the snapshot before writing. */
async function validate(ctx: AppContext, op: Operation, target: Target, settings: ReturnType<Store["getSettings"]>) {
  const { job, fields } = target;
  if (target.error) return { error: target.error };
  if (op.action !== "import" && !job) return { error: "Job not found" };
  if (op.action === "delete" || op.action === "archive") return {};
  try {
    checkFields(fields, op.action === "edit");
    if (op.action === "import" && job && !op.updateExisting) return {};
    const draft = op.action === "import" ? { ...fields, enabled: job?.enabled ?? false, repoPath: job?.repoPath ?? fields.repoPath } : fields;
    const input = await validateJob(draft, settings, job, ctx.runner.piModels);
    if (op.action === "run" && input.kind === "agent") {
      const problem = await agentError(input.agent ?? settings.defaultAgent, settings, ctx.runner.piModels);
      if (problem) return { error: problem };
    }
    return { input };
  } catch (error) {
    return { error: errorText(error) };
  }
}

function checkIdle(ctx: AppContext, job: Job, deleting: boolean) {
  const { store, runner } = ctx;
  if (store.countRuns(job.id, ACTIVE_STATUSES)) throw new HttpError(409, "Finish or dismiss waiting, queued and running runs first");
  if (store.db.prepare("SELECT 1 FROM batch_members b JOIN runs r ON r.id=b.batch_id WHERE r.job_id=? AND b.outcome='active'").get(job.id)) {
    throw new HttpError(409, "Resolve or split this job's active batches first");
  }
  // Job-level Pi sessions can be resumed even after the window closes. Don't cascade-delete their records.
  if (deleting && store.listHandoffs({ jobId: job.id, limit: 1 }).length) {
    throw new HttpError(409, "Delete jobs with Pi sessions individually");
  }
  // Include the interval between launching Pi and recording the handoff.
  for (const item of store.db.prepare("SELECT DISTINCT item_id FROM runs WHERE job_id=?").iterate(job.id)) {
    store.assertCanStart(Number(item.item_id));
  }
  if (store.db.prepare("SELECT 1 FROM chat_turns WHERE status='running'").get() && store.chatsForJob(job.id).some(({ id }) =>
    ctx.chats.isBusy(id) || store.db.prepare("SELECT 1 FROM chat_turns WHERE chat_id=? AND status='running'").get(id))) {
    throw new HttpError(409, "Wait for this job's chat to finish");
  }
  if (runner.jobBusy(job.id)) throw new HttpError(409, "Wait for this job’s runs, watch or release checks to finish");
}

function diff(row: Row, before: Fields, after: Fields) {
  for (const [key, value] of Object.entries(after)) {
    const unchanged = key === "flow" && Object.hasOwn(before, "flow")
      ? JSON.stringify(before.flow) === JSON.stringify(value)
      : before[key] === value;
    if (!unchanged) row.changes[key] = { before: before[key] ?? null, after: value };
  }
}

function plan(ctx: AppContext, op: Operation, target: Target, draft: Awaited<ReturnType<typeof validate>>, index: number) {
  const { store } = ctx;
  const { job, fields } = target;
  const { input } = draft;
  const row: Row = {
    index, id: job?.id ?? (op.action === "import" ? null : op.jobIds[index]!),
    name: job?.name ?? (typeof fields.name === "string" ? fields.name.trim() : ""), status: "skip", changes: {},
  };
  const warnings: string[] = [];
  const webhook = !!job?.webhookToken;
  const keepWebhook = (op.action === "import" && job !== null) || fields.webhookEnabled === undefined;
  const webhookEnabled = keepWebhook ? webhook : fields.webhookEnabled === true;
  const policy = job && workspacePolicy(store, job.id);
  const history = job && {
    runs: store.db.prepare("SELECT count(*) AS total, max(id) AS latest FROM runs WHERE job_id=?").get(job.id)!,
    waiting: store.countRuns(job.id, WAITING_STATUSES),
    active: store.countRuns(job.id, ACTIVE_STATUSES),
  };
  let workspaceRevision: string | undefined;
  try {
    if (draft.error) throw new HttpError(400, draft.error);
    if (op.action === "import" && job && !op.updateExisting) {
      warnings.push("Already exists; left unchanged.");
    } else if (op.action === "archive" && policy?.archived) {
      warnings.push("Already archived.");
    } else if (policy?.archived) {
      throw new HttpError(409, "Archived jobs are read-only; clone to resume work");
    } else if (job && (op.action === "archive" || op.action === "delete")) {
      if (op.action === "delete" && policy?.configured) throw new HttpError(409, "Delete jobs with private workspaces individually");
      checkIdle(ctx, job, op.action === "delete");
      row.status = op.action;
      if (op.action === "archive") {
        if (policy?.configured) workspaceRevision = workspaceView(store, ctx.config.stateDir, job).revision;
        diff(row, { archived: false, enabled: job.enabled, webhookEnabled: webhook }, { archived: true, enabled: false, webhookEnabled: false });
        warnings.push("Read-only after archiving. Clone to resume work.");
      } else {
        warnings.push(`Permanently deletes this job, ${history?.runs.total} runs, logs and kept worktrees.`);
      }
    } else if (input) {
      if (job && op.action === "run") {
        if (job.watchCommand || job.prompt.includes("{{payload}}") || job.id === store.feedbackJobId() ||
            /\bPI_JOBS_PAYLOAD(?:_FILE)?\b|\{\{payload\}\}/.test(job.command ?? "")) {
          throw new HttpError(409, "This job needs a payload; run it individually or check its watch");
        }
        if (history && history.waiting >= MAX_QUEUED_PER_JOB) throw new HttpError(409, "Job queue is full");
        if (policy?.enabled) workspaceRevision = workspaceView(store, ctx.config.stateDir, job).revision;
        if (job.approveRuns) warnings.push("Manual runs start without waiting for approval.");
        if (!job.enabled) warnings.push("Runs once even though the job is paused.");
        row.status = "run";
      } else {
        if (job && policy?.enabled && JSON.stringify(input.flow) !== JSON.stringify(job.flow)) {
          throw new HttpError(409, "Review the flow individually on the job before changing its private workspace.");
        }
        if (job) checkJobUpdate(store, job, input);
        diff(row, job ? definition(job, webhook) : {}, definition(input, webhookEnabled));
        if (Object.keys(row.changes).length) row.status = job ? "update" : "create";
        if (op.action === "import") {
          if (!job) warnings.push("New jobs start paused.");
          else if (fields.webhookEnabled !== undefined && fields.webhookEnabled !== webhook) warnings.push("Existing webhook setting retained.");
        }
        if (row.status === "update" && history?.waiting) warnings.push("Changes can affect runs already waiting to start.");
        if (webhook && !webhookEnabled) warnings.push("Disabling the webhook revokes its token.");
        if (job?.approveRuns && !input.approveRuns) warnings.push("Triggered runs will no longer wait for approval.");
      }
      if (row.status !== "skip") {
        if (input.autoRelease) warnings.push("Automatic release can merge, push or deploy without further approval.");
        if (input.pushBranch) warnings.push("Successful runs push branches.");
        if (input.kind === "command") warnings.push("Runs a shell command directly in the job directory.");
      }
    }
  } catch (error) {
    row.status = "error";
    row.error = errorText(error);
  }
  if (warnings.length) row.warning = warnings.join(" ");
  return { row, input, job, webhookEnabled, policy, history, workspaceRevision };
}

type Plan = ReturnType<typeof plan>;

export async function removeJobLogs(runner: Runner, id: number, runIds: number[]) {
  await Promise.all([
    rm(runner.watchLogPath(id), { force: true }),
    ...runIds.flatMap((runId) => [rm(runner.logPath(runId), { force: true }), rm(runner.logPath(runId).replace(/\.log$/, ".payload"), { force: true })]),
  ]);
}

/** SQLite changes, including queue insertion, commit together. Only then touch timers, start runs or remove files. */
function apply(ctx: AppContext, plans: Plan[], requestedBy: string) {
  const { store, runner, scheduler } = ctx;
  const after: (() => Promise<void>)[] = [];
  for (const { row, job, input, webhookEnabled, policy } of plans) {
    if (row.status === "skip") continue;
    if (row.status === "run" && job) {
      const result = runner.trigger(job, "manual", null, { pump: false });
      if ("skipped" in result) throw new HttpError(409, result.skipped);
      store.updateRun(result.run.id, { requestedBy });
      row.runId = result.run.id;
    } else if (row.status === "delete" && job) {
      const runIds = store.runIdsForJob(job.id);
      store.deleteJob(job.id);
      after.push(async () => {
        try {
          await runner.cleanupJobWorktrees(job);
          await removeJobLogs(runner, job.id, runIds);
        } catch {
          row.status = "error";
          row.error = "Deleted, but could not remove all worktrees or logs";
        }
      });
    } else if (row.status === "archive" && job && policy) {
      const { configured, archived, ...settings } = policy;
      store.updateJob(job.id, { ...job, enabled: false }, null);
      store.db.prepare("INSERT INTO workspaces(job_id,settings,archived) VALUES (?,?,1) ON CONFLICT(job_id) DO UPDATE SET archived=1")
        .run(job.id, JSON.stringify(settings));
    } else if (input) {
      const token = webhookEnabled ? job?.webhookToken ?? newToken() : null;
      const saved = job ? store.updateJob(job.id, input, token)! : store.createJob(input, token);
      row.id = saved.id;
      after.push(async () => {
        try { scheduler.sync(saved); }
        catch { row.status = "error"; row.error = "Saved, but could not apply the schedule"; }
      });
    }
  }
  return async () => {
    for (const { row } of plans) {
      if (row.status === "delete" || row.status === "archive") scheduler.remove(row.id!);
    }
    if (plans.some(({ row }) => row.runId)) {
      try { runner.pump(); }
      catch {
        for (const { row } of plans) if (row.runId) {
          row.status = "error";
          row.error = "Run created, but queue processing failed. Check its status before retrying.";
        }
      }
    }
    for (const task of after) await task();
  };
}

function authorize(ctx: AppContext, req: IncomingMessage) {
  const session = ctx.sessions.get(req);
  if (!session || ctx.chatSessions.has(req)) throw new HttpError(403, "Bulk operations require a personal API token");
  const secret = bearerToken(req);
  // A native Job Manager preview is bound to its initiating owner, not a shared pseudo-token.
  const owner = secret && !session.id ? ctx.manager?.authenticate(secret) : null;
  if (owner) return { ...owner, name: session.name };
  if (!session.id || !secret || ctx.store.authenticate(secret)?.id !== session.id) throw new HttpError(401, "Sign in again");
  return session;
}

export function bulkJobRoutes(ctx: AppContext): Route[] {
  const { store } = ctx;
  // A revision is a receipt for this server's preview, not merely a client-computable hash of the request.
  const key = randomBytes(32);
  return [
    ["POST", /^\/api\/jobs\/export$/, async (req) => {
      const body = await readJson(req);
      authorize(ctx, req);
      only(body, ["jobIds"]);
      const jobs = body.jobIds === undefined ? store.listJobs() : ids(body.jobIds).map((id) => ctx.findJob(String(id)));
      const result = { schemaVersion: 1, jobs: jobs.map((job) => definition(job, !!job.webhookToken)) };
      if (jobs.length > LIMIT || Buffer.byteLength(JSON.stringify(result, null, 2)) >= MAX_JOB_FILE) {
        throw new HttpError(413, `Export fewer jobs at once (up to ${LIMIT} jobs and 8 MiB)`);
      }
      return result;
    }],
    ["POST", /^\/api\/jobs\/bulk$/, async (req) => {
      const { revision: supplied, ...body } = await readJson(req, MAX_JOB_FILE);
      authorize(ctx, req);
      if (supplied !== undefined && typeof supplied !== "string") throw new HttpError(400, "Expected a preview revision");
      const op = operation(body);
      if (ctx.sessions.get(req)?.id === 0 && op.action === "import" && op.jobs.some((job) => Object.hasOwn(job, "flow"))) {
        throw new HttpError(403, "Review imports that include job flows in Jobs.");
      }
      const snapshot = () => ({ settings: store.getSettings(), targets: targets(store, op) });
      const before = snapshot();
      const drafts: Awaited<ReturnType<typeof validate>>[] = [];
      for (const target of before.targets) drafts.push(await validate(ctx, op, target, before.settings));
      const stale = new HttpError(409, "Jobs or request changed. Preview again before applying.");
      const result = store.transaction(() => {
        const session = authorize(ctx, req);
        if (JSON.stringify(snapshot()) !== JSON.stringify(before)) throw stale;
        const plans = before.targets.map((target, i) => plan(ctx, op, target, drafts[i]!, i));
        const rows = plans.map(({ row }) => row);
        const revision = createHmac("sha256", key).update(JSON.stringify([session.id, op, before.settings, plans])).digest("hex");
        if (supplied === undefined) return { revision, rows };
        if (!safeEqual(supplied, revision)) throw stale;
        if (rows.some((row) => row.status === "error")) return { revision, rows, applied: false };
        return { revision, rows, applied: true, finish: apply(ctx, plans, session.name) };
      });
      const { finish, ...response } = result;
      await finish?.();
      return response;
    }],
  ];
}
