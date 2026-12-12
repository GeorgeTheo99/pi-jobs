import { HttpError, intParam, readJson } from "../http.ts";
import { HandoffError } from "../handoff.ts";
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
  if (note && note.length > 4_000) fields.note = "Keep the note under 4,000 characters";
  if (Object.keys(fields).length > 0) throw new HttpError(400, "Fix the highlighted fields", fields);
  return { prompt, note, agent, tmuxSession };
}

function mapHandoffError(error: unknown): never {
  if (error instanceof HandoffError) throw new HttpError(error.status, error.message, error.fields);
  throw error;
}

export function handoffRoutes(ctx: AppContext): Route[] {
  const { store, handoffs, findJob, findRun } = ctx;
  return [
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
        const run = findRun(id);
        const job = findJob(String(run.jobId));
        const body = parseHandoffBody(await readJson(req));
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
        return handoffs.enrich(records);
      },
    ],
    [
      "POST",
      /^\/api\/handoffs\/(\d+)\/focus$/,
      async (_req, [id]) => {
        const handoff = store.getHandoff(Number(id));
        if (!handoff) throw new HttpError(404, "Handoff not found");
        return handoffs.focus(handoff).catch(mapHandoffError);
      },
    ],
  ];
}
