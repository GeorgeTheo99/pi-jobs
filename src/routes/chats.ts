import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { applyAction } from "../actions.ts";
import { workspacePolicy } from "../workspace.ts";
import type { ChatIntent } from "../chat.ts";
import { MAX_BULK_ITEMS } from "../items.ts";
import type { Chat, ChatMode, Run, Store } from "../store.ts";
import { HttpError, readChunk, readJson } from "../http.ts";
import { MAX_INSTRUCTIONS, agentError } from "../validate.ts";
import { tildePath, type AppContext, type Route } from "./context.ts";

const MAX_ALLOWED_DIRS = 20;

function parseSelectedRunIds(raw: unknown, store: Store): number[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_BULK_ITEMS || !raw.every((id) => typeof id === "number" && Number.isInteger(id) && id > 0)) {
    throw new HttpError(400, "Fix the highlighted fields", {
      runIds: `Send 1 to ${MAX_BULK_ITEMS} run ids`,
    });
  }
  const seenItems = new Set<number>();
  const resolved: number[] = [];
  for (const id of raw as number[]) {
    const run = store.getRun(id);
    if (!run) throw new HttpError(404, `Run #${id} not found`);
    if (seenItems.has(run.itemId)) continue;
    seenItems.add(run.itemId);
    resolved.push(run.id);
  }
  return resolved;
}

async function resolveItemRepoDirs(
  store: Store,
  jobId: number | null,
  runId: number | null,
  runIds: number[],
): Promise<string[]> {
  const repoCandidates: string[] = [];
  const worktreeCandidates: string[] = [];
  const addFromRun = (run: Run | null) => {
    if (!run) return;
    const job = store.getJob(run.jobId);
    if (job?.repoPath) repoCandidates.push(job.repoPath);
    for (const r of [...store.itemRuns(run.itemId)].reverse()) {
      if (r.worktree) {
        worktreeCandidates.push(r.worktree);
        break;
      }
    }
  };
  if (jobId !== null) {
    const job = store.getJob(jobId);
    if (job?.repoPath) repoCandidates.push(job.repoPath);
  }
  if (runId !== null) addFromRun(store.getRun(runId));
  for (const id of runIds) addFromRun(store.getRun(id));

  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [...repoCandidates, ...worktreeCandidates]) {
    const expanded = candidate.trim().replace(/^~(?=$|\/)/, os.homedir());
    if (!path.isAbsolute(expanded)) continue;
    const normalized = path.resolve(expanded);
    if (seen.has(normalized)) continue;
    if (await stat(normalized).then((s) => s.isDirectory(), () => false)) {
      seen.add(normalized);
      dirs.push(normalized);
      if (dirs.length >= MAX_ALLOWED_DIRS) break;
    }
  }
  return dirs;
}

async function parseAllowedDirs(body: Record<string, unknown>): Promise<string[]> {
  const field = body.allowedDirs !== undefined ? "allowedDirs" : "cwd";
  const raw: unknown[] = [];
  if (body.cwd !== undefined && body.cwd !== null) {
    if (typeof body.cwd !== "string") {
      throw new HttpError(400, "Fix the highlighted fields", { [field]: "Use an absolute path to an existing directory" });
    }
    if (body.cwd.trim()) raw.push(body.cwd);
  }
  if (body.allowedDirs !== undefined) {
    if (!Array.isArray(body.allowedDirs)) {
      throw new HttpError(400, "Fix the highlighted fields", { allowedDirs: "Send a list of directory paths" });
    }
    for (const entry of body.allowedDirs) {
      if (typeof entry !== "string") {
        throw new HttpError(400, "Fix the highlighted fields", { allowedDirs: "Use absolute paths to existing directories" });
      }
      if (entry.trim()) raw.push(entry);
    }
  }
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const trimmed = (item as string).trim();
    const expanded = trimmed.replace(/^~(?=$|\/)/, os.homedir());
    if (!path.isAbsolute(expanded)) {
      throw new HttpError(400, "Fix the highlighted fields", { [field]: `Use an absolute path to an existing directory: ${trimmed}` });
    }
    const normalized = path.resolve(expanded);
    if (!(await stat(normalized).then((s) => s.isDirectory(), () => false))) {
      throw new HttpError(400, "Fix the highlighted fields", { [field]: `Not a directory: ${normalized}` });
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      dirs.push(normalized);
    }
  }
  if (dirs.length > MAX_ALLOWED_DIRS) {
    throw new HttpError(400, "Fix the highlighted fields", { [field]: `At most ${MAX_ALLOWED_DIRS} folders at once` });
  }
  return dirs;
}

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
        const runIds = parseSelectedRunIds(body.runIds, store);
        if (body.inbox !== undefined && typeof body.inbox !== "boolean") throw new HttpError(400, "inbox must be true or false");
        if (body.grantItemRepos !== undefined && typeof body.grantItemRepos !== "boolean") {
          throw new HttpError(400, "grantItemRepos must be true or false");
        }
        if (body.inbox === true && (jobId !== null || runId !== null)) throw new HttpError(400, "A chat is about the Inbox, a job or an item: send one of them");
        if (runIds.length > 0 && (jobId !== null || runId !== null)) {
          throw new HttpError(400, "Send runIds for selected items, or jobId / runId for a single target — not both");
        }
        let allowedDirs = await parseAllowedDirs(body);
        const explicitAllowedDirs = body.allowedDirs !== undefined;
        if (body.grantItemRepos === true) {
          const itemDirs = await resolveItemRepoDirs(store, jobId, runId, runIds);
          const seen = new Set(allowedDirs);
          for (const dir of itemDirs) {
            if (!seen.has(dir) && allowedDirs.length < MAX_ALLOWED_DIRS) {
              seen.add(dir);
              allowedDirs = [...allowedDirs, dir];
            }
          }
        }
        const scoped = body.inbox === true || jobId !== null || runId !== null || runIds.length > 0;
        let mode: ChatMode;
        if (body.mode !== undefined) {
          if (body.mode !== "manage" && body.mode !== "directory") throw new HttpError(400, 'mode must be "manage" or "directory"');
          if (body.mode === "directory" && scoped) {
            throw new HttpError(400, "A directory session can't also be scoped to the Inbox, a job or an item");
          }
          if (body.mode === "directory" && allowedDirs.length === 0) {
            throw new HttpError(400, "Fix the highlighted fields", { allowedDirs: "Choose at least one folder for a directory session" });
          }
          mode = body.mode;
        } else {
          // Unified chat defaults to "manage" (with optional folder access); legacy `cwd`-only callers without `allowedDirs` keep "directory".
          mode = !explicitAllowedDirs && body.grantItemRepos !== true && allowedDirs.length > 0 && !scoped ? "directory" : "manage";
        }
        const settings = store.getSettings();
        const agent = body.agent == null || body.agent === "" ? settings.defaultAgent : body.agent;
        const agentProblem = await agentError(agent, settings, runner.piModels);
        if (agentProblem) throw new HttpError(400, "Fix the highlighted fields", { agent: agentProblem });
        const line = message.split("\n")[0]!.trim();
        const title = line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
        const intent = parseChatIntent(body.intent);
        const chat = store.createChat({
          title,
          jobId,
          runId,
          runIds,
          inbox: body.inbox === true,
          mode,
          cwd: allowedDirs[0] ?? null,
          allowedDirs,
          agent: agent as string,
          sessionId: randomUUID(),
        });
        return sendMessage(chat, message, intent);
      },
    ],
    ["GET", /^\/api\/chats\/(\d+)$/, async (_req, [id]) => chatView(findChat(id))],
    [
      "PATCH",
      /^\/api\/chats\/(\d+)$/,
      async (req, [id]) => {
        const initial = findChat(id);
        if (chats.isBusy(initial.id)) throw new HttpError(409, "Wait for the reply, or stop it, before changing chat access or mode");
        const body = await readJson(req);
        const updatingDirs = body.allowedDirs !== undefined || body.cwd !== undefined;
        const updatingMode = body.mode !== undefined;
        const updatingAgent = body.agent !== undefined;
        if (!updatingDirs && !updatingMode && !updatingAgent) {
          throw new HttpError(400, "Send allowedDirs, cwd, mode, or agent to update the chat");
        }
        const settings = store.getSettings();
        const candidateAgent = updatingAgent
          ? (body.agent === null || body.agent === "" ? settings.defaultAgent : body.agent)
          : null;
        if (updatingAgent) {
          const problem = await agentError(candidateAgent, settings, runner.piModels);
          if (problem) throw new HttpError(400, "Fix the highlighted fields", { agent: problem });
        }
        const parsedDirs = updatingDirs ? await parseAllowedDirs(body) : null;
        // Re-read and re-check synchronously after async stat/body reads so a turn starting concurrently cannot race.
        const chat = findChat(id);
        if (chats.isBusy(chat.id)) throw new HttpError(409, "Wait for the reply, or stop it, before changing chat access or mode");
        const allowedDirs = parsedDirs ?? chat.allowedDirs;
        const scoped = chat.inbox || chat.jobId !== null || chat.runId !== null || chat.runIds.length > 0;
        let nextMode: ChatMode;
        if (updatingMode) {
          if (body.mode !== "manage" && body.mode !== "directory") throw new HttpError(400, 'mode must be "manage" or "directory"');
          if (body.mode === "directory" && scoped) {
            throw new HttpError(400, "A directory session can't also be scoped to the Inbox, a job or an item");
          }
          if (body.mode === "directory" && allowedDirs.length === 0) {
            throw new HttpError(400, "Fix the highlighted fields", { allowedDirs: "Choose at least one folder for a directory session" });
          }
          nextMode = body.mode;
        } else {
          // Revoking the last folder from a directory session turns it into a read-only management chat.
          nextMode = chat.mode === "directory" && allowedDirs.length === 0 ? "manage" : chat.mode;
        }
        const nextCwd = allowedDirs[0] ?? null;
        const cwdChanged = nextCwd !== chat.cwd;
        const modeChanged = nextMode !== chat.mode;
        const nextAgent = updatingAgent ? (candidateAgent as string) : chat.agent;
        const agentChanged = nextAgent !== chat.agent;
        const updated = store.updateChat(chat.id, {
          ...(updatingDirs ? { allowedDirs } : {}),
          ...(modeChanged ? { mode: nextMode } : {}),
          ...(agentChanged ? { agent: nextAgent } : {}),
          ...(cwdChanged || modeChanged || agentChanged ? { sessionId: randomUUID() } : {}),
        })!;
        return chatView(updated);
      },
    ],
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
    [
      "POST",
      /^\/api\/chats\/(\d+)\/messages$/,
      async (req, [id]) => {
        const body = await readJson(req);
        return sendMessage(findChat(id), chatMessage(body), parseChatIntent(body.intent));
      },
    ],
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
        // Only the owner deciding a card can retain a private workspace across a flow change.
        // Ask before applying so declining leaves the card undecided and retryable.
        const owner = ctx.sessions.get(req);
        const reviewFlow = body.decision === "apply" && action.type === "update_job" &&
          action.changes.some((c) => c.field === "flow") && workspacePolicy(store, Number(action.args.jobId)).enabled;
        if (reviewFlow && (!owner?.id || body.reviewWorkspace !== true)) {
          throw new HttpError(409, "Review this workspace before changing the flow. Confirm with reviewWorkspace: true.");
        }
        const outcome = body.decision === "apply"
          ? await applyAction(action, store, reviewFlow
            ? (call) => ctx.callApi({ ...call, body: { ...call.body, reviewWorkspace: true } }, owner)
            : ctx.callApi)
          : { action: { ...action, status: "dismissed" as const } };
        if (
          outcome.action.status === "applied" &&
          outcome.action.resultRunId !== undefined &&
          ["run_job", "follow_up", "approve_run", "propose_run", "batch_items", "release", "promote"].includes(outcome.action.type)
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
    const turns = store.chatTurns(chat.id).map((turn) => {
      const live = turn.status === "running" ? chats.liveStatus(turn.id) : null;
      return live ? { ...turn, live } : turn;
    });
    return { ...chat, origin: store.chatOrigin(chat.id), scratchDir: tildePath(chats.chatDir(chat.id)), busy: chats.isBusy(chat.id), turns };
  }

  function chatMessage(body: Record<string, unknown>): string {
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) throw new HttpError(400, "Fix the highlighted fields", { message: "Write a message" });
    if (message.length > MAX_INSTRUCTIONS) throw new HttpError(400, "Fix the highlighted fields", { message: `Keep it under ${MAX_INSTRUCTIONS} characters` });
    return message;
  }

  function parseChatIntent(raw: unknown): ChatIntent | null {
    if (raw === undefined || raw === null) return null;
    if (raw === "triage" || raw === "action") return raw;
    throw new HttpError(400, 'intent must be "triage" or "action"');
  }

  function sendMessage(chat: Chat, message: string, intent: ChatIntent | null = null) {
    chats.send(chat, message, { intent });
    return chatView(store.getChat(chat.id)!);
  }
}
