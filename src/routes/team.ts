import type { IncomingMessage } from "node:http";
import { HandoffError } from "../handoff.ts";
import { HttpError, readJson } from "../http.ts";
import { parseTeam, registry, reviewTeam } from "../team.ts";
import { agentError } from "../validate.ts";
import type { AppContext, Route } from "./context.ts";

export function teamRoutes({ sessions, store, runner, handoffs, manager }: AppContext): Route[] {
  function owner(req: IncomingMessage) {
    const token = sessions.get(req);
    if (!token?.id) throw new HttpError(403, "Use a personal API token to manage agents");
    return token;
  }
  return [
    ["GET", /^\/api\/team$/, async req => {
      owner(req);
      const { config, version } = registry(store.db);
      return { config, revision: String(version), hasTerminal: !!store.getSettings().handoffTerminalUrl };
    }],
    ["POST", /^\/api\/team$/, async req => {
      const session = owner(req);
      const body = await readJson(req, 1024 * 1024 + 1024);
      if (Object.keys(body).some(k => !["config", "revision", "base"].includes(k))) throw new HttpError(400, "Unexpected team field");
      const config = parseTeam(body.config);
      const settings = store.getSettings();
      // Losing a model alias must not prevent the owner from revoking access. Re-probe when
      // selecting a launcher, not for unrelated edits to an already assigned profile.
      const current = registry(store.db).config;
      const changed = config.profiles.filter(p => !current.profiles.some(old => old.key === p.key && old.launcher === p.launcher));
      for (const launcher of new Set(changed.map(p => p.launcher))) {
        const error = await agentError(launcher, settings, runner.piModels);
        if (error) throw new HttpError(400, `${launcher}: ${error}`);
      }
      const result = store.transaction(() => {
        if (body.base !== undefined && body.base !== String(registry(store.db).version)) {
          throw new HttpError(409, "The team changed. Reload before saving.");
        }
        return reviewTeam(store, config, body.revision, session.id);
      });
      if (manager && result.applied && result.changes.length) {
        manager.channels.reconcile();
        if (config.managerName !== current.managerName) manager.emit("change");
      }
      return result;
    }],
    ["POST", /^\/api\/team\/open$/, async req => {
      const requestedBy = owner(req).name;
      const body = await readJson(req);
      if (Object.keys(body).some(k => !["profile", "product", "topic"].includes(k))) throw new HttpError(400, "Expected profile, topic and optional product");
      const { profile, product = null, topic } = body;
      if (typeof profile !== "string" || (product !== null && typeof product !== "string") || typeof topic !== "string" ||
          !topic.trim() || topic.length > 120 || /[\x00-\x1f\x7f]/.test(topic)) {
        throw new HttpError(400, "Choose an agent and topic (up to 120 characters)");
      }
      try {
        return await handoffs.openTopic(profile, product, topic.trim(), requestedBy);
      } catch (error) {
        if (error instanceof HandoffError) throw new HttpError(error.status, error.message, error.fields);
        throw error;
      }
    }],
  ];
}
