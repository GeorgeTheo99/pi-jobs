#!/usr/bin/env node
// pi-jobs CLI: bootstraps API tokens in the local state DB and manages jobs, watches, items, runs,
// preflight checks, and releases over the authenticated HTTP API.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { flowGuide, parseJobFlow } from "../shared/job-flow.ts";
import type { TeamPreview, TeamView } from "../shared/team.ts";
import type { Outcome } from "../shared/outcomes.ts";
import { flowHistory } from "./flow-history.ts";
import { RepoState } from "./changes.ts";
import { readJobFile } from "./job-file.ts";
import { loadConfig } from "./config.ts";
import { listItems, listRunView, runView } from "./items.ts";
import { resolve, type Resolution } from "./resolution.ts";
import { jobConsistencyWarnings } from "./result.ts";
import { ACTIVE_STATUSES, Store, TOKEN_PATTERN, TOKEN_RULE, type Job, type Run, type WatchRunRecord } from "./store.ts";
import type { DoctorReport, JobPreflightResult } from "./runner.ts";
import type { HandoffView } from "./handoff.ts";
import type { WatchResult } from "./watch.ts";
import type { workspaceView } from "./workspace.ts";

/** Where Pi's pi-jobs tools (and this CLI) look for their server URL and token. */
export const CLIENT_CONFIG = path.join(os.homedir(), ".config", "pi-jobs", "client.json");

const USAGE = `Usage:
  pi-jobs version [--json]                        Installed and running local server versions
  pi-jobs update [--check] [--json]               Check or install the latest compatible stable server release
  pi-jobs doctor [--json]                         Check server health, agents, jobs & failing items
  pi-jobs doctor --local [--json]                 Check local LaunchAgent, API, optional proxy and revisions
  pi-jobs verify                                  Read-only check: LaunchAgent loaded and /api/health answers

  pi-jobs jobs [--json]                           List all jobs with schedule/watch status and warnings
  pi-jobs jobs export [<id>...] [--file <path>]   Export portable JSON (all by default; creates a new private file)
  pi-jobs jobs bulk --file <path> [--update-existing] [--revision <preview revision>]
                                                  Preview import or edit/run/archive/delete. Review before applying.
  pi-jobs team export                             Export portable team configuration JSON
  pi-jobs team import --file <path> [--revision <preview>] [--json]
                                                  Preview or apply team configuration (YAML or JSON)
  pi-jobs team open [project-key] <profile-key> <topic> [--json]
                                                  Open a scoped Pi session (use sessions focus|resume <handoffId>)
  pi-jobs sessions                                List Pi sessions and their linked handoff IDs
  pi-jobs sessions focus|resume <handoffId>        Focus a live session or reopen an ended one
  pi-jobs sessions return <handoffId...>           Release item holds without stopping Pi
  pi-jobs settings [--file <patch.json>]          Inspect non-secret settings or change selected defaults
  pi-jobs job get <id> [--json]                   Show a job's full settings and recent watch checks
  pi-jobs job flow <id>                         Inspect guidance and reported traffic (JSON)
  pi-jobs job create --json '<obj>' | --file <f> [--check-watch] [--run] [--json]
  pi-jobs job update <id> [flags] [--json]        Update job fields (--description, --folder, --check-command, --release-instructions,
                                                  --setup-command, --check-timeout, --watch-command, --prompt, --flow-file, --review-workspace,
                                                  --verify-command, --schedule, --timeout, --retries, --agent,
                                                  --auto-release true|false, --auto-reverify true|false,
                                                  --approve-runs true|false,
                                                  --enable, --pause, --patch-json '<obj>')
  pi-jobs job preflight <id> [--no-watch] [--check] [--json]
                                                  Dry-run repo, baseRef, agent, shell syntax, watch & optional check
  pi-jobs job watch [<id> | --all] [--logs] [--json]
                                                  Check one job's watch (or --all), or view watch history (--logs)
  pi-jobs job run <id> [--payload '<str>'] [--allow-empty-payload] [--agent '<agent>'] [--wait] [--json]

  pi-jobs workspace get <jobId>                  Settings, reports and findings; excludes private notes and memory text
  pi-jobs workspace update <jobId> --file <patch.json> --revision <revision>
  pi-jobs workspace clone <jobId> --name <name> --revision <revision>
  pi-jobs workspace pin|unpin <jobId> <runId>
  pi-jobs workspace finding <jobId> <findingId> (--file <decision.json> | --action <action> --reason '<text>' --last-run <runId> [--target <id>])
  pi-jobs workspace report <jobId> <runId>        Inspect a published report and coverage
  pi-jobs workspace run <jobId> --without-memory   One manual run without job memory

  pi-jobs outcomes [<id>] [--json]                Review tracked outcomes and linked work (read only)
  pi-jobs items [--waiting] [--job <id>] [--limit <n>] [--json]
  pi-jobs item get <runId> [--json]
  pi-jobs item report <itemId> <sessionId> '<progress>' [--json]
  pi-jobs item resolve <itemId> <sessionId> '<outcome and evidence>' [--json]
  pi-jobs item batch <runId...> [--note '<text>'] [--agent '<agent>'] [--wait] [--json]
  pi-jobs item split|accept <latestBatchRunId> [--json]
  pi-jobs item close <runId...> [--json]
  pi-jobs item reopen <runId...> [--json]

  pi-jobs digest [--days <n>] [--job <id>] [--watch]
                                                  What failed, what you said and how improvements went, as JSON, from this
                                                  Mac's server and Pi sessions. --job: the job proposing improvements.
                                                  --watch: one line for a watch command, or nothing without new evidence

  pi-jobs runs [--job <id>] [--limit <n>] [--json]
  pi-jobs run get <id> [--log] [--json]
  pi-jobs run wait <id> [--timeout <sec>] [--json]
  pi-jobs run approve <id> [--note '<text>'] [--agent '<agent>'] [--wait] [--json]
  pi-jobs run propose <id> [--note '<text>'] [--agent '<agent>'] [--wait] [--json]
  pi-jobs run cancel <id> [--json]
  pi-jobs run follow-up <id> '<instructions>' [--agent '<agent>'] [--ask] [--wait] [--json]
  pi-jobs run release <id> [--expected-head <sha>] [--wait] [--json]
  pi-jobs run reverify <id> [--manual] [--json]

  Agent sessions only (authority comes from the active session, never a name):
  pi-jobs agent status [--before <runId>]         Permissions, recipients, targets and assigned work
  pi-jobs agent send <@owner|@manager|key> '<message>'
  pi-jobs agent file <jobId> '<title>' ['<details>']
  pi-jobs agent inbox [--before <messageId>]
  pi-jobs agent read <messageId>                  Mark one peer message read
  pi-jobs agent review <runId>                    Review an eligible run before acting
  pi-jobs agent approve|release <runId> <review-revision>

  pi-jobs token create <name> [--set] [--client-config]
  pi-jobs token list
  pi-jobs token revoke <name>
  pi-jobs client-config <url>
  pi-jobs connect-local`;

function writeClientConfig(url: string, token: string): void {
  mkdirSync(path.dirname(CLIENT_CONFIG), { recursive: true, mode: 0o700 });
  writeFileSync(CLIENT_CONFIG, `${JSON.stringify({ url, token }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(CLIENT_CONFIG, 0o600);
  console.log(`Saved ${CLIENT_CONFIG}`);
}

/** Loopback and Tailscale hosts, where plain HTTP is acceptable; matches the Pi tools' rule. */
function isPrivateLink(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const parts = host.split(".");
  const ip = parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255) ? parts.map(Number) : null;
  return (
    host === "localhost" ||
    host === "::1" ||
    host.endsWith(".ts.net") ||
    /^fd7a:115c:a1e0:/.test(host) ||
    ip?.[0] === 127 ||
    (ip?.[0] === 100 && ip[1]! >= 64 && ip[1]! <= 127)
  );
}

/** Reads one line from stdin; on a terminal, prompts without echoing it. */
async function readSecret(prompt: string): Promise<string> {
  const tty = process.stdin.isTTY;
  const restoreEcho = () => {
    spawnSync("stty", ["echo"], { stdio: "inherit" });
    process.stderr.write("\n");
  };
  const onInterrupt = () => {
    restoreEcho();
    process.exit(130);
  };
  if (tty) {
    process.stderr.write(prompt);
    spawnSync("stty", ["-echo"], { stdio: "inherit" });
    process.once("SIGINT", onInterrupt);
  }
  try {
    const rl = createInterface({ input: process.stdin });
    for await (const line of rl) {
      rl.close();
      return line.trim();
    }
    return "";
  } finally {
    if (tty) {
      process.off("SIGINT", onInterrupt);
      restoreEcho();
    }
  }
}

/**
 * Points this machine's Pi tools at the local server. Keeps a client config that already works
 * (a loopback URL with a token this server accepts) or that points at another server.
 */
function connectLocal(store: Store, port: number): number {
  let current: { url?: unknown; token?: unknown } = {};
  if (existsSync(CLIENT_CONFIG)) {
    try {
      current = JSON.parse(readFileSync(CLIENT_CONFIG, "utf8"));
    } catch {
      // Unreadable: replace it below.
    }
  }
  const currentUrl = typeof current.url === "string" ? URL.parse(current.url) : null;
  if (currentUrl && !["127.0.0.1", "localhost", "[::1]"].includes(currentUrl.hostname)) {
    console.log(`Pi tools already use ${current.url}; leaving ${CLIENT_CONFIG} unchanged`);
    return 0;
  }
  if (currentUrl && typeof current.token === "string" && store.authenticate(current.token)) {
    console.log(`Pi tools already use this server (${CLIENT_CONFIG})`);
    return 0;
  }
  const host = os.hostname().replace(/\.local$/i, "").toLowerCase().replace(/[^\w.-]+/g, "-").slice(0, 30) || "local";
  const taken = new Set(store.listTokens().map((t) => t.name));
  let name = `${host}-pi`;
  for (let n = 2; taken.has(name); n++) name = `${host}-pi-${n}`;
  writeClientConfig(`http://127.0.0.1:${port}`, store.createToken(name).secret);
  console.log(`Pi tools now use this server with token "${name}"`);
  return 0;
}

/** Read-only readiness check used by pi-setup's doctor. Prints evidence; exits non-zero on failure. */
async function verify(port: number): Promise<number> {
  const label = "com.local.pi-jobs";
  const loaded = spawnSync("launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${label}`], { stdio: "ignore" });
  if (loaded.status !== 0) {
    console.error(`${label} is not loaded; run install.sh in the pi-jobs checkout`);
    return 1;
  }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5000) });
    const health = (await res.json()) as { ok?: boolean; apiVersion?: number; version?: string };
    if (!res.ok || health.ok !== true) throw new Error(`HTTP ${res.status}`);
    console.log(`pi-jobs ${health.version ?? "?"} is loaded and healthy on 127.0.0.1:${port} (API v${health.apiVersion})`);
    return 0;
  } catch (error) {
    console.error(`${label} is loaded but http://127.0.0.1:${port}/api/health failed: ${(error as Error).message}`);
    return 1;
  }
}

interface ApiClient {
  baseUrl: string;
  request<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", apiPath: string, body?: unknown, timeoutMs?: number): Promise<T>;
}

function resolveClientConfigPath(): string {
  return process.env.PI_JOBS_CLIENT_CONFIG?.trim() || CLIENT_CONFIG;
}

function hasApiClientConfig(): boolean {
  if (process.env.PI_JOBS_URL?.trim() && process.env.PI_JOBS_TOKEN?.trim()) return true;
  const configPath = resolveClientConfigPath();
  if (!existsSync(configPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { token?: unknown };
    return typeof parsed.token === "string" && parsed.token.trim().length > 0;
  } catch {
    return false;
  }
}

function loadApiClient(): ApiClient {
  let baseUrl = process.env.PI_JOBS_URL?.trim() || "";
  let token = process.env.PI_JOBS_TOKEN?.trim() || "";
  const configPath = resolveClientConfigPath();
  if ((!baseUrl || !token) && existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { url?: unknown; token?: unknown };
      if (!baseUrl && typeof parsed.url === "string") baseUrl = parsed.url.trim();
      if (!token && typeof parsed.token === "string") token = parsed.token.trim();
    } catch {
      // Handled below.
    }
  }
  if (!baseUrl) {
    const cfg = loadConfig();
    baseUrl = `http://127.0.0.1:${cfg.port}`;
  }
  baseUrl = baseUrl.replace(/\/+$/, "");
  if (!token) {
    throw new Error(`No API token configured. Run "pi-jobs connect-local" or "pi-jobs client-config <url>" (expected ${CLIENT_CONFIG}).`);
  }
  return {
    baseUrl,
    async request<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", apiPath: string, body?: unknown, timeoutMs = 130_000): Promise<T> {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      if (method !== "GET") headers["content-type"] = "application/json";
      const res = await fetch(`${baseUrl}${apiPath}`, {
        method,
        headers,
        body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; fields?: Record<string, string> };
      if (!res.ok) {
        const fieldDetails = data.fields ? ` (${Object.entries(data.fields).map(([k, v]) => `${k}: ${v}`).join("; ")})` : "";
        throw new Error(`${data.error ?? `HTTP ${res.status}`}${fieldDetails}`);
      }
      return data as T;
    },
  };
}

function takeFlag(args: string[], flag: string): boolean {
  const idx = args.indexOf(flag);
  if (idx === -1) return false;
  args.splice(idx, 1);
  return true;
}

function takeOption(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  if (idx + 1 >= args.length) throw new Error(`Missing value for ${flag}`);
  const value = args[idx + 1]!;
  args.splice(idx, 2);
  return value;
}

function parseBool(value: string, flag: string): boolean {
  const clean = value.trim().toLowerCase();
  if (clean === "true" || clean === "1" || clean === "yes" || clean === "on") return true;
  if (clean === "false" || clean === "0" || clean === "no" || clean === "off") return false;
  throw new Error(`${flag} expects true or false (got "${value}")`);
}

function parseId(raw: string | undefined, label: string): number {
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n < 1) throw new Error(`${label} must be a positive integer`);
  return n;
}

type ApiJob = Job & {
  effectiveAgent: string;
  nextRunAt: string | null;
  lastRun: Run | null;
  warnings?: string[];
  watchRuns?: WatchRunRecord[];
  initialRun?: Run | null;
  initialWatch?: WatchResult | null;
};

type ApiRun = Omit<Run, "summary"> & {
  summary?: string | null;
  summaryHeadline?: string | null;
  summaryVerdict?: string | null;
  verdict?: string;
  failureSummary?: string | null;
  waitReason?: string | null;
  waitingForRunId?: number | null;
  resolution?: Resolution | null;
};

interface ApiItem {
  id: number;
  jobId: number;
  state: string;
  verdict: string;
  runs: ApiRun[];
  latestWorkId: number;
  withChangesId: number | null;
  canRelease: boolean;
}

function printRunSummary(run: ApiRun): void {
  const phaseStr =
    run.phases && run.phases.length > 0
      ? `  phases: ${run.phases.map((p) => `${p.name}:${p.status}`).join(" → ")}`
      : "";
  console.log(
    `Run #${run.id} (item #${run.itemId}, job #${run.jobId}) [${run.mode}] — ${run.status}` +
      `${run.checkStatus ? ` (check: ${run.checkStatus})` : ""}${run.commits != null ? ` (${run.commits} commit${run.commits === 1 ? "" : "s"})` : ""}`,
  );
  if (phaseStr) console.log(phaseStr);
  if (run.branch) console.log(`  branch: ${run.branch}${run.headCommit ? ` @ ${run.headCommit.slice(0, 12)}` : ""}`);
  if (run.failureKind) console.log(`  failureKind: ${run.failureKind}`);
  if (run.error) console.log(`  error: ${run.error}`);
  if (run.resolution) {
    console.log(`  what happened: ${run.resolution.title}`);
    console.log(`  by itself: ${run.resolution.automatic}`);
    console.log(`  next: ${run.resolution.next}`);
    if (run.resolution.sameCause.length > 0) console.log(`  same cause: ${run.resolution.sameCause.map((other) => `run #${other.runId} (${other.jobName})`).join(", ")}`);
  }
  if (run.waitReason === "directory" || run.waitReason === "item") {
    console.log(`  waiting: for ${run.waitingForRunId ? `run #${run.waitingForRunId}` : "another run"} ${run.waitReason === "item" ? "of its item" : "in its directory"} to finish`);
  }
  if (run.stillToShip) console.log(`  stillToShip: ${run.stillToShip.replace(/\n/g, "; ")}`);
  const headline = run.summaryHeadline ?? run.summary?.split("\n").find((l) => l.trim())?.trim();
  if (headline) console.log(`  report: ${headline}`);
}

async function waitForRun(client: ApiClient, runId: number, timeoutSec = 7200, asJson = false): Promise<number> {
  const deadline = Date.now() + timeoutSec * 1000;
  let lastStatus = "";
  let lastPhase = "";
  for (;;) {
    const run = await client.request<ApiRun>("GET", `/api/runs/${runId}`);
    const currentPhase = run.phases?.at(-1);
    const phaseKey = currentPhase ? `${currentPhase.name}:${currentPhase.status}` : "";
    if (!asJson && (run.status !== lastStatus || phaseKey !== lastPhase)) {
      lastStatus = run.status;
      lastPhase = phaseKey;
      console.error(`[wait] run #${run.id}: ${run.status}${phaseKey ? ` (${phaseKey})` : ""}`);
    }
    if (!ACTIVE_STATUSES.includes(run.status)) {
      if (asJson) console.log(JSON.stringify(run, null, 2));
      else printRunSummary(run);
      return run.status === "succeeded" ? 0 : 1;
    }
    if (Date.now() >= deadline) {
      console.error(`Timed out waiting for run #${runId} after ${timeoutSec}s (still ${run.status})`);
      return 1;
    }
    await delay(2_000);
  }
}

const MAX_TEAM_FILE = 1024 * 1024;
const TEAM_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/;
const MAX_TEAM_TOPIC_LENGTH = 120;


async function readTeamConfigFile(filePath: string): Promise<Record<string, unknown>> {
  const stats = statSync(filePath);
  if (stats.isDirectory()) throw new Error(`Expected a file, got directory: ${filePath}`);
  if (stats.isFile() && stats.size > MAX_TEAM_FILE) {
    throw new Error("Use a team configuration file smaller than 1 MiB.");
  }
  const source = readFileSync(filePath, "utf8");
  if (Buffer.byteLength(source, "utf8") > MAX_TEAM_FILE) {
    throw new Error("Use a team configuration file smaller than 1 MiB.");
  }
  const { parseAllDocuments } = await import("yaml");
  let data: unknown;
  try {
    const docs = parseAllDocuments(source, {
      prettyErrors: false,
      intAsBigInt: false,
      strict: true,
      uniqueKeys: true,
      stringKeys: true,
      merge: false,
      resolveKnownTags: false,
      schema: "core",
    });
    if (docs.length !== 1) throw new Error("Expected a single document");
    const doc = docs[0]!;
    if (doc.errors.length || doc.warnings.length) throw doc.errors[0] ?? doc.warnings[0];
    data = doc.toJS({
      maxAliasCount: 0,
      onAnchor: () => {
        throw new Error("Aliases are not allowed");
      },
    });
  } catch {
    throw new Error("Invalid JSON or YAML. Check indentation, duplicate keys and aliases.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Expected a JSON or YAML team configuration object.");
  }
  return data as Record<string, unknown>;
}

async function runTeamCommand(args: string[], asJson: boolean): Promise<number> {
  const sub = args[1];
  const rest = args.slice(2);

  if (sub === "export") {
    if (rest.length > 0) throw new Error("Usage: pi-jobs team export");
    const client = loadApiClient();
    const { config } = await client.request<TeamView>("GET", "/api/team");
    console.log(JSON.stringify(config, null, 2));
    return 0;
  }

  if (sub === "import") {
    const file = takeOption(rest, "--file");
    const revision = takeOption(rest, "--revision");
    if (
      !file ||
      !file.trim() ||
      file.startsWith("--") ||
      rest.length > 0 ||
      (revision !== undefined && (!revision.trim() || revision.startsWith("-")))
    ) {
      throw new Error("Usage: pi-jobs team import --file <path> [--revision <preview>] [--json]");
    }
    const config = await readTeamConfigFile(file);
    const client = loadApiClient();
    const body = revision !== undefined ? { config, revision: revision.trim() } : { config };
    const result = await client.request<TeamPreview>("POST", "/api/team", body);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const heading = result.applied ? "Applied team configuration" : "Preview only (not applied)";
      console.log(`${heading} — revision: ${result.revision}`);
      if (result.changes.length === 0) console.log("  No changes.");
      else for (const change of result.changes) console.log(`  - ${change}`);
      if (!result.applied) {
        console.log(`Apply exact preview: pi-jobs team import --file '${file.replaceAll("'", "'\\''")}' --revision ${result.revision}`);
      }
    }
    return 0;
  }

  if (sub === "open") {
    const unknownFlag = rest.find((arg) => arg.startsWith("-"));
    if (unknownFlag) throw new Error(`Unknown option: ${unknownFlag}`);
    if (rest.length !== 2 && rest.length !== 3) {
      throw new Error("Usage: pi-jobs team open [project-key] <profile-key> <topic> [--json]");
    }
    const product = rest.length === 3 ? rest.shift()!.trim() : null;
    const [rawProfile, rawTopic] = rest as [string, string];
    const profile = rawProfile.trim();
    const topic = rawTopic.trim();
    if (product !== null && !TEAM_KEY_PATTERN.test(product)) {
      throw new Error("project-key must be a lowercase key starting with a letter (up to 48 letters, digits, - or _)");
    }
    if (!TEAM_KEY_PATTERN.test(profile)) {
      throw new Error("profile-key must be a lowercase key starting with a letter (up to 48 letters, digits, - or _)");
    }
    if (!topic || /[\x00-\x1f\x7f]/.test(rawTopic) || topic.length > MAX_TEAM_TOPIC_LENGTH) {
      throw new Error(`topic must be a single non-empty line (up to ${MAX_TEAM_TOPIC_LENGTH} characters)`);
    }
    const client = loadApiClient();
    const handoff = await client.request<HandoffView>("POST", "/api/team/open", { product, profile, topic });
    if (asJson) {
      console.log(JSON.stringify(handoff, null, 2));
    } else {
      const target = handoff.currentTarget ?? handoff.tmuxTarget;
      console.log(`Opened Pi session #${handoff.id} (${product ? product + "/" : ""}${profile}: ${topic}) [${handoff.agent}]`);
      console.log(`  tmux: ${target}${handoff.tmuxWindowName ? ` (${handoff.tmuxWindowName})` : ""}${handoff.alive ? "" : " [ended]"}`);
      if (handoff.cwd) console.log(`  cwd: ${handoff.cwd}`);
      if (handoff.attachCommand) console.log(`  attach: ${handoff.attachCommand}`);
      console.log(`  sessions: pi-jobs sessions focus ${handoff.id} | pi-jobs sessions resume ${handoff.id}`);
    }
    return 0;
  }

  throw new Error("Usage: pi-jobs team export | import --file <path> [--revision <preview>] | open [project-key] <profile-key> <topic>");
}

async function runApiCommand(argv: string[]): Promise<number> {
  const args = [...argv];
  const asJson = takeFlag(args, "--json");
  const [command, sub] = args;
  if (command === "team") return runTeamCommand(args, asJson);
  const client = loadApiClient();

  if (command === "doctor" && args.length === 1) {
    const health = await fetch(`${client.baseUrl}/api/health`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json() as Promise<{ ok: boolean; version: string; apiVersion: number }>);
    const report = await client.request<DoctorReport>("GET", "/api/doctor");
    if (asJson) {
      console.log(JSON.stringify({ serverUrl: client.baseUrl, health, ...report }, null, 2));
      return report.ok ? 0 : 1;
    }
    console.log(`Server: ${client.baseUrl} — pi-jobs ${health.version} (API v${health.apiVersion})`);
    console.log(`Default agent: ${report.defaultAgent}`);
    for (const a of report.agents) {
      console.log(`  ${a.ok ? "✓" : "✗"} agent ${a.id}: ${a.ok ? (a.executable ?? "ready") : a.error}`);
    }
    for (const j of report.jobs) {
      const state = j.enabled ? "enabled" : "paused";
      const mark = !j.ok ? "✗" : j.warnings.length > 0 ? "⚠" : "✓";
      console.log(`  ${mark} job #${j.id} "${j.name}" (${j.kind}, ${state})`);
      for (const err of j.errors) console.log(`      error: ${err}`);
      for (const warn of j.warnings) console.log(`      warning: ${warn}`);
    }
    console.log(`Inbox: ${report.waitingItems} waiting (${report.failedWaitingItems} failed)`);
    return report.ok ? 0 : 1;
  }

  if (command === "jobs" && sub === "export") {
    const rest = args.slice(2);
    const file = takeOption(rest, "--file");
    const jobIds = rest.map((id) => parseId(id, "jobId"));
    const bundle = await client.request("POST", "/api/jobs/export", jobIds.length ? { jobIds } : {});
    const json = JSON.stringify(bundle, null, 2);
    if (file !== undefined) {
      writeFileSync(file, json + "\n", { mode: 0o600, flag: "wx" });
      console.log(`Exported jobs to ${file}`);
    } else console.log(json);
    return 0;
  }

  if (command === "jobs" && sub === "bulk") {
    const rest = args.slice(2);
    const file = takeOption(rest, "--file");
    const revision = takeOption(rest, "--revision");
    const updateExisting = takeFlag(rest, "--update-existing");
    if (!file || rest.length || revision === "") throw new Error("Usage: pi-jobs jobs bulk --file PATH [--update-existing] [--revision REVISION]");
    const op = await readJobFile(readFileSync(file, "utf8"), { updateExisting, allowActions: true });
    if (op.action !== "import" && updateExisting) throw new Error("--update-existing only applies to imports.");
    const result = await client.request<{ rows: { status: string }[] }>("POST", "/api/jobs/bulk", { ...op, revision });
    console.log(JSON.stringify(result, null, 2));
    return result.rows.some((row) => row.status === "error") ? 1 : 0;
  }

  if (command === "workspace") {
    const rest = args.slice(2);
    const jobId = parseId(rest.shift(), "jobId");
    const route = `/api/jobs/${jobId}/workspace`;
    type View = ReturnType<typeof workspaceView>;
    const visible = ({ enabled, configured, archived, memory, projectMemory, projectSections, specification, revision, reports, findings }: View) =>
      ({ jobId, enabled, configured, archived, memory, projectMemory, projectSections, specification, revision, reports, findings });
    function filePatch(allowed: string[]) {
      const file = takeOption(rest, "--file");
      if (!file || rest.length) throw new Error("Supply a JSON file with --file");
      const input = JSON.parse(readFileSync(file, "utf8"));
      if (!input || typeof input !== "object" || Array.isArray(input) || !Object.keys(input).length ||
          Object.keys(input).some((key) => !allowed.includes(key))) throw new Error(`Allowed fields: ${allowed.join(", ")}`);
      return input;
    }
    let result: unknown;
    if (sub === "get" && !rest.length) {
      result = visible(await client.request<View>("GET", route));
    } else if (sub === "update" || sub === "clone") {
      const revision = takeOption(rest, "--revision");
      if (!revision) throw new Error("Review the saved workspace and provide --revision");
      if (sub === "clone") {
        const name = takeOption(rest, "--name");
        if (!name || rest.length) throw new Error("Supply the clone name with --name");
        result = await client.request("POST", route + "/clone", { revision, name });
      } else {
        const changes = filePatch(["enabled", "memory", "projectMemory", "projectSections", "specification"]);
        result = visible(await client.request<View>("PATCH", route, { revision, ...changes }));
      }
    } else if (sub === "finding") {
      const id = parseId(rest.shift(), "findingId");
      let decision: Record<string, unknown>;
      if (rest.includes("--file")) {
        decision = filePatch(["action", "reason", "targetId", "targetRevision", "lastRunId"]);
      } else {
        const action = takeOption(rest, "--action");
        const reason = takeOption(rest, "--reason");
        const lastRun = takeOption(rest, "--last-run");
        const target = takeOption(rest, "--target");
        const targetRevision = takeOption(rest, "--target-revision");
        if (!action || !reason || !lastRun || rest.length) {
          throw new Error("Supply --file <decision.json> or --action <action> --reason '<text>' --last-run <runId> [--target <id>]");
        }
        decision = {
          action,
          reason,
          lastRunId: parseId(lastRun, "lastRunId"),
          ...(target !== undefined ? { targetId: parseId(target, "targetId") } : {}),
          ...(targetRevision !== undefined ? { targetRevision } : {}),
        };
      }
      if (!Number.isSafeInteger(decision.lastRunId)) throw new Error("Include the finding’s latest reviewed lastRunId");
      result = await client.request("POST", `${route}/findings/${id}`, decision);
    } else if ((sub === "pin" || sub === "unpin" || sub === "report") && rest.length === 1) {
      const report = `${route}/reports/${parseId(rest[0], "runId")}`;
      result = sub === "report" ? await client.request("GET", report) : await client.request("POST", report + "/pin", { pinned: sub === "pin" });
    } else if (sub === "run" && rest.length === 1 && rest[0] === "--without-memory") {
      result = await client.request("POST", route + "/run", { withoutMemory: true });
    } else throw new Error("Use pi-jobs --help to check workspace commands");
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }

  if (command === "sessions") {
    if (!sub) {
      const rows = await client.request<Array<Record<string, unknown>>>("GET", "/api/handoffs?limit=200");
      console.log(JSON.stringify(rows.map(({ id, jobId, runId, itemId, sessionId, kind, agent, alive, exitCode, returnedAt, resumeBlocked, createdAt, tmuxWindowName }) =>
        ({ id, jobId, runId, itemId, sessionId, kind, agent, alive, exitCode, returnedAt, resumeBlocked, createdAt, tmuxWindowName })), null, 2));
    } else if (sub === "return" && args.length > 2) {
      const handoffIds = args.slice(2).map((id) => parseId(id, "handoffId"));
      console.log(JSON.stringify(await client.request("POST", "/api/handoffs/return", { handoffIds })));
    } else if ((sub === "resume" || sub === "focus") && args.length === 3) {
      const id = parseId(args[2], "handoffId");
      const { tmuxTarget, alive } = await client.request<{ tmuxTarget: string; alive: boolean }>("POST", `/api/handoffs/${id}/${sub}`);
      console.log(JSON.stringify({ id, tmuxTarget, alive }));
    } else throw new Error("Usage: pi-jobs sessions [focus|resume <handoffId> | return <handoffId...>]");
    return 0;
  }

  if (command === "settings") {
    const rest = args.slice(1);
    const file = takeOption(rest, "--file");
    if (rest.length) throw new Error("Usage: pi-jobs settings [--file patch.json]");
    const allowed = ["maxConcurrent", "defaultAgent", "handoffTmuxSession", "handoffTerminalUrl", "publicUrl"];
    let settings = await client.request<Record<string, unknown>>("GET", "/api/settings");
    if (file !== undefined) {
      const changes = JSON.parse(readFileSync(file, "utf8"));
      if (!changes || typeof changes !== "object" || Array.isArray(changes) || !Object.keys(changes).length || Object.keys(changes).some((key) => !allowed.includes(key))) {
        throw new Error(`Choose one or more settings: ${allowed.join(", ")}`);
      }
      settings = await client.request("PUT", "/api/settings", { ...settings, ...changes });
    }
    const { maxConcurrent, defaultAgent, handoffTmuxSession, publicUrl, handoffTerminalUrl, agents } = settings;
    console.log(JSON.stringify({ maxConcurrent, defaultAgent, handoffTmuxSession, hasPublicUrl: !!publicUrl,
      hasTerminalUrl: !!handoffTerminalUrl, agents: Object.keys(agents as object) }, null, 2));
    return 0;
  }

  if ((command === "jobs" && args.length === 1) || (command === "job" && sub === "list" && args.length === 2)) {
    const jobs = await client.request<ApiJob[]>("GET", "/api/jobs");
    if (asJson) {
      console.log(
        JSON.stringify(
          jobs.map(({ webhookToken, ...safe }) => ({ ...safe, webhookEnabled: webhookToken !== null })),
          null,
          2,
        ),
      );
      return 0;
    }
    for (const j of jobs) {
      const state = j.enabled ? "enabled" : "paused";
      const folder = j.folder ? `[${j.folder}] ` : "";
      const watch = j.watchCommand ? (j.watchError ? `WATCH FAIL: ${j.watchError}` : "watch ok") : j.schedule ?? "manual";
      const last = j.lastRun ? `last #${j.lastRun.id} ${j.lastRun.status}` : "never run";
      console.log(`#${j.id}\t${folder}${j.name}\t[${j.kind}, ${state}]\t${watch}\t(${last})`);
      for (const w of j.warnings ?? []) console.log(`  ⚠ ${w}`);
    }
    return 0;
  }

  if (command === "watches") {
    const results = await client.request<{ jobId: number; started: number; error: string | null }[]>("POST", "/api/watches/check");
    if (asJson) console.log(JSON.stringify(results, null, 2));
    else {
      for (const r of results) {
        console.log(`job #${r.jobId}: ${r.error ? `FAILED — ${r.error}` : `ok (${r.started} started)`}`);
      }
    }
    return results.some((r) => r.error !== null) ? 1 : 0;
  }

  if (command === "job") {
    if (sub === "flow" && args.length === 3) {
      const id = parseId(args[2], "jobId");
      console.log(JSON.stringify(await client.request("GET", `/api/jobs/${id}/flow`), null, 2));
      return 0;
    }
    if ((sub === "get" || sub === "show") && args.length === 3) {
      const id = parseId(args[2], "jobId");
      const job = await client.request<ApiJob>("GET", `/api/jobs/${id}`);
      if (asJson) {
        const { webhookToken: _tok, ...safe } = job;
        console.log(JSON.stringify({ ...safe, webhookEnabled: job.webhookToken !== null }, null, 2));
      } else {
        console.log(`Job #${job.id}: ${job.name} (${job.kind}, ${job.enabled ? "enabled" : "paused"})`);
        if (job.description) console.log(`  description: ${job.description}`);
        if (job.folder) console.log(`  folder: ${job.folder}`);
        console.log(`  path: ${job.repoPath}${job.kind === "agent" ? ` @ ${job.baseRef}` : ""}`);
        if (job.kind === "agent") console.log(`  agent: ${job.effectiveAgent}${job.agent === null ? " (default)" : ""}`);
        if (job.schedule) console.log(`  schedule: ${job.schedule} (next: ${job.nextRunAt ?? "none"})`);
        if (job.flow) console.log(`  flow: ${job.flow.steps.length} step${job.flow.steps.length === 1 ? "" : "s"} (${job.flow.steps.map((s) => s.id).join(", ")})`);
        if (job.setupCommand) console.log(`  setupCommand: ${job.setupCommand}`);
        if (job.checkCommand) console.log(`  checkCommand: ${job.checkCommand}${job.checkTimeoutMinutes ? ` (timeout ${job.checkTimeoutMinutes}m)` : ""}`);
        if (job.watchCommand) console.log(`  watchCommand: [set] ${job.watchError ? `ERROR: ${job.watchError}` : `last checked ${job.watchCheckedAt ?? "never"}`}`);
        if (job.releaseInstructions) console.log(`  releaseInstructions: ${job.releaseInstructions}`);
        if (job.verifyCommand) console.log(`  verifyCommand: ${job.verifyCommand}`);
        for (const w of job.warnings ?? []) console.log(`  ⚠ ${w}`);
      }
      return 0;
    }

    if (sub === "create") {
      const rest = args.slice(2);
      const checkWatchAfter = takeFlag(rest, "--check-watch");
      const runAfter = takeFlag(rest, "--run");
      const rawJson = takeOption(rest, "--patch-json") ?? takeOption(rest, "--body");
      const file = takeOption(rest, "--file");
      const source = file ? readFileSync(file, "utf8") : rawJson;
      if (!source || rest.length > 0) throw new Error("Usage: pi-jobs job create --body '<json>' | --file <path> [--check-watch] [--run]");
      const body = JSON.parse(source) as Record<string, unknown>;
      if (checkWatchAfter) body.checkWatchAfter = true;
      if (runAfter) body.runAfter = true;
      const created = await client.request<ApiJob>("POST", "/api/jobs", body);
      if (asJson) {
        const { webhookToken: _tok, ...safe } = created;
        console.log(JSON.stringify(safe, null, 2));
      } else {
        console.log(`Created job #${created.id} "${created.name}"`);
        if (created.initialRun) printRunSummary(created.initialRun);
        if (created.initialWatch) console.log(`Initial watch: ${created.initialWatch.runs.length} started, ${created.initialWatch.seen} seen${created.initialWatch.error ? `, error: ${created.initialWatch.error}` : ""}`);
      }
      return 0;
    }

    if (sub === "update" || sub === "edit") {
      const rest = args.slice(2);
      const id = parseId(rest.shift(), "jobId");
      const patch: Record<string, unknown> = {};
      const patchJson = takeOption(rest, "--patch-json");
      if (patchJson) Object.assign(patch, JSON.parse(patchJson) as Record<string, unknown>);
      const strOpts: [string, string][] = [
        ["--name", "name"],
        ["--description", "description"],
        ["--repo-path", "repoPath"],
        ["--base-ref", "baseRef"],
        ["--prompt", "prompt"],
        ["--command", "command"],
        ["--setup-command", "setupCommand"],
        ["--check-command", "checkCommand"],
        ["--watch-command", "watchCommand"],
        ["--release-instructions", "releaseInstructions"],
        ["--verify-command", "verifyCommand"],
      ];
      for (const [flag, key] of strOpts) {
        const val = takeOption(rest, flag);
        if (val !== undefined) patch[key] = val;
      }
      const promptFile = takeOption(rest, "--prompt-file");
      if (promptFile) patch.prompt = readFileSync(promptFile, "utf8");
      const releaseFile = takeOption(rest, "--release-instructions-file");
      if (releaseFile) patch.releaseInstructions = readFileSync(releaseFile, "utf8");
      if (takeFlag(rest, "--review-workspace")) patch.reviewWorkspace = true;
      const flowFile = takeOption(rest, "--flow-file");
      if (flowFile !== undefined) {
        patch.flow = flowFile === "none" ? null : parseJobFlow(JSON.parse(readFileSync(flowFile, "utf8")));
      }

      const agentOpt = takeOption(rest, "--agent");
      if (agentOpt !== undefined) patch.agent = agentOpt === "default" || agentOpt === "" ? null : agentOpt;
      const folderOpt = takeOption(rest, "--folder");
      if (folderOpt !== undefined) patch.folder = folderOpt === "none" || folderOpt === "" ? null : folderOpt;
      const schedOpt = takeOption(rest, "--schedule");
      if (schedOpt !== undefined) patch.schedule = schedOpt === "none" ? "" : schedOpt;
      const timeoutOpt = takeOption(rest, "--timeout");
      if (timeoutOpt !== undefined) patch.timeoutMinutes = Number(timeoutOpt);
      const checkTimeoutOpt = takeOption(rest, "--check-timeout");
      if (checkTimeoutOpt !== undefined) patch.checkTimeoutMinutes = checkTimeoutOpt === "none" || checkTimeoutOpt === "" ? null : Number(checkTimeoutOpt);
      const retriesOpt = takeOption(rest, "--retries");
      if (retriesOpt !== undefined) patch.retries = Number(retriesOpt);

      for (const [flag, key] of [
        ["--auto-release", "autoRelease"],
        ["--auto-reverify", "autoReverify"],
        ["--approve-runs", "approveRuns"],
        ["--propose-before-approval", "proposeBeforeApproval"],
        ["--push-branch", "pushBranch"],
        ["--catch-up", "catchUp"],
      ] as const) {
        const val = takeOption(rest, flag);
        if (val !== undefined) patch[key] = parseBool(val, flag);
      }
      if (takeFlag(rest, "--enable")) patch.enabled = true;
      if (takeFlag(rest, "--pause")) patch.enabled = false;
      if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
      if (Object.keys(patch).length === 0) throw new Error("Provide at least one field flag to update");

      const updated = await client.request<ApiJob>("PATCH", `/api/jobs/${id}`, patch);
      if (asJson) {
        const { webhookToken: _tok, ...safe } = updated;
        console.log(JSON.stringify(safe, null, 2));
      } else {
        console.log(`Updated job #${updated.id} "${updated.name}"`);
        for (const w of updated.warnings ?? []) console.log(`  ⚠ ${w}`);
      }
      return 0;
    }

    if (sub === "preflight") {
      const rest = args.slice(2);
      const noWatch = takeFlag(rest, "--no-watch");
      const runCheck = takeFlag(rest, "--check");
      const id = parseId(rest.shift(), "jobId");
      if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
      const result = await client.request<JobPreflightResult>(
        "POST",
        `/api/jobs/${id}/preflight`,
        { checkWatch: !noWatch, runCheck },
        runCheck ? 900_000 : 60_000,
      );
      if (asJson) console.log(JSON.stringify(result, null, 2));
      else {
        for (const step of result.steps) {
          const icon = step.status === "passed" ? "✓" : step.status === "warning" ? "⚠" : "✗";
          console.log(`${icon} [${step.name}] ${step.detail}`);
        }
      }
      return result.ok ? 0 : 1;
    }

    if (sub === "watch") {
      const rest = args.slice(2);
      const all = takeFlag(rest, "--all");
      const showLogs = takeFlag(rest, "--logs");
      if (all) {
        const results = await client.request<{ jobId: number; started: number; error: string | null }[]>("POST", "/api/watches/check");
        if (asJson) console.log(JSON.stringify(results, null, 2));
        else for (const r of results) console.log(`job #${r.jobId}: ${r.error ? `FAILED — ${r.error}` : `ok (${r.started} started)`}`);
        return results.some((r) => r.error !== null) ? 1 : 0;
      }
      const id = parseId(rest.shift(), "jobId");
      if (showLogs) {
        const history = await client.request<{ runs: WatchRunRecord[]; log?: string }>("GET", `/api/jobs/${id}/watches?log=1`);
        if (asJson) console.log(JSON.stringify(history, null, 2));
        else {
          for (const w of history.runs.slice(0, 10)) {
            console.log(`${w.checkedAt}  [${w.status}] (${w.durationMs}ms, attempt ${w.attempts}) seen=${w.seenCount} started=${w.startedCount}${w.error ? ` — ${w.error}` : ""}`);
          }
          if (history.log) console.log(`\n--- watch log ---\n${history.log.trimEnd()}`);
        }
        return 0;
      }
      const result = await client.request<WatchResult>("POST", `/api/jobs/${id}/watch`);
      if (asJson) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(
          `Watch job #${id}: ${result.runs.length} started${result.runs.length ? ` (${result.runs.map((r) => `#${r.id}`).join(", ")})` : ""}, ${result.seen} seen` +
            `${result.error ? ` — ERROR: ${result.error}` : ""}`,
        );
      }
      return result.error ? 1 : 0;
    }

    if (sub === "run") {
      const rest = args.slice(2);
      const wait = takeFlag(rest, "--wait");
      const allowEmptyPayload = takeFlag(rest, "--allow-empty-payload");
      const payloadStr = takeOption(rest, "--payload");
      const payloadFile = takeOption(rest, "--payload-file");
      const agent = takeOption(rest, "--agent");
      const waitTimeout = takeOption(rest, "--timeout");
      const id = parseId(rest.shift(), "jobId");
      if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
      const payload = payloadFile ? readFileSync(payloadFile, "utf8") : payloadStr;
      const run = await client.request<ApiRun>("POST", `/api/jobs/${id}/run`, {
        ...(payload !== undefined ? { payload } : {}),
        ...(allowEmptyPayload ? { allowEmptyPayload: true } : {}),
        ...(agent !== undefined ? { agent } : {}),
      });
      if (wait) return waitForRun(client, run.id, waitTimeout ? Number(waitTimeout) : 7200, asJson);
      if (asJson) console.log(JSON.stringify(run, null, 2));
      else printRunSummary(run);
      return 0;
    }
  }

  if (command === "outcomes") {
    if (args.length > 2) throw new Error("Usage: pi-jobs outcomes [<id>] [--json]");
    const result = await client.request<Outcome | Outcome[]>("GET", sub ? `/api/outcomes/${parseId(sub, "outcomeId")}` : "/api/outcomes");
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else {
      const rows = Array.isArray(result) ? result : [result];
      if (!rows.length) console.log("No outcomes tracked.");
      for (const row of rows) {
        console.log(`#${row.id} [${row.status}] ${row.goal}\n  Success: ${row.success}`);
        for (const schedule of row.schedules ?? []) {
          console.log(`  ${schedule.jobName} scheduled checks (newest first):`);
          for (const check of schedule.checks) console.log(`    ${check.at} run #${check.runId} ${check.status}`);
        }
        for (const item of row.items) console.log(`  Item #${item.itemId}: ${item.runId ? "run #" + item.runId + " " + item.status : "unavailable"}`);
        if (sub) for (const event of row.history) console.log(`  ${event.at} [${event.status}] ${event.note}`);
      }
    }
    return 0;
  }

  if (command === "items") {
    const rest = args.slice(1);
    const waiting = takeFlag(rest, "--waiting");
    const jobId = takeOption(rest, "--job");
    const limit = takeOption(rest, "--limit");
    if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
    const params = new URLSearchParams();
    if (waiting) params.set("waiting", "1");
    if (jobId) params.set("jobId", String(parseId(jobId, "--job")));
    if (limit) params.set("limit", String(parseId(limit, "--limit")));
    const items = await client.request<ApiItem[]>("GET", `/api/items${params.size ? `?${params}` : ""}`);
    if (asJson) {
      console.log(JSON.stringify(items, null, 2));
      return 0;
    }
    if (items.length === 0) {
      console.log(waiting ? "No items waiting for you." : "No items.");
      return 0;
    }
    for (const item of items) {
      const latest = item.runs.at(-1)!;
      const note = latest.error ?? latest.summaryHeadline ?? latest.status;
      console.log(
        `item #${item.id} (latest run #${latest.id}, job #${item.jobId}) [${item.state}${item.canRelease ? ", canRelease" : ""}] — ${note}`,
      );
    }
    return 0;
  }

  if (command === "item") {
    if ((sub === "report" || sub === "resolve") && args.length === 5) {
      const id = parseId(args[2], "itemId");
      const result = await client.request("POST", `/api/items/${id}/${sub}`, { sessionId: args[3], message: args[4] });
      console.log(asJson ? JSON.stringify(result) : sub === "resolve" ? `Closed item #${id} with a Pi report` : `Recorded Pi report on item #${id}`);
      return 0;
    }
    if ((sub === "get" || sub === "show") && args.length === 3) {
      const id = parseId(args[2], "runId");
      const item = await client.request<ApiItem>("GET", `/api/runs/${id}/item`);
      if (asJson) console.log(JSON.stringify(item, null, 2));
      else {
        console.log(`Item #${item.id} (job #${item.jobId}) — state: ${item.state}, verdict: ${item.verdict}, canRelease: ${item.canRelease}`);
        for (const r of item.runs) printRunSummary(r);
      }
      return 0;
    }
    if ((sub === "split" || sub === "accept") && args.length === 3) {
      const expectedRunId = parseId(args[2]!, "latestBatchRunId");
      const run = await client.request<ApiRun>("GET", `/api/runs/${expectedRunId}`);
      const batch = await client.request<{ id: number; outcome: string }>("POST", `/api/items/${run.itemId}/batch/${sub}`, { expectedRunId });
      console.log(asJson ? JSON.stringify(batch, null, 2) : `Batch #${batch.id}: ${batch.outcome}`);
      return 0;
    }
    if (sub === "batch") {
      const rest = args.slice(2);
      const wait = takeFlag(rest, "--wait");
      const note = takeOption(rest, "--note");
      const agent = takeOption(rest, "--agent");
      const timeoutOpt = takeOption(rest, "--timeout");
      if (rest.length < 2) {
        throw new Error("Usage: pi-jobs item batch <runId1> <runId2> [runId...] [--note '<text>'] [--agent '<agent>'] [--wait] [--json]");
      }
      const runIds = rest.map((x) => parseId(x, "runId"));
      const res = await client.request<{ run: ApiRun; primaryItemId: number; bundledItemIds: number[] }>("POST", "/api/items/batch", {
        runIds,
        ...(note ? { instructions: note } : {}),
        ...(agent !== undefined ? { agent } : {}),
      });
      if (wait) return waitForRun(client, res.run.id, timeoutOpt ? Number(timeoutOpt) : 7200, asJson);
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(
          `Combined into run #${res.run.id} on item #${res.primaryItemId} (bundled item(s): ${res.bundledItemIds.map((id) => `#${id}`).join(", ")})`,
        );
        printRunSummary(res.run);
      }
      return 0;
    }
    if ((sub === "close" || sub === "reopen") && args.length >= 3) {
      const runIds = args.slice(2).map((x) => parseId(x, "runId"));
      const value = sub === "close";
      const res = await client.request<{ changed: number[]; skipped: { runId: number; reason: string }[] }>("POST", "/api/items/closed", { runIds, value });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`${value ? "Closed" : "Reopened"}: ${res.changed.length ? res.changed.map((i) => `#${i}`).join(", ") : "none"}`);
        for (const s of res.skipped) console.log(`  skipped #${s.runId}: ${s.reason}`);
      }
      return res.skipped.length > 0 && res.changed.length === 0 ? 1 : 0;
    }
  }

  if (command === "runs") {
    const rest = args.slice(1);
    const jobId = takeOption(rest, "--job");
    const limit = takeOption(rest, "--limit");
    if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
    const params = new URLSearchParams();
    if (jobId) params.set("jobId", String(parseId(jobId, "--job")));
    if (limit) params.set("limit", String(parseId(limit, "--limit")));
    const runs = await client.request<ApiRun[]>("GET", `/api/runs${params.size ? `?${params}` : ""}`);
    if (asJson) console.log(JSON.stringify(runs, null, 2));
    else for (const r of runs) printRunSummary(r);
    return 0;
  }

  if (command === "run") {
    const rest = args.slice(2);
    if (sub === "get" || sub === "show") {
      const showLog = takeFlag(rest, "--log");
      const id = parseId(rest.shift(), "runId");
      const run = await client.request<ApiRun>("GET", `/api/runs/${id}`);
      if (asJson) {
        const log = showLog ? (await client.request<{ text: string }>("GET", `/api/runs/${id}/log?tail=65536`)).text : undefined;
        console.log(JSON.stringify({ ...run, ...(log !== undefined ? { log } : {}) }, null, 2));
      } else {
        printRunSummary(run);
        if (run.summary) console.log(`\n--- summary ---\n${run.summary}`);
        if (showLog) {
          const log = await client.request<{ text: string }>("GET", `/api/runs/${id}/log?tail=65536`);
          console.log(`\n--- log tail ---\n${log.text.trimEnd()}`);
        }
      }
      return 0;
    }
    if (sub === "log") {
      const tailOpt = takeOption(rest, "--tail");
      const id = parseId(rest.shift(), "runId");
      if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
      const tail = tailOpt ? parseId(tailOpt, "--tail") : 65_536;
      const log = await client.request<{ text: string; done: boolean }>("GET", `/api/runs/${id}/log?tail=${tail}`);
      if (asJson) console.log(JSON.stringify({ text: log.text, done: log.done }, null, 2));
      else process.stdout.write(log.text.endsWith("\n") || !log.text ? log.text : `${log.text}\n`);
      return 0;
    }
    if (sub === "wait") {
      const timeoutOpt = takeOption(rest, "--timeout");
      const id = parseId(rest.shift(), "runId");
      return waitForRun(client, id, timeoutOpt ? Number(timeoutOpt) : 7200, asJson);
    }
    if (sub === "approve") {
      const wait = takeFlag(rest, "--wait");
      const note = takeOption(rest, "--note");
      const agent = takeOption(rest, "--agent");
      const timeoutOpt = takeOption(rest, "--timeout");
      const id = parseId(rest.shift(), "runId");
      const run = await client.request<ApiRun>("POST", `/api/runs/${id}/approve`, {
        ...(note ? { instructions: note } : {}),
        ...(agent !== undefined ? { agent } : {}),
      });
      if (wait) return waitForRun(client, run.id, timeoutOpt ? Number(timeoutOpt) : 7200, asJson);
      if (asJson) console.log(JSON.stringify(run, null, 2));
      else printRunSummary(run);
      return 0;
    }
    if (sub === "propose") {
      const wait = takeFlag(rest, "--wait");
      const note = takeOption(rest, "--note");
      const agent = takeOption(rest, "--agent");
      const timeoutOpt = takeOption(rest, "--timeout");
      const id = parseId(rest.shift(), "runId");
      if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
      const run = await client.request<ApiRun>("POST", `/api/runs/${id}/propose`, {
        ...(note ? { instructions: note } : {}),
        ...(agent !== undefined ? { agent } : {}),
      });
      if (wait) return waitForRun(client, run.id, timeoutOpt ? Number(timeoutOpt) : 7200, asJson);
      if (asJson) console.log(JSON.stringify(run, null, 2));
      else printRunSummary(run);
      return 0;
    }
    if (sub === "cancel") {
      const id = parseId(rest.shift(), "runId");
      const run = await client.request<ApiRun>("POST", `/api/runs/${id}/cancel`, {});
      if (asJson) console.log(JSON.stringify(run, null, 2));
      else printRunSummary(run);
      return 0;
    }
    if (sub === "follow-up") {
      const wait = takeFlag(rest, "--wait");
      const ask = takeFlag(rest, "--ask");
      const agent = takeOption(rest, "--agent");
      const timeoutOpt = takeOption(rest, "--timeout");
      const id = parseId(rest.shift(), "runId");
      const instructions = rest.join(" ").trim();
      if (!instructions) throw new Error("Usage: pi-jobs run follow-up <runId> '<instructions>' [--agent '<agent>'] [--ask] [--wait]");
      const run = await client.request<ApiRun>("POST", `/api/runs/${id}/follow-up`, {
        instructions,
        mode: ask ? "ask" : "change",
        ...(agent !== undefined ? { agent } : {}),
      });
      if (wait) return waitForRun(client, run.id, timeoutOpt ? Number(timeoutOpt) : 7200, asJson);
      if (asJson) console.log(JSON.stringify(run, null, 2));
      else printRunSummary(run);
      return 0;
    }
    if (sub === "release") {
      const wait = takeFlag(rest, "--wait");
      const expectedHead = takeOption(rest, "--expected-head");
      const timeoutOpt = takeOption(rest, "--timeout");
      const id = parseId(rest.shift(), "runId");
      if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
      const run = await client.request<ApiRun>(
        "POST",
        `/api/runs/${id}/release`,
        expectedHead ? { expectedHead } : {},
      );
      if (wait) return waitForRun(client, run.id, timeoutOpt ? Number(timeoutOpt) : 7200, asJson);
      if (asJson) console.log(JSON.stringify(run, null, 2));
      else printRunSummary(run);
      return 0;
    }
    if (sub === "reverify") {
      const manual = takeFlag(rest, "--manual");
      const id = parseId(rest.shift(), "runId");
      const res = await client.request<{ run: ApiRun; stillToShip: string[]; error: string | null }>(
        "POST",
        `/api/runs/${id}/reverify`,
        manual ? { manual: true } : {},
      );
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        printRunSummary(res.run);
        if (res.error) console.log(`  reverify error: ${res.error}`);
      }
      return res.error ? 1 : 0;
    }
  }

  console.error(USAGE);
  return 2;
}

const API_COMMANDS = new Set(["doctor", "jobs", "job", "watches", "outcomes", "items", "item", "runs", "run", "sessions", "settings", "team", "workspace"]);

/** True when `argv` is strictly a read-only inspection query (safe inside unattended runs and Chat). */
export function isReadOnlyCliInvocation(argv: string[]): boolean {
  const clean = argv.filter((a) => a !== "--json");
  const [cmd, sub] = clean;
  if (cmd === "jobs") return clean.length === 1;
  if (cmd === "verify" || cmd === "doctor" || cmd === "items" || cmd === "runs") return true;
  if (cmd === "job" && sub === "list" && clean.length === 2) return true;
  if (cmd === "job" && (sub === "get" || sub === "show" || sub === "flow") && clean.length === 3) return true;
  if (cmd === "job" && sub === "watch" && clean.includes("--logs") && !clean.includes("--all")) return true;
  if (cmd === "item" && (sub === "get" || sub === "show") && clean.length === 3) return true;
  if (cmd === "run" && (sub === "get" || sub === "show" || sub === "log")) return true;
  return false;
}

/**
 * Direct read-only local state inspection used when `PI_JOBS_RUN_ID` is set (inside Chat or a run,
 * where no API bearer token is exposed and mutations are prohibited). Never reads or prints tokens.
 */
async function runLocalReadOnly(argv: string[]): Promise<number> {
  const args = [...argv];
  const asJson = takeFlag(args, "--json");
  const cfg = loadConfig();
  const dbPath = path.join(cfg.stateDir, "pi-jobs.db");
  if (!existsSync(dbPath)) throw new Error(`No pi-jobs state database at ${dbPath}`);
  const store = new Store(dbPath);
  const repos = new RepoState(store);
  try {
    const [command, sub] = args;
    const toSafeJob = (job: Job): Omit<ApiJob, "webhookToken"> & { webhookEnabled: boolean } => {
      const { webhookToken, ...rest } = job;
      const last = store.latestRuns().get(job.id) ?? null;
      return {
        ...rest,
        webhookEnabled: webhookToken !== null,
        effectiveAgent: job.kind === "command" ? "command" : (job.agent ?? job.profile?.launcher ?? store.getSettings().defaultAgent),
        nextRunAt: null,
        lastRun: last,
        warnings: jobConsistencyWarnings({
          kind: job.kind,
          prompt: job.prompt,
          watchCommand: job.watchCommand,
          webhookEnabled: webhookToken !== null,
        }),
      };
    };

    if ((command === "jobs" && args.length === 1) || (command === "job" && sub === "list" && args.length === 2)) {
      const jobs = store.listJobs().map(toSafeJob);
      if (asJson) console.log(JSON.stringify(jobs, null, 2));
      else {
        for (const j of jobs) {
          const state = j.enabled ? "enabled" : "paused";
          const folder = j.folder ? `[${j.folder}] ` : "";
          const watch = j.watchCommand ? (j.watchError ? `WATCH FAIL: ${j.watchError}` : "watch ok") : j.schedule ?? "manual";
          const last = j.lastRun ? `last #${j.lastRun.id} ${j.lastRun.status}` : "never run";
          console.log(`#${j.id}\t${folder}${j.name}\t[${j.kind}, ${state}]\t${watch}\t(${last})`);
        }
      }
      return 0;
    }

    if (command === "job" && sub === "flow" && args.length === 3) {
      const jobId = parseId(args[2], "jobId");
      const job = store.getJob(jobId);
      if (!job) throw new Error("Job not found");
      console.log(JSON.stringify(flowHistory(job, store.listRuns({ jobId, limit: 100 })), null, 2));
      return 0;
    }
    if (command === "job" && (sub === "get" || sub === "show") && args.length === 3) {
      const id = parseId(args[2], "jobId");
      const raw = store.getJob(id);
      if (!raw) throw new Error("Job not found");
      const safe = { ...toSafeJob(raw), watchRuns: store.listWatchRuns(id, 10) };
      if (asJson) console.log(JSON.stringify(safe, null, 2));
      else {
        console.log(`Job #${safe.id}: ${safe.name} (${safe.kind}, ${safe.enabled ? "enabled" : "paused"})`);
        if (safe.description) console.log(`  description: ${safe.description}`);
        if (safe.folder) console.log(`  folder: ${safe.folder}`);
        console.log(`  path: ${safe.repoPath}${safe.kind === "agent" ? ` @ ${safe.baseRef}` : ""}`);
        if (safe.kind === "agent") console.log(`  agent: ${safe.effectiveAgent}${safe.profile ? ` (${[safe.profile.profileName, safe.profile.productName].filter(Boolean).join(" / ")})` : safe.agent === null ? " (default)" : ""}`);
        if (safe.schedule) console.log(`  schedule: ${safe.schedule}`);
        if (safe.setupCommand) console.log(`  setupCommand: ${safe.setupCommand}`);
        if (safe.checkCommand) console.log(`  checkCommand: ${safe.checkCommand}`);
        if (safe.watchCommand) console.log(`  watchCommand:\n${safe.watchCommand}`);
        if (safe.releaseInstructions) console.log(`  releaseInstructions:\n${safe.releaseInstructions}`);
        if (safe.verifyCommand) console.log(`  verifyCommand: ${safe.verifyCommand}`);
        if (safe.kind === "command" && safe.command) console.log(`  command: ${safe.command}`);
        if (safe.flow) console.log(`  flow:\n${flowGuide(safe.flow)}`);
        if (safe.prompt) console.log(`  prompt:\n${safe.prompt}`);
      }
      return 0;
    }

    if (command === "job" && sub === "watch") {
      const rest = args.slice(2);
      takeFlag(rest, "--logs");
      const id = parseId(rest.shift(), "jobId");
      const runs = store.listWatchRuns(id, 25);
      const logFile = path.join(cfg.stateDir, "watches", `job-${id}.log`);
      const log = existsSync(logFile) ? readFileSync(logFile, "utf8").slice(-32_768) : "";
      if (asJson) console.log(JSON.stringify({ runs, log }, null, 2));
      else {
        for (const w of runs.slice(0, 10)) {
          console.log(`${w.checkedAt}  [${w.status}] (${w.durationMs}ms, attempt ${w.attempts}) seen=${w.seenCount} started=${w.startedCount}${w.error ? ` — ${w.error}` : ""}`);
        }
        if (log) console.log(`\n--- watch log ---\n${log.trimEnd()}`);
      }
      return 0;
    }

    if (command === "items") {
      const rest = args.slice(1);
      const waiting = takeFlag(rest, "--waiting");
      const jobIdOpt = takeOption(rest, "--job");
      const limitOpt = takeOption(rest, "--limit");
      if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
      const limit = limitOpt ? parseId(limitOpt, "--limit") : 100;
      const all = await listItems(store, repos, jobIdOpt ? parseId(jobIdOpt, "--job") : undefined);
      const filtered = waiting ? all.filter((i) => ["approval", "decision", "review", "failed"].includes(i.state)) : all.slice(0, limit);
      if (asJson) console.log(JSON.stringify(filtered, null, 2));
      else if (filtered.length === 0) console.log(waiting ? "No items waiting for you." : "No items.");
      else {
        for (const item of filtered) {
          const latest = item.runs.at(-1)!;
          const note = latest.error ?? latest.summaryHeadline ?? latest.status;
          console.log(`item #${item.id} (latest run #${latest.id}, job #${item.jobId}) [${item.state}${item.canRelease ? ", canRelease" : ""}] — ${note}`);
        }
      }
      return 0;
    }

    if (command === "item" && (sub === "get" || sub === "show") && args.length === 3) {
      const id = parseId(args[2], "runId");
      const run = store.getRun(id);
      if (!run) throw new Error("Run not found");
      const itemRuns = store.itemRuns(run.itemId);
      const merged = await repos.mergedRuns(itemRuns);
      const views = itemRuns.map((r) => ({ ...runView(r, merged.has(r.id)), resolution: resolve(store, r, itemRuns) }));
      if (asJson) console.log(JSON.stringify({ id: run.itemId, jobId: run.jobId, runs: views }, null, 2));
      else for (const v of views) printRunSummary(v);
      return 0;
    }

    if (command === "runs") {
      const rest = args.slice(1);
      const jobIdOpt = takeOption(rest, "--job");
      const limitOpt = takeOption(rest, "--limit");
      if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
      const runs = store.listRuns({
        jobId: jobIdOpt ? parseId(jobIdOpt, "--job") : undefined,
        limit: limitOpt ? parseId(limitOpt, "--limit") : undefined,
      });
      const merged = await repos.mergedRuns(runs);
      const views = runs.map((r) => listRunView(r, merged.has(r.id)));
      if (asJson) console.log(JSON.stringify(views, null, 2));
      else for (const v of views) printRunSummary(v);
      return 0;
    }

    if (command === "run" && (sub === "get" || sub === "show")) {
      const rest = args.slice(2);
      const showLog = takeFlag(rest, "--log");
      const id = parseId(rest.shift(), "runId");
      const raw = store.getRun(id);
      if (!raw) throw new Error("Run not found");
      const merged = await repos.mergedRuns([raw]);
      const view = { ...runView(raw, merged.has(raw.id)), resolution: resolve(store, raw) };
      const logFile = path.join(cfg.stateDir, "runs", `${id}.log`);
      const log = showLog && existsSync(logFile) ? readFileSync(logFile, "utf8").slice(-65_536) : undefined;
      if (asJson) console.log(JSON.stringify({ ...view, ...(log !== undefined ? { log } : {}) }, null, 2));
      else {
        printRunSummary(view);
        if (view.summary) console.log(`\n--- summary ---\n${view.summary}`);
        if (log !== undefined) console.log(`\n--- log tail ---\n${log.trimEnd()}`);
      }
      return 0;
    }

    if (command === "run" && sub === "log") {
      const rest = args.slice(2);
      const tailOpt = takeOption(rest, "--tail");
      const id = parseId(rest.shift(), "runId");
      if (rest.length > 0) throw new Error(`Unknown option(s): ${rest.join(" ")}`);
      const raw = store.getRun(id);
      if (!raw) throw new Error("Run not found");
      const tail = tailOpt ? parseId(tailOpt, "--tail") : 65_536;
      const logFile = path.join(cfg.stateDir, "runs", `${id}.log`);
      const text = existsSync(logFile) ? readFileSync(logFile, "utf8").slice(-tail) : "";
      if (asJson) console.log(JSON.stringify({ text, done: raw.status !== "queued" && raw.status !== "running" }, null, 2));
      else process.stdout.write(text.endsWith("\n") || !text ? text : `${text}\n`);
      return 0;
    }

    throw new Error("Command requires a running server API connection");
  } finally {
    store.close();
  }
}

async function agentCommand([sub, ...args]: string[]) {
  if (!(process.env.PI_JOBS_PROFILE || process.env.PI_JOBS_MANAGER) || !process.env.PI_JOBS_URL?.trim() || !process.env.PI_JOBS_TOKEN?.trim()) {
    throw new Error("Use pi-jobs agent from an active agent session.");
  }
  const client = loadApiClient();
  const path = "/api/agent";
  if (sub === "status" && !args.length) return client.request("GET", path);
  if (sub === "status" && args.length === 2 && args[0] === "--before") {
    return client.request("GET", path + `?before=${parseId(args[1], "runId")}`);
  }
  if (sub === "inbox" && !args.length) return client.request("GET", path + "/inbox");
  if (sub === "inbox" && args.length === 2 && args[0] === "--before") {
    return client.request("GET", path + `/inbox?before=${parseId(args[1], "messageId")}`);
  }
  if (sub === "read" && args.length === 1) return client.request("POST", path + "/read", { id: parseId(args[0], "messageId") });
  if (sub === "send" && args.length === 2) return client.request("POST", path + "/messages", { to: args[0], message: args[1] });
  if (sub === "file" && (args.length === 2 || args.length === 3)) {
    return client.request("POST", path + "/items", {
      jobId: parseId(args[0], "jobId"),
      title: args[1],
      ...(args[2] !== undefined ? { details: args[2] } : {}),
    });
  }
  if (sub === "review" && args.length === 1) return client.request("GET", path + `/review/${parseId(args[0], "runId")}`);
  if ((sub === "approve" || sub === "release") && args.length === 2) {
    return client.request("POST", path + `/${sub}/${parseId(args[0], "runId")}`, { revision: args[1] });
  }
  throw new Error("Usage: pi-jobs agent status [--before <id>] | inbox [--before <id>] | read <id> | send <recipient> '<message>' | file <jobId> '<title>' ['<details>'] | review <runId> | approve|release <runId> <revision>");
}

async function main(argv: string[]): Promise<number> {
  const [command, sub, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(USAGE);
    return command ? 0 : 2;
  }
  if (command === "agent") {
    try {
      console.log(JSON.stringify(await agentCommand(argv.slice(1)), null, 2));
      return 0;
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  }
  if (process.env.PI_JOBS_PROFILE && !/^\d+$/.test(process.env.PI_JOBS_RUN_ID ?? "")) {
    console.error("Use pi-jobs agent status for the actions available in this agent session.");
    return 1;
  }
  if (process.env.PI_JOBS_MANAGER && command === "team") {
    console.error("Manage agents from an interactive Pi session with a personal API token.");
    return 1;
  }
  if (process.env.PI_JOBS_MANAGER && ["token", "connect-local", "client-config", "update"].includes(command)) {
    console.error("Manage credentials and server updates outside Job Manager.");
    return 1;
  }
  if (command === "doctor" && argv.includes("--local")) {
    const args = argv.slice(1);
    const asJson = takeFlag(args, "--json");
    if (args.length !== 1 || args[0] !== "--local") {
      console.error("Usage: pi-jobs doctor --local [--json]");
      return 2;
    }
    const { localDoctor } = await import("./local-doctor.ts");
    const report = await localDoctor(resolveClientConfigPath());
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else {
      for (const check of report.checks) console.log(`${check.ok ? "✓" : "✗"} ${check.name}: ${check.message}`);
      for (const [name, revision] of Object.entries(report.revisions)) console.log(`${name}: ${revision}`);
    }
    return report.ok ? 0 : 1;
  }
  if (command === "digest") {
    const usage = "Usage: pi-jobs digest [--days <1-90>] [--job <id>] [--watch]";
    try {
      const { values } = parseArgs({ args: argv.slice(1), options: { days: { type: "string", default: "14" }, job: { type: "string" }, watch: { type: "boolean" } } });
      const days = Number(values.days);
      const jobId = values.job === undefined ? undefined : Number(values.job);
      if (!Number.isInteger(days) || days < 1 || days > 90 || (jobId !== undefined && (!Number.isSafeInteger(jobId) || jobId < 1))) throw new Error(usage);
      const { buildDigest, digestItem, formatDigest } = await import("./digest.ts");
      const digest = buildDigest(path.join(loadConfig().stateDir, "pi-jobs.db"), { days, jobId });
      const item = values.watch ? digestItem(digest) : null;
      if (!values.watch) console.log(formatDigest(digest));
      else if (item) console.log(JSON.stringify(item));
      return 0;
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  }
  const inChat = Boolean(process.env.PI_JOBS_CHAT_ID);
  if (command === "version" || command === "--version" || command === "update") {
    const args = argv.slice(1);
    const json = takeFlag(args, "--json");
    const check = command === "update" && takeFlag(args, "--check");
    if (args.length) {
      console.error("Usage: pi-jobs version [--json] | pi-jobs update [--check] [--json]");
      return 2;
    }
    try {
      if (command === "update" && (inChat || process.env.PI_JOBS_RUN_ID)) throw new Error("Server updates are not available inside jobs or chat turns");
      const { installedVersion, localVersions, resolveRelease, update, checkout } = await import("./update.ts");
      if (command !== "update") {
        const versions = await localVersions();
        console.log(json ? JSON.stringify(versions) : `pi-jobs ${versions.installed} installed · ${versions.running ?? "not"} running locally`);
      } else {
        const release = check ? resolveRelease(installedVersion()) : await update(checkout, { quiet: json });
        if (json) console.log(JSON.stringify(release));
        else if (check) console.log(`pi-jobs ${release.installed} → ${release.latest}${release.available ? " available" : " (current)"}\n${release.notes}`);
      }
      return 0;
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  }
  if (inChat && (command === "outcomes" || command === "workspace" || command === "sessions" || command === "settings" || command === "team" || (command === "jobs" && !isReadOnlyCliInvocation(argv)))) {
    console.error("Use an interactive Pi session for management, or propose a chat action card.");
    return 1;
  }
  if (inChat && (command === "token" || command === "client-config" || command === "connect-local")) {
    console.error("Token and client-config commands are not available inside Chat; propose create_token or revoke_token cards instead.");
    return 1;
  }
  if (process.env.PI_JOBS_RUN_ID && !inChat) {
    if (!isReadOnlyCliInvocation(argv)) {
      console.error("pi-jobs CLI is read-only inside an unattended run (PI_JOBS_RUN_ID is set).");
      return 1;
    }
    if (command === "verify" && !sub) return verify(loadConfig().port);
    try {
      return await runLocalReadOnly(argv);
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  }
  if (inChat && API_COMMANDS.has(command) && !hasApiClientConfig() && isReadOnlyCliInvocation(argv) && command !== "doctor") {
    try {
      return await runLocalReadOnly(argv);
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  }
  if (command === "verify" && !sub) return verify(loadConfig().port);
  if (command === "client-config" && sub && rest.length === 0) {
    const url = URL.parse(sub);
    if (!url || !/^https?:$/.test(url.protocol)) {
      console.error(`Not an http(s) URL: ${sub}`);
      return 2;
    }
    if (url.protocol === "http:" && !isPrivateLink(url.hostname)) {
      console.error(`${url.host} is neither loopback nor on the tailnet, so the token would travel unencrypted. Use https.`);
      return 2;
    }
    const token = await readSecret("pi-jobs API token: ");
    if (!TOKEN_PATTERN.test(token)) {
      console.error(TOKEN_RULE);
      return 1;
    }
    writeClientConfig(sub.replace(/\/+$/, ""), token);
    return 0;
  }
  if (API_COMMANDS.has(command)) {
    try {
      return await runApiCommand(argv);
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  }
  if (command !== "token" && command !== "connect-local") {
    console.error(USAGE);
    return 2;
  }
  const config = loadConfig();
  const store = new Store(path.join(config.stateDir, "pi-jobs.db"));
  try {
    if (command === "connect-local") return connectLocal(store, config.port);
    if (sub === "list") {
      for (const t of store.listTokens()) console.log(`${t.name}\tcreated ${t.createdAt}\tlast used ${t.lastUsedAt ?? "never"}`);
      return 0;
    }
    const name = rest.find((arg) => !arg.startsWith("--"));
    if (sub === "create" && name) {
      if (store.listTokens().some((t) => t.name === name)) {
        console.error(`A token named "${name}" exists`);
        return 1;
      }
      const chosen = rest.includes("--set") ? await readSecret("New token: ") : undefined;
      if (chosen !== undefined) {
        if (!TOKEN_PATTERN.test(chosen)) {
          console.error(TOKEN_RULE);
          return 1;
        }
        if (process.stdin.isTTY && (await readSecret("Repeat it: ")) !== chosen) {
          console.error("The tokens don't match");
          return 1;
        }
        if (store.tokenInUse(chosen)) {
          console.error("That token is already in use");
          return 1;
        }
      }
      const { secret } = store.createToken(name, chosen);
      if (rest.includes("--client-config")) writeClientConfig(`http://127.0.0.1:${config.port}`, secret);
      else if (chosen === undefined) console.log(secret);
      else console.log(`Created "${name}" with the token you chose`);
      return 0;
    }
    if (sub === "revoke" && name) {
      const token = store.listTokens().find((t) => t.name === name);
      if (!token || !store.deleteToken(token.id)) {
        console.error(`No token named "${name}"`);
        return 1;
      }
      console.log(`Revoked "${name}"`);
      return 0;
    }
    console.error(USAGE);
    return 2;
  } finally {
    store.close();
  }
}

process.exitCode = await main(process.argv.slice(2));
