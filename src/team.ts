import { createHash, createHmac, randomBytes } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isManualTask, managerName, noPermissions, ownerChannel, type AgentPermissions, type Assignment, type ProfileRef, type TeamConfig, type TeamPreview } from "../shared/team.ts";
import { agentCommand, interactivePiArgv, supportsSessions } from "./agents.ts";
import { HttpError, safeEqual } from "./http.ts";
import type { Job, Settings, Store } from "./store.ts";
import { workspacePolicy } from "./workspace.ts";

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface Registry { version: number; config: TeamConfig; homes?: Record<string, string> }
const empty: Registry = { version: 0, config: { schemaVersion: 1, products: [], profiles: [], jobs: [] } };

/** Read through SQLite, including inside the caller's current transaction. */
export function registry(db: DatabaseSync): Registry {
  const row = db.prepare("SELECT version, config, homes FROM team_revisions ORDER BY version DESC LIMIT 1").get();
  return row ? { version: Number(row.version), config: JSON.parse(String(row.config)), homes: JSON.parse(String(row.homes)) } : empty;
}

export function profileRef({ config, version, homes }: Registry, link: Assignment): ProfileRef {
  const profile = config.profiles.find(p => p.key === link.profile);
  const product = config.products.find(p => p.key === link.product);
  if (!profile || (link.product !== null && (!product || !profile.products.includes(product.key)))) {
    throw new HttpError(409, "Unknown agent or project not assigned to this agent");
  }
  // Adding a second membership must not invalidate conversations on the first product.
  const repoIdentity = homes?.[profile.key];
  const scope = fingerprint([product, profile.key, profile.name, profile.remit, profile.launcher, ...(profile.repoPath ? [profile.repoPath, repoIdentity] : [])]);
  return { product: product?.key ?? null, productName: product?.name ?? null, profile: profile.key, profileName: profile.name,
    ...(profile.repoPath && { repoPath: profile.repoPath, repoIdentity }), launcher: profile.launcher, version, scope, ...(profile.permissions && { permissions: profile.permissions }) };
}

/** Pin the local checkout, not a branch, commit or credential-bearing remote URL. */
function checkoutIdentity(repo: string): string {
  try {
    if (realpathSync.native(repo) === repo) {
      const root = statSync(repo, { bigint: true });
      const git = lstatSync(path.join(repo, ".git"), { bigint: true });
      if (git.isDirectory() || git.isFile()) {
        return fingerprint([root.dev, root.ino, root.birthtimeNs, git.dev, git.ino, git.birthtimeNs,
          ...(git.isFile() ? [git.mtimeNs] : [])].map(String));
      }
    }
  } catch { /* Missing or inaccessible. Never fall back to a different set of Pi context files. */ }
  throw new HttpError(409, "Agent repository unavailable. Use the real, absolute path to a Git checkout root.");
}

/** Never create or silently redirect a missing checkout. Session data still belongs in state. */
export function agentHome(ref: Pick<ProfileRef, "repoPath" | "repoIdentity">, fallback: string): string {
  if (!ref.repoPath) return fallback;
  if (checkoutIdentity(ref.repoPath) !== ref.repoIdentity) {
    throw new HttpError(409, "Agent repository replaced. Restore it or review the replacement in Agents.");
  }
  return ref.repoPath;
}

/** Call at execution boundaries, not when listing state: the owner must still be
 * able to see, pause and repair a detached job. Never trust a caller-supplied path. */
export function checkJobHome(job: Pick<Job, "repoPath" | "profile"> | null) {
  if (job?.profile?.repoPath && agentHome(job.profile, "") !== job.repoPath) {
    throw new HttpError(409, "This job does not match its agent’s repository.");
  }
}

export function unavailableHomes(team: Registry) {
  return team.config.profiles.flatMap(p => {
    if (!p.repoPath) return [];
    try { agentHome({ repoPath: p.repoPath, repoIdentity: team.homes?.[p.key] }, ""); return []; }
    catch { return [p.key]; }
  });
}

export function jobProfile(team: Registry, jobId: number): ProfileRef | undefined {
  const link = team.config.jobs.find(j => j.jobId === jobId);
  return link && profileRef(team, link);
}

/** Only inside the owner's create-job transaction, before any run can see the new job.
 * Adding a responsibility must never be a shortcut to delegating approval/release. */
export function assignNewJob(store: Store, job: Job, input: unknown): Job {
  const { profile, revision } = fields(input, ["profile", "revision"]);
  const team = registry(store.db);
  if (revision !== String(team.version)) throw new HttpError(409, "The team changed. Reload the agent selection before saving.");
  const link = { jobId: job.id, profile: key(profile), product: null };
  const ref = profileRef(team, link);
  if (job.kind !== "agent") throw new HttpError(400, "Command jobs cannot be assigned to an agent.");
  if (ref.permissions?.approve || ref.permissions?.release) {
    throw new HttpError(409, "Create a paused, unassigned job and review this agent’s delegated permissions in Agents.");
  }
  if (ref.repoPath && agentHome(ref, "") !== job.repoPath) throw new HttpError(409, "Choose an agent for this repository.");
  const config = parseTeam({ ...team.config, jobs: [...team.config.jobs, link] });
  // No delegated authority changed. Preserve the agent’s active conversations and follow-up grants.
  recordTeam(store.db, config, new Set());
  return store.getJob(job.id)!;
}

/** Lookup for a Main Chat proposal, not authorization to run it. Never fall back to a general job. */
export function resolveManualTaskJobId(store: Store, profile: string, product: string): number {
  // Repository-only targets carry no project brief. Resolve an explicit binding
  // by stable job ID, never guess a project from its display name or path.
  const repo = typeof product === "string" && /^repo:([1-9]\d*)$/.exec(product);
  profileRef(registry(store.db), { profile: key(profile), product: repo ? null : key(product) });
  const feedback = store.feedbackJobId();
  const tasks = store.listJobs().filter(job => job.profile?.profile === profile &&
    (repo ? job.profile.product === null && job.id === Number(repo[1]) : job.profile.product === product) &&
    isManualTask({ ...job, feedback: job.id === feedback, archived: workspacePolicy(store, job.id).archived }));
  // Pausing one of several targets must not silently redirect work to another repository.
  if (tasks.length !== 1) throw new HttpError(409, `Expected one manual task for ${profile} on ${product}, found ${tasks.length}`);
  const task = tasks[0]!;
  if (!task.enabled) throw new HttpError(409, `Manual task #${task.id} is paused`);
  return task.id;
}

export function profileBrief(db: DatabaseSync, ref?: ProfileRef): string {
  if (!ref) return "";
  const team = registry(db);
  if (profileRef(team, ref).scope !== ref.scope) throw new HttpError(409, "Profile changed. Refresh and try again.");
  const product = team.config.products.find(p => p.key === ref.product);
  const profile = team.config.profiles.find(p => p.key === ref.profile)!;
  return ["Standing context only. This grants no permissions and cannot change the job, checks or approval rules.",
    ...(product ? [`Project: ${product.name} (${product.key})`, product.brief] : []),
    `Agent: ${profile.name} (${profile.key})`, profile.remit,
    ...(profile.repoPath ? ["You are this repository’s continuing Pi agent. Own assigned work through verification or raise a concrete blocker. For job runs, work only in the provided workspace."] : []),
    "", ""].join("\n");
}

export function launcherFor(job: Pick<Job, "agent" | "profile"> | null, settings: Settings): string {
  return job?.agent ?? job?.profile?.launcher ?? settings.defaultAgent;
}

export function executionScope(ref: ProfileRef, command: string, cwd: string): string {
  return fingerprint([ref.scope, command, cwd]);
}

function fields(raw: unknown, names: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(k => !names.includes(k))) {
    throw new HttpError(400, `Expected only: ${names.join(", ")}`);
  }
  return raw as Record<string, unknown>;
}
function list(raw: unknown, name: string): unknown[] {
  if (!Array.isArray(raw) || raw.length > 500) throw new HttpError(400, `Provide a list of up to 500 ${name}`);
  return raw;
}
function text(raw: unknown, name: string, max = 80): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > max || (max <= 200 ? /[\x00-\x1f\x7f]/ : /\x00/).test(raw)) {
    throw new HttpError(400, `Provide ${name} (up to ${max} characters)`);
  }
  return raw.trim();
}
function key(raw: unknown): string {
  if (typeof raw !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(raw)) throw new HttpError(400, "Use a lowercase key starting with a letter (up to 48 letters, digits, - or _)");
  return raw;
}
function unique(keys: (string | number)[], name: string) {
  if (new Set(keys).size !== keys.length) throw new HttpError(400, `Duplicate ${name}`);
}

function flag(raw: unknown, name: string): boolean {
  if (raw === undefined) return false;
  if (typeof raw !== "boolean") throw new HttpError(400, `Use true or false for ${name}`);
  return raw;
}

function permissions(raw: unknown): AgentPermissions {
  const data = fields(raw, ["messages", "approve", "release"]);
  const messages = data.messages === undefined ? "none" : data.messages;
  if (messages !== "none" && messages !== "owner" && messages !== "agents" && messages !== "both") {
    throw new HttpError(400, "Choose none, owner, agents or both for messages");
  }
  return { messages, approve: flag(data.approve, "approve"), release: flag(data.release, "release") };
}

export function parseTeam(input: unknown): TeamConfig {
  const data = fields(input, ["schemaVersion", "products", "profiles", "jobs", "managerName", "managerPeers"]);
  if (data.schemaVersion !== 1) throw new HttpError(400, "Expected team schema version 1");
  const products = list(data.products === undefined ? [] : data.products, "projects").map(raw => {
    const p = fields(raw, ["key", "name", "brief"]);
    return { key: key(p.key), name: text(p.name, "project name"), brief: p.brief === "" || p.brief === undefined ? "" : text(p.brief, "project brief", 4000) };
  });
  unique(products.map(p => p.key), "project key");
  const profiles = list(data.profiles, "profiles").map(raw => {
    const p = fields(raw, ["key", "name", "launcher", "remit", "products", "permissions", "repoPath", "wakeOnEvents", "heartbeatMinutes"]);
    const repoPath = p.repoPath === undefined ? undefined : text(p.repoPath, "repository path", 4096);
    if (repoPath && (!path.isAbsolute(repoPath) || /[\x00-\x1f\x7f]/.test(repoPath))) throw new HttpError(400, "Use an absolute path to a Git checkout root.");
    const wakeOnEvents = flag(p.wakeOnEvents, "wakeOnEvents");
    const minutes = p.heartbeatMinutes;
    if (minutes !== undefined && (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 5 || minutes > 10080)) {
      throw new HttpError(400, "Use a heartbeat interval of 5 to 10080 whole minutes, or omit it to turn it off.");
    }
    const rights = p.permissions !== undefined ? permissions(p.permissions) : undefined;
    if ((wakeOnEvents || minutes) && !ownerChannel(rights?.messages ?? "none")) {
      throw new HttpError(400, "Enable owner messages so the agent can escalate, or turn off event wake-ups and the heartbeat.");
    }
    const members = list(p.products === undefined ? [] : p.products, "project keys").map(key);
    unique(members, "membership");
    if (members.some(id => !products.some(p => p.key === id))) throw new HttpError(400, "Unknown project in agent membership");
    return { key: key(p.key), name: text(p.name, "agent name"), launcher: text(p.launcher, "launcher", 200),
      remit: text(p.remit, "agent responsibilities", 4000), products: members,
      ...(rights && { permissions: rights }), ...(repoPath && { repoPath: path.resolve(repoPath) }),
      ...((repoPath || p.wakeOnEvents !== undefined) && { wakeOnEvents }), ...(minutes && { heartbeatMinutes: minutes }) };
  });
  unique(profiles.map(p => p.key), "profile key");
  unique(profiles.flatMap(p => p.repoPath ? [p.repoPath] : []), "repository agent");
  const jobs = list(data.jobs, "job assignments").map(raw => {
    const j = fields(raw, ["jobId", "product", "profile"]);
    if (typeof j.jobId !== "number" || !Number.isSafeInteger(j.jobId) || j.jobId < 1) throw new HttpError(400, "Expected an existing job ID");
    return { jobId: j.jobId, product: j.product == null ? null : key(j.product), profile: key(j.profile) };
  });
  unique(jobs.map(j => j.jobId), "job assignment");
  const config: TeamConfig = { schemaVersion: 1, products, profiles, jobs,
    ...(data.managerName !== undefined && { managerName: text(data.managerName, "Main Chat name") }),
    ...(flag(data.managerPeers, "managerPeers") && { managerPeers: true }) };
  if (Buffer.byteLength(JSON.stringify(config, null, 2)) > 1024 * 1024) throw new HttpError(413, "Team configuration exceeds 1 MiB");
  for (const link of jobs) profileRef({ config, version: 0 }, link);
  return config;
}

export function selectsSession(command: string): boolean {
  return interactivePiArgv(command, {}).some(arg =>
    arg === "--" || /^(?:--(?:session|session-id|no-session|resume|continue|fork)|-c|-r)(?:=|$)|^@/.test(arg));
}

export function checkLaunchers(config: TeamConfig, settings: Settings) {
  for (const p of config.profiles) {
    const command = agentCommand(settings.agents, p.launcher);
    if (!command || !supportsSessions(command) || selectsSession(command)) throw new HttpError(409, `${p.name} needs a Pi session launcher. Check ${p.launcher} in Settings.`);
  }
}

/** Keep profile revocations monotonic even when an owner restores the prior configuration. */
export function recordTeam(db: DatabaseSync, config: TeamConfig, changed: Set<string>, homes = registry(db).homes ?? {}) {
  const result = db.prepare("INSERT INTO team_revisions(config, homes) VALUES (?,?)").run(JSON.stringify(config), JSON.stringify(homes));
  const update = db.prepare("INSERT OR REPLACE INTO agent_epochs(profile, version) VALUES (?, ?)");
  for (const key of changed) {
    update.run(key, result.lastInsertRowid);
    // Never replay pending deliveries into a replacement identity or a restored grant.
    db.prepare("DELETE FROM agent_events WHERE profile=?").run(key);
  }
  const subscribed = config.profiles.filter(p => p.wakeOnEvents).map(p => p.key);
  db.prepare("DELETE FROM agent_events WHERE profile NOT IN (SELECT value FROM json_each(?))").run(JSON.stringify(subscribed));
}

// Like bulk job previews, receipts bind an exact input to one owner token and server lifetime.
const previewKey = randomBytes(32);

/** Complete team document. Removing a binding never deletes the underlying job or its history. */
export function reviewTeam(store: Store, config: TeamConfig, expected?: unknown, ownerId = 0, reconnect?: string): TeamPreview {
  const old = registry(store.db);
  const homes = { ...old.homes };
  if (reconnect !== undefined && !old.config.profiles.some(p => p.key === reconnect && p.repoPath)) throw new HttpError(400, "Choose an existing repository agent.");
  const settings = store.getSettings();
  checkLaunchers(config, settings);
  const changes: string[] = [];
  const changedProfiles = new Set<string>();
  const name = managerName(config);
  if (name !== managerName(old.config)) changes.push(`Rename ${managerName(old.config)} to ${name}`);
  if (!!config.managerPeers !== !!old.config.managerPeers) {
    changes.push(`${config.managerPeers ? "Allow" : "Stop"} messages between ${name} and participating agents`);
    changedProfiles.add("@manager");
  }
  for (const group of ["products", "profiles"] as const) {
    for (const before of old.config[group]) {
      if (!config[group].some(p => p.key === before.key)) throw new HttpError(409, `Keep existing key ${before.key}. Remove memberships or assignments instead.`);
    }
    for (const entry of config[group]) {
      const before = old.config[group].find(p => p.key === entry.key);
      if (fingerprint(before ?? null) !== fingerprint(entry)) changes.push(`${before ? "Edit" : "Add"} ${group === "profiles" ? "agent" : "project"} ${entry.name} (${entry.key})`);
    }
  }
  const byId = new Map(store.listJobs().map(job => [job.id, job]));
  const labels = { none: "neither", owner: "me only", agents: "agents only", both: "me and agents" };
  for (const p of config.profiles) {
    const prior = old.config.profiles.find(other => other.key === p.key);
    if (prior && prior.repoPath !== p.repoPath) throw new HttpError(409, "An agent’s home cannot change. Add a new agent instead.");
    if (p.repoPath && (!prior || reconnect === p.key)) {
      const identity = checkoutIdentity(p.repoPath);
      if (prior && identity === homes[p.key]) throw new HttpError(409, "The original checkout is already connected.");
      if (prior && (p.permissions?.approve || p.permissions?.release)) throw new HttpError(409, "Remove delegated approvals and releases before reconnecting.");
      homes[p.key] = identity;
      changedProfiles.add(p.key);
      changes.push(prior
        ? `${p.name} · Trust the replacement checkout at ${p.repoPath} and its local instructions. Start fresh Pi sessions and discard pending check-ins. Jobs keep their settings.`
        : `${p.name} · Open Pi in ${p.repoPath} with its local instructions and tools`);
    }
    if (prior?.wakeOnEvents !== p.wakeOnEvents) {
      if (p.wakeOnEvents) {
        changes.push(`${p.name} · Wake Pi unattended for new responsibility updates and permitted messages`);
        if (p.repoPath) changes.push(`${p.name} · Include status alerts for unassigned agent jobs in this checkout, without changing their launcher or permissions`);
      } else if (prior) {
        changes.push(`${p.name} · ${p.wakeOnEvents === false ? "Stop event wake-ups, including Main Chat requests" : "Use the Main Chat Full Auto wake policy"}`);
      }
    }
    if (prior?.heartbeatMinutes !== p.heartbeatMinutes) changes.push(`${p.name} · ${p.heartbeatMinutes ? "Run Pi unattended every " + p.heartbeatMinutes + " minutes" : "Turn off heartbeat"}`);
    // Schedule-only edits must not interrupt Pi, revoke Main Chat follow-up, or discard deliveries.
    if (!prior || fingerprint({ ...prior, wakeOnEvents: undefined, heartbeatMinutes: undefined }) !==
      fingerprint({ ...p, wakeOnEvents: undefined, heartbeatMinutes: undefined })) changedProfiles.add(p.key);
    const before = prior?.permissions ?? noPermissions;
    const after = p.permissions ?? noPermissions;
    if (before.messages !== after.messages) changes.push(`${p.name} · Messages: ${labels[before.messages]} → ${labels[after.messages]}`);
    if (p.wakeOnEvents === undefined && !p.repoPath && config.managerPeers && (after.messages === "agents" || after.messages === "both")
      && (!old.config.managerPeers || !prior || before.messages !== after.messages || prior.wakeOnEvents !== undefined)) {
      changes.push(`${p.name} · Main Chat requests can start unattended peer check-ins in Full Auto`);
    }
    for (const right of ["approve", "release"] as const) {
      if (before[right] === after[right]) continue;
      const action = right === "approve" ? "approve runs" : "release changes";
      const names = config.jobs.filter(j => j.profile === p.key).map(j => `${byId.get(j.jobId)?.name ?? "Job"} (#${j.jobId})`);
      const scope = names.length ? names.join(", ") : "future job assignments";
      changes.push(`${p.name} (${p.key}) · ${after[right] ? "Allow" : "Do not allow"} this agent to ${action} without asking on ${scope}`);
    }
  }
  const jobs = new Set([...old.config.jobs, ...config.jobs].map(j => j.jobId));
  const inputs = [];
  for (const id of jobs) {
    const job = byId.get(id);
    const before = jobProfile(old, id);
    const after = jobProfile({ config, version: 0, homes }, id);
    if (!job || job.kind !== "agent") throw new HttpError(409, `Choose an existing agent job instead of #${id}`);
    if (after?.repoPath && job.repoPath !== after.repoPath) throw new HttpError(409, `${job.name} is outside ${after.profileName}’s repository.`);
    if (before?.scope === after?.scope) {
      // No pause for permission-only edits. Don't approve an expansion against a stale job preview.
      if (after && ((after.permissions?.approve && !before?.permissions?.approve) || (after.permissions?.release && !before?.permissions?.release))) {
        inputs.push([job.id, job.updatedAt, job.name, job.repoPath, job.baseRef, launcherFor(job, settings),
          job.prompt, job.autoRelease, job.releaseInstructions, job.checkCommand, job.verifyCommand]);
      }
      continue;
    }
    if (before) changedProfiles.add(before.profile);
    if (after && (before || after.permissions?.approve || after.permissions?.release)) changedProfiles.add(after.profile);
    if (job.enabled || store.countRuns(id, ["queued", "running", "awaiting_approval"])) {
      throw new HttpError(409, `Pause ${job.name} and finish any pending runs before changing its assignment or brief`);
    }
    const launcher = launcherFor({ ...job, profile: after }, settings);
    inputs.push([job.id, job.updatedAt, job.repoPath, launcher]);
    const rights = after?.permissions;
    const grants = [rights?.approve && "approve runs", rights?.release && "release changes"].filter(Boolean);
    changes.push(`${job.name} (#${id}): ${after ? `${after.profileName} / ${after.productName ?? "No project"}` : "unassign"} · launcher ${launcher}` +
      (grants.length ? ` · can ${grants.join(" and ")} without asking` : ""));
  }
  const revision = createHmac("sha256", previewKey)
    .update(JSON.stringify([ownerId, old.version, config, homes, inputs, settings.agents, settings.defaultAgent])).digest("hex");
  if (expected !== undefined) {
    if (typeof expected !== "string" || !safeEqual(expected, revision)) throw new HttpError(409, "Team or job changed. Preview again.");
    if (changes.length) recordTeam(store.db, config, changedProfiles, homes);
  }
  return { config, revision, changes, applied: expected !== undefined };
}
