import { execFile } from "node:child_process";
import type { IncomingMessage } from "node:http";
import type { Settings } from "../store.ts";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { installedVersion, submitUpdate, updateStatus, type Release } from "../update.ts";
import { fileURLToPath } from "node:url";
import { checkoutRevision } from "../local-doctor.ts";
import { cronError, nextRuns } from "../scheduler.ts";
import { listDirectory, listRepos, resolveCheckout } from "../repos.ts";
import { HttpError, readJson } from "../http.ts";
import { TOKEN_PATTERN, TOKEN_RULE } from "../store.ts";
import { submitFeedback } from "../feedback.ts";
import { agentError, validateSettings } from "../validate.ts";
import type { AppContext, Route } from "./context.ts";

/** Bumped on incompatible API changes; clients check it through /api/health. */
export const API_VERSION = 1;
const PACKAGE_VERSION = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;

// A package update can move HEAD while the previous process is still serving requests.
const revision = checkoutRevision(fileURLToPath(new URL("../../", import.meta.url))) ?? "unknown";

export function adminRoutes(ctx: AppContext): Route[] {
  const { config, store, runner, sessions, checkouts, settingsView } = ctx;
  // Native jobs_settings can change operating defaults, but never read or supply launch commands.
  const fromManager = (req: IncomingMessage) => sessions.get(req)?.id === 0 && !ctx.chatSessions.has(req);
  const agentNames = (value: Settings) => Object.fromEntries(Object.keys(value.agents).map(id => [id, {}]));
  const visibleSettings = (req: IncomingMessage, value: Settings) => fromManager(req)
    ? { defaultAgent: value.defaultAgent, maxConcurrent: value.maxConcurrent, handoffTmuxSession: value.handoffTmuxSession,
        agents: agentNames(value) }
    : settingsView(value);
  let checked: Release | undefined;
  let checking = false;
  const status = () => ({ ...updateStatus(config.stateDir), installed: installedVersion(), running: PACKAGE_VERSION });
  function requireIdle() {
    if (checking || !["idle", "complete", "failed"].includes(status().phase)) throw new HttpError(409, "An update is already in progress");
  }
  return [
    ["GET", /^\/api\/health$/, async () => ({
      ok: true, apiVersion: API_VERSION, version: PACKAGE_VERSION, revision, drained: runner.drained, settlesInMs: runner.settlesInMs(),
    })],
    ["POST", /^\/api\/feedback$/, async (req) => submitFeedback(ctx, await readJson(req), PACKAGE_VERSION, revision)],
    ["GET", /^\/api\/update$/, async () => status()],
    ["POST", /^\/api\/update\/check$/, async () => {
      requireIdle();
      checking = true;
      checked = undefined;
      try {
        const script = fileURLToPath(new URL("../update.ts", import.meta.url));
        const result = await promisify(execFile)(process.execPath, [script, "check"], { timeout: 45_000, maxBuffer: 64 * 1024 });
        checked = JSON.parse(result.stdout) as Release;
        return checked;
      } catch {
        throw new HttpError(503, "Could not check compatible releases. Retry or run pi-jobs update --check on the server.");
      } finally { checking = false; }
    }],
    ["POST", /^\/api\/update$/, async (req) => {
      const body = await readJson(req);
      requireIdle();
      if (!checked?.available || checked.revision !== body.revision) throw new HttpError(409, "Check for updates before installing a release");
      try {
        submitUpdate(config.stateDir, checked.revision);
        checked = undefined;
        return status();
      } catch {
        throw new HttpError(409, "Could not start the update. Check the local installation and run pi-jobs update on the server.");
      }
    }],
    ["GET", /^\/api\/doctor$/, async (_, __, url) =>
      url.searchParams.get("revision") === "1" ? { revision } : { ...await runner.doctor(), revision }],
    ["GET", /^\/api\/session$/, async (req) => ({ token: sessions.get(req) })],
    ["GET", /^\/api\/tokens$/, async () => store.listTokens()],
    [
      "POST",
      /^\/api\/tokens$/,
      async (req) => {
        const body = await readJson(req);
        const name = String(body.name ?? "").trim();
        // Optional: the owner may choose the token itself; otherwise one is generated.
        const secret = typeof body.token === "string" && body.token !== "" ? body.token : undefined;
        const fields: Record<string, string> = {};
        if (!/^[\w .@-]{1,40}$/.test(name)) fields.name = "Use 1-40 letters, digits, spaces, or . @ - _";
        if (secret !== undefined && !TOKEN_PATTERN.test(secret)) fields.token = TOKEN_RULE;
        if (Object.keys(fields).length > 0) throw new HttpError(400, "Fix the highlighted fields", fields);
        if (store.listTokens().some((t) => t.name === name)) {
          throw new HttpError(409, "A token with that name exists", { name: "Choose another name" });
        }
        if (secret !== undefined && store.tokenInUse(secret)) {
          throw new HttpError(409, "That token is already in use", { token: "Choose another token" });
        }
        return store.createToken(name, secret);
      },
    ],
    [
      "DELETE",
      /^\/api\/tokens\/(\d+)$/,
      async (_req, [id]) => {
        if (!store.deleteToken(Number(id))) throw new HttpError(404, "Token not found");
        return { ok: true };
      },
    ],
    [
      "GET",
      /^\/api\/repos$/,
      async () => {
        const jobPaths = store.listJobs().map((j) => j.repoPath);
        return { repos: await listRepos(config.repoRoots, jobPaths), roots: config.repoRoots };
      },
    ],
    [
      "GET",
      /^\/api\/dirs$/,
      async (_req, _params, url) => {
        const target = url.searchParams.get("path");
        try {
          return await listDirectory(target, config.repoRoots);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") throw new HttpError(404, "Directory not found");
          if (code === "ENOTDIR") throw new HttpError(400, "Path is not a directory");
          if (code === "EACCES") throw new HttpError(403, "Permission denied");
          throw error;
        }
      },
    ],
    [
      "POST",
      /^\/api\/repos\/resolve$/,
      async (req) => {
        const body = await readJson(req);
        const remotes = Array.isArray(body.remotes) ? body.remotes.filter((r): r is string => typeof r === "string") : [];
        if (remotes.length === 0) throw new HttpError(400, "Send the checkout's remote URLs as remotes");
        const result = resolveCheckout(await checkouts(), remotes, typeof body.name === "string" ? body.name : undefined);
        if (result.status === "none") {
          throw new HttpError(404, `No checkout of this repository under ${config.repoRoots.join(", ")} on this server`);
        }
        if (result.status === "ambiguous") {
          throw new HttpError(409, `Several checkouts match: ${result.candidates.join(", ")}. Pass repoPath explicitly`);
        }
        return { path: result.path };
      },
    ],
    [
      "POST",
      /^\/api\/settings\/notify-test$/,
      async () => {
        if (!ctx.store.getSettings().notifyCommand) throw new HttpError(409, "Save a notify command first");
        const error = await ctx.notifier?.send({ event: "test", title: "pi-jobs test notification", message: "Notifications from pi-jobs reach you.", path: "/" });
        return { ok: !error, error: error ?? null };
      },
    ],
    ["GET", /^\/api\/settings$/, async req => visibleSettings(req, store.getSettings())],
    // Pi's model aliases on this server, live from its launcher: jobs and chats run them as "pi:<alias>".
    ["GET", /^\/api\/pi-models$/, async () => runner.piModels.list()],
    [
      "PUT",
      /^\/api\/settings$/,
      async (req) => {
        const body = await readJson(req);
        const current = store.getSettings();
        if (fromManager(req)) {
          if (Object.keys(body).some(k => !["agents", "defaultAgent", "maxConcurrent", "handoffTmuxSession"].includes(k)) ||
              (body.agents !== undefined && JSON.stringify(body.agents) !== JSON.stringify(agentNames(current)))) {
            throw new HttpError(403, "Change commands and access directly in Settings.");
          }
          body.agents = current.agents;
        }
        const settings = validateSettings(body, current, store.listJobs());
        if (settings.defaultAgent !== current.defaultAgent) {
          const error = await agentError(settings.defaultAgent, settings, runner.piModels);
          if (error) throw new HttpError(400, "Fix the highlighted fields", { defaultAgent: error });
        }
        const saved = store.saveSettings(settings);
        ctx.manager?.channels.reconcile();
        runner.pump();
        return visibleSettings(req, saved);
      },
    ],
    [
      "GET",
      /^\/api\/schedule-preview$/,
      async (_req, _params, url) => {
        const expression = url.searchParams.get("expression")?.trim() ?? "";
        const error = expression ? cronError(expression) : "Enter a cron expression";
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        return error ? { valid: false, error, next: [], timeZone } : { valid: true, error: null, next: nextRuns(expression, 3), timeZone };
      },
    ],
  ];
}
