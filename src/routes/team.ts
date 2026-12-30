import type { IncomingMessage } from "node:http";
import { isGitRepo } from "../git.ts";
import { HandoffError } from "../handoff.ts";
import { HttpError, readJson } from "../http.ts";
import { parseTeam, registry, reviewTeam, unavailableHomes } from "../team.ts";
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
      const team = registry(store.db);
      const missing = unavailableHomes(team);
      return { config: team.config, revision: String(team.version), hasTerminal: !!store.getSettings().handoffTerminalUrl,
        ...(missing.length && { unavailableHomes: missing }) };
    }],
    ["POST", /^\/api\/team$/, async req => {
      const session = owner(req);
      const body = await readJson(req, 1024 * 1024 + 1024);
      if (Object.keys(body).some(k => !["config", "revision", "base", "reconnect"].includes(k))) throw new HttpError(400, "Unexpected team field");
      const reconnect = body.reconnect;
      if (reconnect !== undefined && typeof reconnect !== "string") throw new HttpError(400, "Expected an agent key for reconnect.");
      const config = parseTeam(body.config);
      const settings = store.getSettings();
      // Losing a model alias must not prevent the owner from revoking access. Re-probe when
      // selecting a launcher, not for unrelated edits to an already assigned profile.
      const current = registry(store.db).config;
      for (const profile of config.profiles) {
        if (profile.repoPath && (reconnect === profile.key || !current.profiles.some(p => p.key === profile.key)) && !await isGitRepo(profile.repoPath)) {
          throw new HttpError(400, "Choose a Git checkout for this repository agent.");
        }
      }
      const changed = config.profiles.filter(p => !current.profiles.some(old => old.key === p.key && old.launcher === p.launcher));
      for (const launcher of new Set(changed.map(p => p.launcher))) {
        const error = await agentError(launcher, settings, runner.piModels);
        if (error) throw new HttpError(400, `${launcher}: ${error}`);
      }
      const result = store.transaction(() => {
        if (body.base !== undefined && body.base !== String(registry(store.db).version)) {
          throw new HttpError(409, "The team changed. Reload before saving.");
        }
        return reviewTeam(store, config, body.revision, session.id, reconnect);
      });
      if (manager && result.applied && result.changes.length) {
        manager.channels.reconcile();
        manager.emit("change");
      }
      return result;
    }],
    ["POST", /^\/api\/team\/open$/, async req => {
      const requestedBy = owner(req).name;
      const body = await readJson(req);
      if (Object.keys(body).some(k => !["profile", "product", "topic", "freshHome", "revision"].includes(k))) throw new HttpError(400, "Expected profile, topic and optional product");
      const { profile, product = null, topic, freshHome, revision } = body;
      if (typeof profile !== "string" || (product !== null && typeof product !== "string") || typeof topic !== "string" ||
          !topic.trim() || topic.length > 120 || /[\x00-\x1f\x7f]/.test(topic)) {
        throw new HttpError(400, "Choose an agent and topic (up to 120 characters)");
      }
      let retry;
      if (freshHome !== undefined || revision !== undefined) {
        if (product !== null || topic.trim() !== "Home" || typeof freshHome !== "string" || !/^[1-9]\d*$/.test(freshHome) ||
            typeof revision !== "string" || !/^[1-9]\d*$/.test(revision)) throw new HttpError(400, "Expected a Home session and agent revision");
        retry = { freshHome, revision };
      }
      try {
        return await handoffs.openTopic(profile, product, topic.trim(), requestedBy, retry);
      } catch (error) {
        if (error instanceof HandoffError) throw new HttpError(error.status, error.message, error.fields);
        throw error;
      }
    }],
  ];
}
