import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import type { CallApi } from "./actions.ts";
import { ChatBusyError, type ChatRunner } from "./chat.ts";
import type { Config } from "./config.ts";
import { HandoffService } from "./handoff.ts";
import type { JobManager } from "./manager.ts";
import type { Notifier } from "./notify.ts";
import { HttpError, bearerToken, proxyPrefix, sendJson } from "./http.ts";
import { BatchRefusedError, FollowUpRefusedError, JobPausedError, QueueFullError, ReleaseRefusedError, type Runner } from "./runner.ts";
import type { Scheduler } from "./scheduler.ts";
import { ItemHandedOffError, RELEASE_MODES, type Store } from "./store.ts";
import { adminRoutes } from "./routes/admin.ts";
import { agentRoutes } from "./routes/agent.ts";
import { chatRoutes } from "./routes/chats.ts";
import { createContext, type Route } from "./routes/context.ts";
import { outcomeRoutes } from "./outcomes.ts";
import { factoryRoutes } from "./routes/factory.ts";
import { teamRoutes } from "./routes/team.ts";
import { handoffRoutes } from "./routes/handoffs.ts";
import { jobRoutes } from "./routes/jobs.ts";
import { managerRoutes, ManagerStream } from "./routes/manager.ts";
import { runRoutes } from "./routes/runs.ts";
import { ArtifactResponse, workspaceRoutes } from "./routes/workspaces.ts";

export { API_VERSION } from "./routes/admin.ts";

export interface AppDeps {
  config: Config;
  store: Store;
  runner: Runner;
  scheduler: Scheduler;
  chats: ChatRunner;
  manager?: JobManager;
  /** Generates agent prompts and launches bespoke interactive Pi sessions in tmux. */
  handoffs?: HandoffService;
  /** Sends Settings' notifications (a test one from Settings). */
  notifier?: Notifier;
  env?: NodeJS.ProcessEnv;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

/** Redacts webhookToken strings from API payloads returned to an active Chat subprocess so secrets never enter transcripts. */
function redactWebhookSecrets(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(redactWebhookSecrets);
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = k === "webhookToken" && typeof v === "string" ? "[redacted]" : redactWebhookSecrets(v);
  }
  return out;
}

/** The HTTP status for errors the runner and chats raise: a full queue, or a request that doesn't fit the current state. */
function domainStatus(error: unknown): number | null {
  if (error instanceof QueueFullError) return 429;
  if (
    error instanceof ReleaseRefusedError ||
    error instanceof FollowUpRefusedError ||
    error instanceof BatchRefusedError ||
    error instanceof ItemHandedOffError ||
    error instanceof JobPausedError ||
    error instanceof ChatBusyError
  ) {
    return 409;
  }
  return null;
}

export function createApp(deps: AppDeps) {
  const { config, store } = deps;
  const handoffs =
    deps.handoffs ??
    new HandoffService({
      store,
      stateDir: config.stateDir,
      worktreeDir: deps.runner.worktreeDir,
      logPath: (runId) => deps.runner.logPath(runId),
      piModels: deps.runner.piModels,
      env: deps.env,
    });
  const agentSessions = deps.runner.agentSessions;
  agentSessions.origin = `http://127.0.0.1:${config.port}`;
  handoffs.agentSessions = agentSessions;
  const ctx = createContext({ ...deps, handoffs }, (deps.env ?? process.env).PATH ?? "");
  const { sessions } = ctx;
  const routes: Route[] = [
    ...adminRoutes(ctx), ...agentRoutes(ctx), ...teamRoutes(ctx), ...workspaceRoutes(ctx), ...jobRoutes(ctx), ...runRoutes(ctx), ...chatRoutes(ctx), ...handoffRoutes(ctx),
    ...factoryRoutes(ctx), ...outcomeRoutes(ctx), ...(deps.manager ? managerRoutes(ctx, deps.manager) : []),
  ];

  /**
   * A chat action's API call, made in-process through the same routes (and so the same validation and
   * error statuses) as a request from the UI.
   */
  const callApi: CallApi = async ({ method, path: pathname, body }, owner) => {
    const url = new URL(pathname, "http://localhost");
    const route = routes.find(([m, pattern]) => m === method && pattern.test(url.pathname));
    const allowedChatRoute = method === "POST" && url.pathname === "/api/chats";
    if (!route || (url.pathname.startsWith("/api/chats") && !allowedChatRoute)) throw new HttpError(404, "Not found");
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method,
      url: pathname,
      headers: { "content-type": "application/json" },
    }) as unknown as IncomingMessage;
    if (owner) sessions.set(req, owner);
    try {
      return await route[2](req, route[1].exec(url.pathname)!.slice(1), url);
    } catch (error) {
      const status = domainStatus(error);
      throw status ? new HttpError(status, (error as Error).message) : error;
    }
  };
  ctx.callApi = callApi;

  async function checkRequest(req: IncomingMessage, pathname: string): Promise<void> {
    // The coarse health probe is safe from any host, so the directory can check it over the LAN.
    if (req.method === "GET" && req.url === "/api/health") return;
    const hostname = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    if (!config.allowedHosts.includes(hostname)) throw new HttpError(403, "Host not allowed");
    // Webhooks carry their job's own token; the UI shell is static. Everything else needs an API token.
    const isHook = pathname.startsWith("/api/hooks/");
    if (pathname.startsWith("/api/") && !isHook) {
      const secret = bearerToken(req);
      const token = secret ? store.authenticate(secret) : null;
      if (token) {
        sessions.set(req, token);
      } else if (secret && (deps.manager?.channels.authenticate(secret) || agentSessions.authenticate(secret))) {
        if (!/^\/api\/agent(?:\/|$)/.test(pathname)) throw new HttpError(403, "Use the agent API for this session.");
        await agentSessions.verifyTopic(secret);
        // The specific route authenticates again after reading the body. Don't create an owner session.
      } else if (secret && deps.manager?.authenticate(secret)) {
        // Native jobs_* tools get an ephemeral credential. They cannot answer their own dialogs,
        // issue credentials or restart the server that owns the turn.
        if (/^\/api\/(?:manager|tokens|update|chats)(?:\/|$)/.test(pathname) ||
            /^\/api\/jobs\/\d+\/(?:webhook-token|workspace\/export)$/.test(pathname) ||
            (req.method !== "GET" && /^\/api\/jobs\/\d+\/workspace(?:\/|$)/.test(pathname) &&
             !(req.method === "POST" && /^\/api\/jobs\/\d+\/workspace\/findings\/\d+$/.test(pathname)))) {
          throw new HttpError(403, "This operation requires a personal API token.");
        }
        if (deps.manager.isUnattended?.(secret) && req.method !== "GET" && req.method !== "HEAD") {
          ctx.unattended.add(req);
          const runJobMatch = req.method === "POST" && /^\/api\/jobs\/(\d+)\/run$/.exec(pathname);
          const runActMatch = req.method === "POST" && /^\/api\/runs\/(\d+)\/(approve|cancel|propose|follow-up|message|fix-job|reverify|closed)$/.exec(pathname);
          const safeStatic = req.method === "POST" && (
            pathname === "/api/agent/messages" ||
            pathname === "/api/agent/read" ||
            pathname === "/api/items/closed" ||
            pathname === "/api/items/batch" ||
            /^\/api\/items\/\d+\/batch\/split$/.test(pathname) ||
            /^\/api\/jobs\/\d+\/workspace\/findings\/\d+$/.test(pathname)
          );
          if (runJobMatch) {
            const job = store.getJob(Number(runJobMatch[1]));
            if (!job || job.kind !== "agent" || !job.enabled || job.autoRelease) {
              throw new HttpError(403, "Unattended triage can only start enabled worktree agent jobs without automatic release.");
            }
          } else if (runActMatch) {
            const targetRun = store.getRun(Number(runActMatch[1]));
            if (targetRun && store.managerHold(targetRun.itemId)) {
              throw new HttpError(403, "The owner has a pending or declined decision for this attempt.");
            }
            const act = runActMatch[2]!;
            const job = targetRun && store.getJob(targetRun.jobId);
            if (act === "cancel") {
              if (!targetRun || RELEASE_MODES.includes(targetRun.mode) || targetRun.mode === "command") {
                throw new HttpError(403, "Unattended triage cannot cancel release or command runs.");
              }
            } else if (act !== "closed" && act !== "reverify") {
              if (!job || job.kind !== "agent" || !job.enabled || job.autoRelease) {
                throw new HttpError(403, "Unattended triage can only run isolated worktree agent tasks.");
              }
            }
          } else if (!safeStatic) {
            throw new HttpError(403, "This action requires interactive owner confirmation.");
          }
        }
        sessions.set(req, { id: 0, name: "Job Manager", createdAt: "", lastUsedAt: null });
      } else {
        const chatTurn = secret ? deps.chats.authenticateTurn(secret) : null;
        if (!chatTurn) throw new HttpError(401, /^\/api\/agent(?:\/|$)/.test(pathname)
          ? "Agent session expired. Start a new turn, or exit Pi and reopen the topic from Agents."
          : "Sign in with an API token");
        if (
          pathname.startsWith("/api/update") ||
          pathname.startsWith("/api/workspace/") ||
          /^\/api\/jobs\/\d+\/workspace(?:\/|$)/.test(pathname) ||
          pathname === "/api/tokens" ||
          pathname.startsWith("/api/tokens/") ||
          /^\/api\/jobs\/\d+\/webhook-token$/.test(pathname) ||
          pathname === "/api/chats" ||
          pathname.startsWith("/api/chats/")
        ) {
          throw new HttpError(403, "This endpoint is not available from a Chat CLI subprocess; propose an action card instead");
        }
        if (chatTurn.readOnly && req.method !== "GET" && req.method !== "HEAD" && !/^\/api\/jobs\/\d+\/preflight$/.test(pathname)) {
          throw new HttpError(403, "This triage turn is read-only; propose pi-jobs-actions cards at the end of your reply instead");
        }
        sessions.set(req, { id: 0, name: `chat:#${chatTurn.chatId}`, createdAt: "", lastUsedAt: null });
        ctx.chatSessions.set(req, chatTurn);
      }
    }
    if (isHook || req.method === "GET" || req.method === "HEAD") return;
    // Browsers cannot send cross-origin JSON without a CORS preflight, which this server never grants.
    if (!(req.headers["content-type"] ?? "").startsWith("application/json")) {
      throw new HttpError(415, "Send requests as application/json");
    }
    const origin = req.headers.origin;
    if (origin && URL.parse(origin)?.host.toLowerCase() !== (req.headers.host ?? "").toLowerCase()) {
      throw new HttpError(403, "Cross-origin request rejected");
    }
  }

  async function serveStatic(req: IncomingMessage, pathname: string, res: ServerResponse): Promise<void> {
    const root = path.resolve(config.uiDir);
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, "Malformed URL");
    }
    const candidate = path.resolve(root, `.${decoded}`);
    let file = candidate.startsWith(root + path.sep) ? candidate : path.join(root, "index.html");
    try {
      if (!(await stat(file)).isFile()) file = path.join(root, "index.html");
    } catch {
      file = path.join(root, "index.html");
    }
    try {
      let data: Buffer | string = await readFile(file);
      const isAsset = file.includes(`${path.sep}assets${path.sep}`);
      const isIndex = path.basename(file) === "index.html";
      if (isIndex) data = data.toString("utf8").replace('<base href="/" />', `<base href="${proxyPrefix(req)}/" />`);
      res.writeHead(200, {
        "content-type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
        "cache-control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
        "x-content-type-options": "nosniff",
        ...(isIndex && { vary: "X-Forwarded-Prefix" }),
      });
      res.end(data);
    } catch {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
      res.end("The UI is not built. Run `npm run build` in the pi-jobs checkout.");
    }
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.socket?.localPort) {
      deps.chats.setServerOrigin(`http://127.0.0.1:${req.socket.localPort}`);
      agentSessions.origin = `http://127.0.0.1:${req.socket.localPort}`;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const isApi = url.pathname.startsWith("/api/");
    try {
      await checkRequest(req, url.pathname);
      if (!isApi) {
        if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Method not allowed");
        await serveStatic(req, url.pathname, res);
        return;
      }
      const matches = routes.filter(([, pattern]) => pattern.test(url.pathname));
      if (matches.length === 0) throw new HttpError(404, "Not found");
      const route = matches.find(([method]) => method === req.method);
      if (!route) throw new HttpError(405, "Method not allowed");
      const params = route[1].exec(url.pathname)!.slice(1);
      const manager = req.method === "POST" && sessions.get(req)?.id === 0 && !ctx.chatSessions.has(req) ? deps.manager : undefined;
      const assignment = manager?.assignments.authenticate(bearerToken(req) ?? "")?.id;
      const result = await route[2](req, params, url);
      if (manager) {
        // A failed receipt must not turn a successful launch into an apparent failure.
        try { manager.dispatched(assignment, url.pathname, result); }
        catch { console.error("Could not link the dispatched run to Main Chat"); }
      }
      if (result instanceof ManagerStream) return result.open(res);
      if (result instanceof ArtifactResponse) {
        res.writeHead(200, {
          "content-type": result.type, "cache-control": "private, no-store",
          "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
          "content-disposition": result.type.startsWith("image/") ? "inline" : "attachment",
        });
        res.end(result.data);
        return;
      }
      const created = req.method === "POST" && (url.pathname === "/api/jobs" || url.pathname === "/api/tokens");
      const status = url.pathname.startsWith("/api/hooks/") ? 202 : created ? 201 : 200;
      sendJson(res, status, sessions.get(req)?.id === 0 ? redactWebhookSecrets(result) : result);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : domainStatus(error);
      if (status !== null) {
        sendJson(res, status, { error: (error as Error).message, fields: error instanceof HttpError ? error.fields : undefined });
      } else {
        console.error(error);
        sendJson(res, 500, { error: "Internal server error" });
      }
    }
  };
}
