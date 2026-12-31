import type { ServerResponse } from "node:http";
import type { Channel } from "../channels.ts";
import { HttpError, intParam, readJson } from "../http.ts";
import { MANAGER_PAGE, type JobManager } from "../manager.ts";
import { resolveWork } from "../work-decisions.ts";
import { dismissQuestion, questionThread } from "../manager-questions.ts";
import type { ManagerAnswer } from "../manager-types.ts";
import { agentError, MAX_INSTRUCTIONS } from "../validate.ts";
import type { AppContext, Route } from "./context.ts";

/** Authenticated fetch stream, not an EventSource with a token in the URL. Reconnects start with
 * the current question, partial text and recent history. No browser owns the underlying turn. */
export class ManagerStream {
  readonly #manager: JobManager | Channel;
  readonly #authorized: () => boolean;

  constructor(manager: JobManager | Channel, authorized: () => boolean) {
    this.#manager = manager;
    this.#authorized = authorized;
  }

  open(res: ServerResponse) {
    const manager = this.#manager;
    let pending: NodeJS.Timeout | undefined;
    let cursor: number | null = null;
    let blocked = false;
    let dirty = false;
    const close = () => {
      clearInterval(ping);
      clearTimeout(pending);
      manager.off("change", schedule);
      manager.off("close", close);
      res.off("drain", drain);
      if (!res.writableEnded) res.end();
    };
    const flush = () => {
      pending = undefined;
      if (blocked) return;
      dirty = false;
      if (!this.#authorized()) return close();
      const initial = cursor === null;
      const history = cursor === null ? manager.history() : { messages: manager.since(cursor) };
      cursor = history.messages.at(-1)?.id ?? cursor ?? 0;
      blocked = !res.write(`data: ${JSON.stringify({ ...manager.state(), ...history })}\n\n`);
      if (!initial && history.messages.length === MANAGER_PAGE) schedule();
    };
    // Coalesce fast token bursts; a slow browser can't block Pi or queue unbounded snapshots.
    const schedule = () => {
      dirty = true;
      if (!blocked && !pending) pending = setTimeout(flush, 70);
    };
    const drain = () => { blocked = false; if (dirty) schedule(); };
    const ping = setInterval(() => {
      if (!this.#authorized()) return close();
      if (!blocked) blocked = !res.write(": keepalive\n\n");
    }, 15_000);
    ping.unref();
    res.once("close", close);
    res.on("drain", drain);
    manager.on("change", schedule);
    manager.once("close", close);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "private, no-store, no-transform",
      "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff",
    });
    flush();
  }
}

function answer(body: Record<string, unknown>): ManagerAnswer {
  const { value, confirmed, cancelled } = body;
  if ([value, confirmed, cancelled].filter(v => v !== undefined).length !== 1) throw new HttpError(400, "Send one answer.");
  if (cancelled === true) return { cancelled };
  if (typeof confirmed === "boolean") return { confirmed };
  if (typeof value === "string" && value.trim() && value.length <= MAX_INSTRUCTIONS) return { value };
  throw new HttpError(400, "Send a choice, a confirmation or text.");
}

const discussionPath = /^\/api\/manager\/discussions\/((?:(?:question|assignment|plan|run):[1-9]\d{0,14}|live:manager|channel:[a-z][a-z0-9_-]{0,47})(?::(?:[a-f0-9-]{36}|[a-f0-9]{64}))?)$/;

export function managerRoutes(ctx: AppContext, manager: JobManager): Route[] {
  const conversation = (key?: string) => key === undefined ? manager : manager.channels.get(key);
  const routes: Route[] = [
    ["GET", /^\/api\/channels$/, async () => manager.channels.list()],
    ["GET", /^\/api\/manager\/mail$/, async (_req, _, url) => {
      const limit = intParam(url, "limit");
      const before = intParam(url, "before");
      if (limit !== undefined && (limit < 1 || limit > 300)) throw new HttpError(400, "Choose a limit from 1 to 300.");
      if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) throw new HttpError(400, "Invalid mail cursor.");
      return manager.channels.mail(limit, before);
    }],
    ["POST", /^\/api\/manager\/mail\/read$/, async req => {
      const body = await readJson(req);
      if (!ctx.store.listTokens().some(t => t.id === ctx.sessions.get(req)!.id)) throw new HttpError(403, "Sign in with a personal token.");
      const { messages } = body;
      if (Object.keys(body).length !== 1 || !Array.isArray(messages) || !messages.length || messages.length > 300) {
        throw new HttpError(400, "Send 1 to 300 messages to mark as read.");
      }
      manager.channels.readMail(messages.map(m => {
        if (!m || typeof m !== "object" || Object.keys(m).length !== 2 || typeof m.key !== "string" ||
            !/^[a-z][a-z0-9_-]{0,47}$/.test(m.key) || !Number.isSafeInteger(m.id) || m.id < 1) {
          throw new HttpError(400, "Send an agent key and positive message ID for each message.");
        }
        return { key: m.key, id: m.id };
      }));
      return { ok: true };
    }],
    ["GET", /^\/api\/(?:manager|channels\/([a-z][a-z0-9_-]{0,47}))$/, async (_req, [key], url) => {
      const session = conversation(key);
      const before = intParam(url, "before");
      if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) throw new HttpError(400, "Invalid message ID.");
      return { ...session.state(), ...session.history(before) };
    }],
    ["POST", /^\/api\/manager\/assignments\/(\d+)\/decision$/, async (req, [id]) => {
      const body = await readJson(req);
      if (Object.keys(body).some(k => !["accept", "revision"].includes(k))) throw new HttpError(400, "Answer one decision.");
      const owner = ctx.sessions.get(req)!;
      if (!ctx.store.listTokens().some(t => t.id === owner.id)) throw new HttpError(403, "Sign in again.");
      try { return resolveWork(ctx.store, ctx.runner, Number(id), body.revision, body.accept, owner.name); }
      finally { manager.emit("change"); }
    }],
    ["GET", /^\/api\/manager\/assignments\/(\d+)$/, async (_req, [id]) => manager.assignment(Number(id))],
    ["GET", /^\/api\/manager\/assignments$/, async () => manager.assignments.list(200)],
    ["POST", /^\/api\/manager\/assignments$/, async req => {
      const body = await readJson(req);
      const { message, requestId, from, followUpOf, replyTo } = body;
      if (Object.keys(body).some(k => !["message", "requestId", "from", "followUpOf", "replyTo"].includes(k)) ||
          (replyTo !== undefined && (typeof replyTo !== "number" || !Number.isSafeInteger(replyTo) || replyTo <= 0 ||
            from !== undefined || followUpOf !== undefined)) ||
          typeof message !== "string" || !message.trim() || message.length > MAX_INSTRUCTIONS ||
          typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId) ||
          (followUpOf !== undefined && (typeof followUpOf !== "number" || !Number.isSafeInteger(followUpOf) || followUpOf <= 0))) {
        throw new HttpError(400, "Send a message of 1 to 20,000 characters with a unique request ID.");
      }
      if (from !== undefined && (!from || typeof from !== "object" || !("key" in from) || typeof from.key !== "string" ||
          !("id" in from) || typeof from.id !== "number" || !Number.isSafeInteger(from.id) || from.id < 1 ||
          Object.keys(from).some(k => k !== "key" && k !== "id"))) throw new HttpError(400, "Select one agent message.");
      return manager.assignments.submit({ message: message.trim(), requestId, followUpOf, replyTo,
        from: from as { key: string; id: number } | undefined }, ctx.sessions.get(req)!.id);
    }],
    ["GET", /^\/api\/manager\/questions\/(\d+)$/, async (_, [id]) => questionThread(ctx.store, Number(id))],
    ["POST", /^\/api\/manager\/questions\/(\d+)\/dismissed$/, async (req, [id]) => {
      const body = await readJson(req);
      if (typeof body.dismissed !== "boolean" || Object.keys(body).length !== 1 || !Number.isSafeInteger(Number(id))) {
        throw new HttpError(400, "Dismiss or restore one question.");
      }
      if (!ctx.store.listTokens().some(t => t.id === ctx.sessions.get(req)!.id)) throw new HttpError(403, "Sign in again.");
      return dismissQuestion(ctx.store, Number(id), body.dismissed);
    }],
    ["GET", discussionPath, async (req, [target]) => manager.discussions.get(target!, ctx.sessions.get(req)!.id)],
    ["POST", discussionPath, async (req, [target]) => {
      const body = await readJson(req);
      const { revision, question, requestId, stop } = body;
      const owner = ctx.sessions.get(req)!.id;
      if (Object.keys(body).length === 1 && typeof stop === "number" && Number.isSafeInteger(stop) && stop > 0) {
        return manager.discussions.stop(target!, owner, stop);
      }
      if (Object.keys(body).length !== 3 || typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) ||
          typeof question !== "string" || !question.trim() || question.length > MAX_INSTRUCTIONS ||
          typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(requestId)) {
        throw new HttpError(400, "Send only a question, its decision revision and a unique request ID.");
      }
      return manager.discussions.ask(target!, owner, revision, question.trim(), requestId);
    }],
    ["GET", /^\/api\/manager\/attention$/, async () => manager.attention()],
    ["GET", /^\/api\/(?:manager|channels\/([a-z][a-z0-9_-]{0,47}))\/stream$/, async (req, [key]) => {
      const id = ctx.sessions.get(req)!.id;
      return new ManagerStream(conversation(key), () => ctx.store.listTokens().some(t => t.id === id) && (!key || manager.channels.enabled(key)));
    }],
    ["PATCH", /^\/api\/manager$/, async req => {
      const body = await readJson(req);
      if (Object.keys(body).length !== 1) throw new HttpError(400, "Change one Job Manager setting at a time.");
      if ("followUp" in body) {
        if (!ctx.store.listTokens().some(t => t.id === ctx.sessions.get(req)!.id)) throw new HttpError(403, "Sign in with a personal token.");
        const f = body.followUp;
        if (!f || typeof f !== "object" || Object.keys(f).some(k => !["key", "enabled", "track"].includes(k)) ||
            !("key" in f) || typeof f.key !== "string" || !("enabled" in f) || typeof f.enabled !== "boolean" ||
            ("track" in f && (!f.enabled || typeof f.track !== "number" || !Number.isSafeInteger(f.track) || f.track < 1))) {
          throw new HttpError(400, "Select an agent and whether to follow up.");
        }
        manager.setFollowUp(f.key, f.enabled, "track" in f ? f.track as number : undefined);
      } else if (typeof body.heartbeat === "boolean") manager.setHeartbeat(body.heartbeat);
      else if (typeof body.autonomous === "boolean") manager.setAutonomous(body.autonomous);
      else if (typeof body.fullAuto === "boolean") manager.setFullAuto(body.fullAuto);
      else if (body.agent === null || typeof body.agent === "string") {
        const error = body.agent === null ? null : await agentError(body.agent, ctx.store.getSettings(), ctx.runner.piModels);
        if (error) throw new HttpError(400, error);
        manager.setAgent(body.agent);
      } else throw new HttpError(400, "Choose a Pi agent or change the heartbeat.");
      return { ok: true };
    }],
    ["POST", /^\/api\/(?:manager|channels\/([a-z][a-z0-9_-]{0,47}))\/(messages|steer)$/, async (req, [key, action]) => {
      const body = await readJson(req);
      const { message, turn, id, from } = body;
      const owner = ctx.sessions.get(req)!.id;
      const steering = action === "steer";
      if (typeof message !== "string" || !message.trim() || message.length > MAX_INSTRUCTIONS) throw new HttpError(400, "Send a message of 1 to 20,000 characters.");
      if (steering && (typeof turn !== "string" || !turn || Object.keys(body).some(k => !["message", "turn", "from"].includes(k)))) {
        throw new HttpError(400, "Send a message for the current turn.");
      }
      if (from !== undefined) {
        if (key || (!steering && turn !== undefined) || id !== undefined || !from || typeof from !== "object" || !("key" in from) || typeof from.key !== "string" ||
            !("id" in from) || typeof from.id !== "number" ||
            !Number.isSafeInteger(from.id) || from.id < 1) throw new HttpError(400, "Select one agent message to discuss.");
        const quote = { key: from.key, id: from.id };
        if (steering) manager.steer(turn as string, message.trim(), owner, quote);
        else await manager.send(message.trim(), undefined, owner, quote);
      } else if (steering) conversation(key).steer(turn as string, message.trim(), owner);
      else await conversation(key).send(message.trim(), turn !== undefined || id !== undefined ? { turn, id } : undefined, owner);
      return { ok: true };
    }],
    ["POST", /^\/api\/(?:manager|channels\/([a-z][a-z0-9_-]{0,47}))\/answer$/, async (req, [key]) => {
      const body = await readJson(req);
      conversation(key).answer(body.turn, body.id, answer(body));
      return { ok: true };
    }],
    ["POST", /^\/api\/(?:manager|channels\/([a-z][a-z0-9_-]{0,47}))\/cancel$/, async (req, [key]) => {
      conversation(key).cancel((await readJson(req)).turn);
      return { ok: true };
    }],
  ];
  return routes.map(([method, pattern, handle]) => [method, pattern, async (req, params, url) => {
    if ((ctx.sessions.get(req)?.id ?? 0) <= 0) throw new HttpError(403, "Open Job Manager directly with a personal API token.");
    return handle(req, params, url);
  }]);
}
