import { HttpError, intParam, readJson } from "../http.ts";
import { HandoffError, MANAGE_PAGES, StalePreview } from "../handoff.ts";
import type { AppContext, Route } from "./context.ts";

function parseHandoffBody(body: Record<string, unknown>) {
  const fields: Record<string, string> = {};
  const optionalString = (key: "prompt" | "note" | "agent" | "tmuxSession"): string | undefined => {
    const value = body[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") {
      fields[key] = "Expected text";
      return undefined;
    }
    return value;
  };
  const prompt = optionalString("prompt");
  const note = optionalString("note");
  const agent = optionalString("agent");
  const tmuxSession = optionalString("tmuxSession");
  const { expectedRevision } = body;
  if (expectedRevision !== undefined && typeof expectedRevision !== "string") {
    throw new HttpError(400, "Expected a preview revision");
  }
  if (note && note.length > 4_000) fields.note = "Keep the note under 4,000 characters";
  if (Object.keys(fields).length > 0) throw new HttpError(400, "Fix the highlighted fields", fields);
  return { prompt, note, agent, tmuxSession, expectedRevision };
}

function selectionIds(value: unknown, optional = false): number[] {
  if (optional && value === undefined) return [];
  if (!Array.isArray(value) || !value.length || value.length > 500 ||
      !value.every((id) => Number.isSafeInteger(id) && id > 0) || new Set(value).size !== value.length) {
    throw new HttpError(400, "Select 1 to 500 distinct items");
  }
  return value;
}

function mapHandoffError(error: unknown): never {
  if (error instanceof HandoffError) throw new HttpError(error.status, error.message, error.fields);
  throw error;
}

export function handoffRoutes(ctx: AppContext): Route[] {
  const { store, handoffs, findJob, findRun } = ctx;
  return [
    [
      "POST",
      /^\/api\/items\/(\d+)\/(report|resolve)$/,
      async (req, [id, action]) => {
        if (!ctx.sessions.get(req)?.id) throw new HttpError(403, "Report from the interactive session");
        const { sessionId, message } = await readJson(req);
        if (typeof sessionId !== "string" || !sessionId || typeof message !== "string" || !message.trim() || message.length > 8000) {
          throw new HttpError(400, "Provide the session ID and a report of 1 to 8,000 characters");
        }
        if (action === "resolve") {
          store.resolveHandoff(Number(id), sessionId, message.trim());
          return { reported: true, closed: true };
        }
        store.reportHandoff(Number(id), sessionId, message.trim());
        return { reported: true };
      },
    ],
    [
      "POST",
      /^\/api\/items\/handoff(-prompt)?$/,
      async (req, [preview]) => {
        const body = await readJson(req);
        const ids = selectionIds(body.runIds);
        const options = parseHandoffBody(body);
        if (preview) return handoffs.previewTriage(ids, options).catch(mapHandoffError);
        return handoffs.handoffTriage(ids, { ...options, requestedBy: ctx.sessions.get(req)?.name ?? null }).catch(mapHandoffError);
      },
    ],
    [
      "POST",
      /^\/api\/handoffs\/manage(-prompt)?$/,
      async (req, [preview]) => {
        if (ctx.chatSessions.has(req) || !ctx.sessions.has(req)) throw new HttpError(403, "Open Pi directly outside Chat");
        const body = await readJson(req);
        if (typeof body.scope !== "string" || !Object.hasOwn(MANAGE_PAGES, body.scope)) {
          throw new HttpError(400, "Choose Inbox, Jobs, Activity, Settings or Pi sessions");
        }
        const options = {
          ...parseHandoffBody(body), scope: body.scope as keyof typeof MANAGE_PAGES,
          jobIds: selectionIds(body.jobIds, true), runIds: selectionIds(body.runIds, true),
          requestedBy: ctx.sessions.get(req)!.name,
        };
        return (preview ? handoffs.previewManage(options) : handoffs.handoffManage(options)).catch(mapHandoffError);
      },
    ],
    [
      "POST",
      /^\/api\/handoffs\/return$/,
      async (req) => {
        const ids = selectionIds((await readJson(req)).handoffIds);
        store.returnHandoffs(ids);
        return { returned: ids.length };
      },
    ],
    [
      "GET",
      /^\/api\/runs\/(\d+)\/handoff-prompt$/,
      async (_req, [id]) => {
        const run = findRun(id);
        const job = findJob(String(run.jobId));
        return handoffs.previewItem(run, job).catch(mapHandoffError);
      },
    ],
    [
      "POST",
      /^\/api\/runs\/(\d+)\/handoff$/,
      async (req, [id]) => {
        const body = parseHandoffBody(await readJson(req));
        const run = body.expectedRevision === undefined ? findRun(id) : store.getRun(Number(id));
        if (!run) mapHandoffError(new StalePreview());
        const job = findJob(String(run.jobId));
        return handoffs
          .handoffItem(run, job, { ...body, requestedBy: ctx.sessions.get(req)?.name ?? null })
          .catch(mapHandoffError);
      },
    ],
    [
      "GET",
      /^\/api\/jobs\/(\d+)\/handoff-prompt$/,
      async (_req, [id]) => {
        const job = findJob(id);
        return handoffs.previewJob(job).catch(mapHandoffError);
      },
    ],
    [
      "POST",
      /^\/api\/jobs\/(\d+)\/handoff$/,
      async (req, [id]) => {
        const job = findJob(id);
        const body = parseHandoffBody(await readJson(req));
        return handoffs
          .handoffJob(job, { ...body, requestedBy: ctx.sessions.get(req)?.name ?? null })
          .catch(mapHandoffError);
      },
    ],
    [
      "GET",
      /^\/api\/handoffs$/,
      async (_req, _params, url) => {
        const limit = Math.min(Math.max(intParam(url, "limit") ?? 50, 1), 200);
        const records = store.listHandoffs({ jobId: intParam(url, "jobId"), itemId: intParam(url, "itemId"), limit });
        const views = await handoffs.enrich(records);
        // A session title must not expose an arbitrary payload or private report body.
        const lookup = store.db.prepare(`SELECT j.name,
          CASE WHEN json_valid(r.payload) THEN substr(coalesce(json_extract(r.payload,'$.title'),
            json_extract(r.payload,'$.subject'),json_extract(r.payload,'$.summary')),1,120) END AS title,
          CASE WHEN r.flow_snapshot IS NOT NULL THEN 'run' WHEN j.flow IS NOT NULL THEN 'job' END AS target
          FROM jobs j LEFT JOIN runs r ON r.id = ? AND r.job_id = j.id WHERE j.id = ?`);
        return views.map((view) => {
          const row = view.jobId && lookup.get(view.runId, view.jobId);
          if (!row) return view;
          const title = typeof row.title === "string" && row.title.trim() ? row.title.trim().split("\n")[0] : row.name;
          return { ...view, title, ...(row.target ? { flow: row.target } : {}) };
        });
      },
    ],
    [
      "POST",
      /^\/api\/handoffs\/(\d+)\/(focus|resume)$/,
      async (req, [id, action]) => {
        if (action === "resume" && (ctx.chatSessions.has(req) || !ctx.sessions.has(req))) throw new HttpError(403, "Resume Pi directly outside Chat");
        const handoff = store.getHandoff(Number(id));
        if (!handoff) throw new HttpError(404, "Handoff not found");
        if (handoff.profile?.topic && !ctx.sessions.get(req)?.id) throw new HttpError(403, "Open this topic with a personal API token");
        return (action === "resume" ? handoffs.resume(handoff, ctx.sessions.get(req)?.name) : handoffs.focus(handoff)).catch(mapHandoffError);
      },
    ],
  ];
}
