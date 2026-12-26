import { HttpError, readJson } from "../http.ts";
import { ACTIVE_STATUSES, WAITING_STATUSES } from "../store.ts";
import { MAX_QUEUED_PER_JOB } from "../runner.ts";
import { checkRevision, saveWorkspace, workspacePolicy, workspaceView } from "../workspace.ts";
import { getReport, listFindings, readArtifact, setDisposition } from "../workspace-reports.ts";
import type { AppContext, Route } from "./context.ts";

export class ArtifactResponse {
  data: Buffer;
  type: string;
  constructor(artifact: {data: Buffer; type: string}) {
    this.data = artifact.data;
    this.type = artifact.type;
  }
}

export function workspaceRoutes(ctx: AppContext): Route[] {
  const { store, config: { stateDir }, findJob, runner, scheduler } = ctx;
  return [
    ["GET", /^\/api\/workspace\/findings$/, async () => listFindings(store)],
    ["GET", /^\/api\/jobs\/(\d+)\/workspace$/, async (req, [id]) => {
      const view = workspaceView(store, stateDir, findJob(id));
      if (ctx.sessions.get(req)?.id) return view;
      const { notepad: _private, memoryText: _memory, ...visible } = view;
      return visible;
    }],
    ["GET", /^\/api\/jobs\/(\d+)\/workspace\/export$/, async (_req, [id]) => {
      const job = findJob(id);
      return {
        schemaVersion: 1, jobId: job.id, name: job.name,
        ...workspaceView(store, stateDir, job),
        revisions: store.db.prepare("SELECT id,specification,created_at AS createdAt FROM workspace_briefs WHERE job_id=? ORDER BY id").all(job.id),
      };
    }],
    ["POST", /^\/api\/jobs\/(\d+)\/workspace\/requirement$/, async (req, [id]) => {
      const { brief, text } = await readJson(req);
      const job = findJob(id);
      const current = workspaceView(store, stateDir, job);
      if (!current.enabled || current.specification !== brief || typeof text !== "string" || !text.trim()) {
        throw new HttpError(409, "Standing requirements changed; review a fresh proposal");
      }
      saveWorkspace(store, stateDir, job, { revision: current.revision, specification: [brief, text.trim()].filter(Boolean).join("\n\n") });
      return { ok: true };
    }],
    ["PATCH", /^\/api\/jobs\/(\d+)\/workspace$/, async (req, [id]) => {
      const patch = await readJson(req);
      return saveWorkspace(store, stateDir, findJob(id), patch);
    }],
    ["POST", /^\/api\/jobs\/(\d+)\/workspace\/archive$/, async (req, [id]) => {
      const { revision } = await readJson(req);
      const job = findJob(id);
      const view = checkRevision(store, stateDir, job, revision);
      if (!view.configured || view.archived) throw new HttpError(409, "No active workspace to archive");
      if (runner.jobBusy(job.id) || store.countRuns(job.id, ACTIVE_STATUSES)) throw new HttpError(409, "Finish or dismiss active runs and checks before archiving");
      store.transaction(() => {
        store.updateJob(job.id, { ...job, enabled: false }, null);
        store.db.prepare("UPDATE workspaces SET archived=1 WHERE job_id=?").run(job.id);
      });
      scheduler.remove(job.id);
      return workspaceView(store, stateDir, findJob(id));
    }],
    ["POST", /^\/api\/jobs\/(\d+)\/workspace\/clone$/, async (req, [id]) => {
      const { revision, name } = await readJson(req);
      const job = findJob(id);
      const view = checkRevision(store, stateDir, job, revision);
      if (typeof name !== "string" || !name.trim() || name.length > 80) throw new HttpError(400, "Choose a name of 1–80 characters");
      // No webhook, automatic release, branch push, project grants, observations or evidence carry over.
      const clone = store.createJob({
        ...job, name: name.trim(), enabled: false, pushBranch: false, autoRelease: false, autoReverify: false,
      }, null);
      try {
        saveWorkspace(store, stateDir, clone, {
          revision: workspaceView(store, stateDir, clone).revision,
          enabled: view.enabled, memory: view.memory, specification: view.specification,
        });
      } catch (e) {
        store.deleteJob(clone.id);
        throw e;
      }
      return { id: clone.id };
    }],
    ["POST", /^\/api\/jobs\/(\d+)\/workspace\/run$/, async (req, [id]) => {
      const { withoutMemory } = await readJson(req);
      const job = findJob(id);
      if (withoutMemory !== true || !workspacePolicy(store, job.id).enabled) throw new HttpError(400, "Enable the workspace before running without memory");
      if (job.kind === "agent" && (job.watchCommand || job.prompt.includes("{{payload}}"))) {
        throw new HttpError(409, "This job requires an item payload");
      }
      const result = runner.trigger(job, "manual", null, { pump: false });
      if ("skipped" in result) throw new HttpError(409, result.skipped);
      store.db.prepare("INSERT INTO workspace_blind_runs(item_id) VALUES (?)").run(result.run.itemId);
      store.updateRun(result.run.id, { requestedBy: ctx.sessions.get(req)?.name ?? null });
      runner.pump();
      return { id: result.run.id };
    }],
    ["POST", /^\/api\/jobs\/(\d+)\/workspace\/reports\/(\d+)\/pin$/, async (req, [id, runId]) => {
      const { pinned } = await readJson(req);
      const job = findJob(id);
      if (typeof pinned !== "boolean") throw new HttpError(400, "Specify whether to pin this report");
      const changed = store.db.prepare("UPDATE workspace_reports SET pinned=? WHERE job_id=? AND run_id=?")
        .run(pinned ? 1 : 0, job.id, Number(runId));
      if (!changed.changes) throw new HttpError(404, "Report not found");
      return { pinned };
    }],
    ["GET", /^\/api\/jobs\/(\d+)\/workspace\/reports\/(\d+)$/, async (_req, [id, runId]) =>
      getReport(store, stateDir, findJob(id).id, Number(runId))],
    ["GET", /^\/api\/jobs\/(\d+)\/workspace\/reports\/(\d+)\/artifact$/, async (_req, [id, runId], url) =>
      new ArtifactResponse(readArtifact(store, stateDir, findJob(id).id, Number(runId), url.searchParams.get("name") ?? ""))],
    ["POST", /^\/api\/jobs\/(\d+)\/workspace\/findings\/(\d+)$/, async (req, [id, findingId]) => {
      const { action, reason = "", targetId, lastRunId, targetRevision } = await readJson(req);
      const job = findJob(id);
      if (workspacePolicy(store, job.id).archived) throw new HttpError(409, "Archived workspaces are read-only");
      if (typeof action !== "string" || typeof reason !== "string" || (targetId !== undefined &&
        (typeof targetId !== "number" || !Number.isSafeInteger(targetId) || targetId <= 0))) throw new HttpError(400, "Invalid decision");
      const finding = store.db.prepare("SELECT last_run_id, status, item_id FROM workspace_findings WHERE id=? AND job_id=?")
        .get(Number(findingId), job.id);
      if (!finding) throw new HttpError(404, "Finding not found");
      if (lastRunId !== undefined && finding.last_run_id !== lastRunId) throw new HttpError(409, "Review the latest occurrence first");
      if (action === "prepare") {
        const target = targetId && store.getJob(targetId);
        if (!target || target.kind !== "agent" || !target.enabled || target.autoRelease || target.pushBranch ||
            target.updatedAt !== targetRevision || target.id === job.id || !target.approveRuns) {
          throw new HttpError(409, "Review a separate enabled agent job with approval, no branch push and manual release");
        }
        if (!reason.trim() || reason.length > 2000 || reason.includes("\0") || !lastRunId ||
            finding.item_id || finding.status !== "open" || store.countRuns(target.id, WAITING_STATUSES) >= MAX_QUEUED_PER_JOB) {
          throw new HttpError(409, "Choose an unlinked open finding, a task description and a job with room in its queue");
        }
        // Explicit, minimal referral. No report, private memory, raw evidence or session is copied.
        return store.transaction(() => {
          const item = store.createRun(target.id, "manual", target.agent ?? store.getSettings().defaultAgent,
            // Lists name an item by its payload's title.
            JSON.stringify({ title: reason.trim().split("\n")[0]!.slice(0, 160), finding: Number(findingId), ownerRequest: reason.trim() }), "awaiting_approval");
          store.db.prepare("UPDATE workspace_findings SET item_id=? WHERE job_id=? AND id=?")
            .run(item.id, job.id, Number(findingId));
          store.db.prepare("INSERT INTO workspace_finding_actions(finding_id,action,reason,target_id,through_run_id,created_at) VALUES (?,?,?,?,?,?)")
            .run(Number(findingId), action, reason.trim(), item.id, Number(lastRunId), new Date().toISOString());
          return { ok: true, itemId: item.id };
        });
      }
      setDisposition(store, job.id, Number(findingId), action, reason, targetId);
      return { ok: true };
    }],
  ];
}
