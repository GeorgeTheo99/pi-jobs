import type { IncomingMessage } from "node:http";
import { authorized, deliver, eligibleInboxTargets, fileAgentItem, OWNER, peerInbox, peers, readPeerMessage, responsibilities, type AgentActor } from "../agent-access.ts";
import { assigned, checkReceipt, reviewDecision } from "../agent-decisions.ts";
import { bearerToken, HttpError, intParam, readJson } from "../http.ts";
import { BatchRefusedError, ItemHandedOffError } from "../store.ts";
import type { AppContext, Route } from "./context.ts";

/** A narrow, separate API. Personal tokens cannot impersonate an agent, and scoped credentials
 * have no route to owner actions (including item replies, jobs, credentials or team settings). */
export function agentRoutes({ manager, runner, store }: AppContext): Route[] {
  function actor(req: IncomingMessage): AgentActor {
    const secret = bearerToken(req);
    if (secret) {
      const profile = manager?.channels.authenticate(secret) ?? runner.agentSessions.authenticate(secret);
      if (profile) return profile;
      const peer = manager?.peerActor(secret);
      if (peer) return peer;
    }
    throw new HttpError(403, "Use an active agent session.");
  }
  function exact(body: Record<string, unknown>, ...keys: string[]) {
    if (Object.keys(body).some(k => !keys.includes(k))) throw new HttpError(400, "Unexpected agent field.");
  }

  return [
    ["GET", /^\/api\/agent$/, async (req, _, url) => {
      const before = intParam(url, "before") ?? Number.MAX_SAFE_INTEGER;
      if (!Number.isSafeInteger(before) || before < 1) throw new HttpError(400, "Invalid run ID.");
      const identity = actor(req);
      const { config, rights } = authorized(store, identity);
      const jobs = rights.approve || rights.release ? config.jobs.filter(j => assigned(identity, j)) : [];
      const ids = JSON.stringify(jobs.map(j => j.jobId));
      const candidates = jobs.length ? store.db.prepare(`SELECT r.id AS runId, r.job_id AS jobId, j.name, r.status FROM runs r
        JOIN jobs j ON j.id = r.job_id
        WHERE r.id < ? AND r.job_id IN (SELECT value FROM json_each(?)) AND j.enabled = 1 AND r.mode = 'change' AND r.closed_at IS NULL
          AND ((? AND r.status = 'awaiting_approval') OR (? AND r.status = 'succeeded' AND r.commits > 0 AND r.check_status = 'passed'))
          AND NOT EXISTS (SELECT 1 FROM runs newer WHERE newer.item_id = r.item_id AND newer.id > r.id AND newer.mode NOT IN ('ask', 'propose'))
        ORDER BY r.id DESC LIMIT 51`).all(before, ids, Number(rights.approve), Number(rights.release)) : [];
      // No Git fetches for status: actual releases still require a fresh comparison during review.
      const work = candidates.slice(0, 50).filter(row => {
        try { reviewDecision(store, identity, Number(row.runId)); return true; }
        catch (error) {
          if (error instanceof HttpError || error instanceof BatchRefusedError || error instanceof ItemHandedOffError) return false;
          throw error;
        }
      });
      const targets = eligibleInboxTargets(store, identity).map(j => ({
        jobId: j.id, name: j.name, product: j.profile?.product ?? null,
      }));
      return { profile: identity.profile, permissions: rights, peers: peers(config, identity.profile), jobs, targets, work,
        responsibilities: responsibilities(store, identity),
        nextBefore: candidates.length > 50 ? candidates[49]!.runId : null };
    }],
    ["GET", /^\/api\/agent\/inbox$/, async (req, _, url) => {
      const before = intParam(url, "before");
      if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new HttpError(400, "Invalid message ID.");
      return peerInbox(store, actor(req), before);
    }],
    ["POST", /^\/api\/agent\/messages$/, async req => {
      const body = await readJson(req);
      exact(body, "to", "message");
      const sender = actor(req);
      const result = deliver(store, sender, body.to, body.message);
      if (result.to === OWNER) manager?.channels.notify(sender.profile);
      else manager?.onPeerMessage?.(sender.profile, String(result.to), result.id);
      return result;
    }],
    ["POST", /^\/api\/agent\/items$/, async req => {
      const body = await readJson(req);
      exact(body, "jobId", "title", "details");
      const filed = fileAgentItem(store, actor(req), body);
      manager?.onAgentItemFiled?.(filed.runId);
      return filed;
    }],
    ["POST", /^\/api\/agent\/read$/, async req => {
      const body = await readJson(req);
      exact(body, "id");
      if (typeof body.id !== "number" || !Number.isSafeInteger(body.id) || body.id <= 0) throw new HttpError(400, "Invalid message ID.");
      readPeerMessage(store, actor(req), body.id);
      return { ok: true };
    }],
    ["GET", /^\/api\/agent\/review\/(\d+)$/, async (req, [id]) => {
      const { run, review } = reviewDecision(store, actor(req), Number(id));
      if (review.action === "approve") return review;
      const preview = await runner.agentReleasePreview(run);
      const current = actor(req);
      checkReceipt("release", review.revision, reviewDecision(store, current, run.id).review);
      return { ...reviewDecision(store, current, run.id, preview.baseCommit).review, preview };
    }],
    ["POST", /^\/api\/agent\/(approve|release)\/(\d+)$/, async (req, [action, id]) => {
      const body = await readJson(req);
      exact(body, "revision");
      const who = actor(req);
      const base = action === "release" && typeof body.revision === "string" ? /^([0-9a-f]{40,64})\./.exec(body.revision)?.[1] : undefined;
      const { decision, review, run } = reviewDecision(store, who, Number(id), base);
      checkReceipt(action!, body.revision, review);
      const requestedBy = `agent:${who.profile}`;
      const result = action === "approve" ? runner.approve(run.id, requestedBy, null, undefined, decision)
        : await runner.release(run, { expectedHead: decision.head!, requestedBy, decision, reauthorize: () => {
          const current = reviewDecision(store, actor(req), run.id, base);
          checkReceipt("release", body.revision, current.review);
        } });
      if (!result) throw new HttpError(409, "This run is no longer waiting for approval.");
      return { runId: result.id, itemId: result.itemId, status: result.status, requestedBy };
    }],
  ];
}
