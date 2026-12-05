import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { applyAction } from "../actions.ts";
import type { Chat } from "../store.ts";
import { HttpError, readChunk, readJson } from "../http.ts";
import { MAX_INSTRUCTIONS, agentError } from "../validate.ts";
import type { AppContext, Route } from "./context.ts";

export function chatRoutes(ctx: AppContext): Route[] {
  const { store, chats, runner, findJob } = ctx;
  return [
    ["GET", /^\/api\/chats$/, async () => store.listChats().map((chat) => ({ ...chat, busy: chats.isBusy(chat.id), lastTurn: store.chatTurns(chat.id).at(-1) ?? null }))],
    [
      "POST",
      /^\/api\/chats$/,
      async (req) => {
        const body = await readJson(req);
        const message = chatMessage(body);
        const jobId = body.jobId == null ? null : findJob(String(body.jobId)).id;
        const runId = body.runId == null ? null : (store.getRun(Number(body.runId))?.id ?? null);
        if (body.runId != null && runId === null) throw new HttpError(404, "Run not found");
        if (body.inbox !== undefined && typeof body.inbox !== "boolean") throw new HttpError(400, "inbox must be true or false");
        if (body.inbox === true && (jobId !== null || runId !== null)) throw new HttpError(400, "A chat is about the Inbox, a job or an item: send one of them");
        let cwd: string | null = null;
        if (body.cwd !== undefined && body.cwd !== null) {
          if (typeof body.cwd !== "string") throw new HttpError(400, "Fix the highlighted fields", { cwd: "Use an absolute path to an existing directory" });
          const trimmed = body.cwd.trim();
          if (trimmed) {
            const expanded = trimmed.replace(/^~(?=$|\/)/, os.homedir());
            const normalized = expanded.length > 1 ? expanded.replace(/\/+$/, "") : expanded;
            if (!path.isAbsolute(normalized)) {
              throw new HttpError(400, "Fix the highlighted fields", { cwd: "Use an absolute path to an existing directory" });
            }
            if (!(await stat(normalized).then((s) => s.isDirectory(), () => false))) {
              throw new HttpError(400, "Fix the highlighted fields", { cwd: "Not a directory" });
            }
            cwd = normalized;
          }
        }
        if (cwd !== null && (body.inbox === true || jobId !== null || runId !== null)) {
          throw new HttpError(400, "A directory session can't also be scoped to the Inbox, a job or an item");
        }
        const settings = store.getSettings();
        const agent = body.agent == null ? settings.defaultAgent : body.agent;
        const agentProblem = await agentError(agent, settings, runner.piModels);
        if (agentProblem) throw new HttpError(400, "Fix the highlighted fields", { agent: agentProblem });
        const line = message.split("\n")[0]!.trim();
        const title = line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
        const chat = store.createChat({ title, jobId, runId, inbox: body.inbox === true, cwd, agent: agent as string, sessionId: randomUUID() });
        return sendMessage(chat, message);
      },
    ],
    ["GET", /^\/api\/chats\/(\d+)$/, async (_req, [id]) => chatView(findChat(id))],
    [
      "DELETE",
      /^\/api\/chats\/(\d+)$/,
      async (_req, [id]) => {
        const chat = findChat(id);
        if (chats.isBusy(chat.id)) throw new HttpError(409, "Stop the reply before deleting the chat");
        const turnIds = store.chatTurns(chat.id).map((turn) => turn.id);
        store.deleteChat(chat.id);
        await chats.deleteFiles(chat.id, turnIds);
        return { ok: true };
      },
    ],
    ["POST", /^\/api\/chats\/(\d+)\/messages$/, async (req, [id]) => sendMessage(findChat(id), chatMessage(await readJson(req)))],
    [
      "POST",
      /^\/api\/chats\/(\d+)\/cancel$/,
      async (_req, [id]) => {
        const chat = findChat(id);
        if (!chats.cancel(chat.id)) throw new HttpError(409, "No reply is being written");
        return chatView(chat);
      },
    ],
    [
      "GET",
      /^\/api\/chats\/(\d+)\/turns\/(\d+)\/log$/,
      async (_req, [id, turnId], url) => {
        const turn = store.getTurn(Number(turnId));
        if (!turn || turn.chatId !== findChat(id).id) throw new HttpError(404, "Turn not found");
        const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
        const { text, next, size } = await readChunk(chats.logPath(turn.id), offset);
        return { text, offset: next, size, done: turn.status !== "running" && next >= size };
      },
    ],
    [
      "POST",
      /^\/api\/chats\/(\d+)\/turns\/(\d+)\/actions\/(\d+)$/,
      async (req, [id, turnId, index]) => {
        const chat = findChat(id);
        const turn = store.getTurn(Number(turnId));
        if (!turn || turn.chatId !== chat.id) throw new HttpError(404, "Turn not found");
        const action = turn.actions[Number(index)];
        if (!action) throw new HttpError(404, "Action not found");
        const body = await readJson(req);
        if (body.decision !== "apply" && body.decision !== "dismiss") throw new HttpError(400, 'Send {"decision": "apply"} or {"decision": "dismiss"}');
        if (action.status !== "proposed") throw new HttpError(409, `This action was already ${action.status}`);
        const outcome = body.decision === "apply" ? await applyAction(action, store, ctx.callApi) : { action: { ...action, status: "dismissed" as const } };
        if (
          outcome.action.status === "applied" &&
          outcome.action.resultRunId !== undefined &&
          ["run_job", "follow_up", "release", "promote"].includes(outcome.action.type)
        ) {
          store.updateRun(outcome.action.resultRunId, { sourceChatId: chat.id });
        }
        // Re-read: another action of the turn may have been decided meanwhile.
        const actions = store.getTurn(turn.id)!.actions.map((a, i) => (i === Number(index) ? outcome.action : a));
        store.updateTurn(turn.id, { actions });
        store.touchChat(chat.id);
        // A secret goes to the owner's card in this response only: it is never stored or shown to the agent.
        return { action: outcome.action, ...("secret" in outcome && outcome.secret ? { secret: outcome.secret } : {}) };
      },
    ],
  ];

  function findChat(id: string | undefined): Chat {
    const chat = store.getChat(Number(id));
    if (!chat) throw new HttpError(404, "Chat not found");
    return chat;
  }

  function chatView(chat: Chat) {
    return { ...chat, busy: chats.isBusy(chat.id), turns: store.chatTurns(chat.id) };
  }

  function chatMessage(body: Record<string, unknown>): string {
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) throw new HttpError(400, "Fix the highlighted fields", { message: "Write a message" });
    if (message.length > MAX_INSTRUCTIONS) throw new HttpError(400, "Fix the highlighted fields", { message: `Keep it under ${MAX_INSTRUCTIONS} characters` });
    return message;
  }

  function sendMessage(chat: Chat, message: string) {
    chats.send(chat, message);
    return chatView(store.getChat(chat.id)!);
  }
}
