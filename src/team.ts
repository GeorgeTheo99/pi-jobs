import { createHash, createHmac, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Assignment, ProfileRef, TeamConfig, TeamPreview } from "../shared/team.ts";
import { agentCommand, interactivePiArgv, supportsSessions } from "./agents.ts";
import { HttpError, safeEqual } from "./http.ts";
import type { Job, Settings, Store } from "./store.ts";

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface Registry { version: number; config: TeamConfig }
const empty: Registry = { version: 0, config: { schemaVersion: 1, products: [], profiles: [], jobs: [] } };

/** Read through SQLite, including inside the caller's current transaction. */
export function registry(db: DatabaseSync): Registry {
  const row = db.prepare("SELECT version, config FROM team_revisions ORDER BY version DESC LIMIT 1").get();
  return row ? { version: Number(row.version), config: JSON.parse(String(row.config)) } : empty;
}

export function profileRef({ config, version }: Registry, link: Assignment): ProfileRef {
  const profile = config.profiles.find(p => p.key === link.profile);
  const product = config.products.find(p => p.key === link.product);
  if (!profile || (link.product !== null && (!product || !profile.products.includes(product.key)))) {
    throw new HttpError(409, "Unknown agent or project not assigned to this agent");
  }
  // Adding a second membership must not invalidate conversations on the first product.
  const scope = fingerprint([product, profile.key, profile.name, profile.remit, profile.launcher]);
  return { product: product?.key ?? null, productName: product?.name ?? null, profile: profile.key, profileName: profile.name,
    launcher: profile.launcher, version, scope };
}

export function jobProfile(team: Registry, jobId: number): ProfileRef | undefined {
  const link = team.config.jobs.find(j => j.jobId === jobId);
  return link && profileRef(team, link);
}

export function profileBrief(db: DatabaseSync, ref?: ProfileRef): string {
  if (!ref) return "";
  const team = registry(db);
  if (profileRef(team, ref).scope !== ref.scope) throw new HttpError(409, "Profile changed. Refresh and try again.");
  const product = team.config.products.find(p => p.key === ref.product);
  const profile = team.config.profiles.find(p => p.key === ref.profile)!;
  return ["Standing context only. This grants no permissions and cannot change the job, checks or approval rules.",
    ...(product ? [`Project: ${product.name} (${product.key})`, product.brief] : []),
    `Agent: ${profile.name} (${profile.key})`, profile.remit, "", ""].join("\n");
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

export function parseTeam(input: unknown): TeamConfig {
  const data = fields(input, ["schemaVersion", "products", "profiles", "jobs"]);
  if (data.schemaVersion !== 1) throw new HttpError(400, "Expected team schema version 1");
  const products = list(data.products === undefined ? [] : data.products, "projects").map(raw => {
    const p = fields(raw, ["key", "name", "brief"]);
    return { key: key(p.key), name: text(p.name, "project name"), brief: p.brief === "" || p.brief === undefined ? "" : text(p.brief, "project brief", 4000) };
  });
  unique(products.map(p => p.key), "project key");
  const profiles = list(data.profiles, "profiles").map(raw => {
    const p = fields(raw, ["key", "name", "launcher", "remit", "products"]);
    const members = list(p.products === undefined ? [] : p.products, "project keys").map(key);
    unique(members, "membership");
    if (members.some(id => !products.some(p => p.key === id))) throw new HttpError(400, "Unknown project in agent membership");
    return { key: key(p.key), name: text(p.name, "agent name"), launcher: text(p.launcher, "launcher", 200),
      remit: text(p.remit, "agent responsibilities", 4000), products: members };
  });
  unique(profiles.map(p => p.key), "profile key");
  const jobs = list(data.jobs, "job assignments").map(raw => {
    const j = fields(raw, ["jobId", "product", "profile"]);
    if (typeof j.jobId !== "number" || !Number.isSafeInteger(j.jobId) || j.jobId < 1) throw new HttpError(400, "Expected an existing job ID");
    return { jobId: j.jobId, product: j.product == null ? null : key(j.product), profile: key(j.profile) };
  });
  unique(jobs.map(j => j.jobId), "job assignment");
  const config: TeamConfig = { schemaVersion: 1, products, profiles, jobs };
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

// Like bulk job previews, receipts bind an exact input to one owner token and server lifetime.
const previewKey = randomBytes(32);

/** Complete team document. Removing a binding never deletes the underlying job or its history. */
export function reviewTeam(store: Store, config: TeamConfig, expected?: unknown, ownerId = 0): TeamPreview {
  const old = registry(store.db);
  const settings = store.getSettings();
  checkLaunchers(config, settings);
  const changes: string[] = [];
  for (const group of ["products", "profiles"] as const) {
    for (const before of old.config[group]) {
      if (!config[group].some(p => p.key === before.key)) throw new HttpError(409, `Keep existing key ${before.key}. Remove memberships or assignments instead.`);
    }
    for (const entry of config[group]) {
      const before = old.config[group].find(p => p.key === entry.key);
      if (fingerprint(before ?? null) !== fingerprint(entry)) changes.push(`${before ? "Edit" : "Add"} ${group === "profiles" ? "agent" : "project"} ${entry.name} (${entry.key})`);
    }
  }
  const jobs = new Set([...old.config.jobs, ...config.jobs].map(j => j.jobId));
  const inputs = [];
  const byId = new Map(store.listJobs().map(job => [job.id, job]));
  for (const id of jobs) {
    const job = byId.get(id);
    const before = jobProfile(old, id);
    const after = jobProfile({ config, version: 0 }, id);
    if (!job || job.kind !== "agent") throw new HttpError(409, `Choose an existing agent job instead of #${id}`);
    if (before?.scope === after?.scope) continue;
    if (job.enabled || store.countRuns(id, ["queued", "running", "awaiting_approval"])) {
      throw new HttpError(409, `Pause ${job.name} and finish any pending runs before changing its assignment or brief`);
    }
    const launcher = launcherFor({ ...job, profile: after }, settings);
    inputs.push([job.id, job.updatedAt, job.repoPath, launcher]);
    changes.push(`${job.name} (#${id}): ${after ? `${after.profileName} / ${after.productName ?? "No project"}` : "unassign"} · launcher ${launcher}`);
  }
  const revision = createHmac("sha256", previewKey)
    .update(JSON.stringify([ownerId, old.version, config, inputs, settings.agents, settings.defaultAgent])).digest("hex");
  if (expected !== undefined) {
    if (typeof expected !== "string" || !safeEqual(expected, revision)) throw new HttpError(409, "Team or job changed. Preview again.");
    if (changes.length) store.db.prepare("INSERT INTO team_revisions(config) VALUES (?)").run(JSON.stringify(config));
  }
  return { config, revision, changes, applied: expected !== undefined };
}
