/** Dependency-free: pi-setup can run a verified copy of this file to bootstrap older installations. */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const origin = "https://github.com/GeorgeTheo99/pi-jobs.git";
const versionPattern = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
const sha = /^[0-9a-f]{40}$/;
const domain = `gui/${process.getuid?.()}`;
const label = "com.local.pi-jobs";
const plist = join(homedir(), "Library/LaunchAgents", `${label}.plist`);
const local = "http://127.0.0.1:8790";
export const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface Release {
  installed: string;
  latest: string;
  available: boolean;
  revision: string;
  notes: string;
}

type Phase = "checking" | "building" | "waiting" | "installing" | "complete" | "failed";
type Progress = (phase: Phase, message: string) => void;
type Policy = { minimum: string; api: number };
const stable: Policy = { minimum: "0.32.0", api: 1 };

export function compareVersions(left: string, right: string) {
  if (!versionPattern.test(left) || !versionPattern.test(right)) throw new Error("Expected stable X.Y.Z versions");
  const a = left.split(".").map(Number), b = right.split(".").map(Number);
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

export function releaseTags(refs: string, minimum: string) {
  const tags = new Map<string, string>();
  for (const line of refs.split("\n")) {
    const match = /^([a-f0-9]{40})\s+refs\/tags\/v([0-9.]+)(\^\{\})?$/.exec(line);
    if (!match || !versionPattern.test(match[2]!) || compareVersions(match[2]!, minimum) < 0) continue;
    if (match[3] || !tags.has(match[2]!)) tags.set(match[2]!, match[1]!);
  }
  return [...tags].sort(([a], [b]) => compareVersions(b, a));
}

function run(cwd: string, program: string, args: string[], timeout = 60_000): string {
  // A command launched from a git hook must never operate on the hook's repo.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" } as NodeJS.ProcessEnv;
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) delete env[key];
  try {
    return execFileSync(program, args, { cwd, timeout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env, maxBuffer: 4 * 1024 * 1024 }).trim();
  } catch {
    // Never surface subprocess command lines, git configuration or npm logs to the UI.
    throw new Error(`${program} ${args[0]} failed or timed out`);
  }
}

function git(cwd: string, ...args: string[]) {
  return run(cwd, "git", args);
}

export function installedVersion(dir = checkout) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (pkg.name !== "pi-jobs" || !versionPattern.test(pkg.version)) throw new Error("Invalid installed pi-jobs version");
  return String(pkg.version);
}

/** Check only canonical, stable Git tags. Never run a candidate's code to inspect compatibility. */
export function resolveRelease(installed: string, policy: Policy = stable, source = origin): Release {
  if (!Number.isSafeInteger(policy.api) || policy.api < 1 || !versionPattern.test(policy.minimum)) throw new Error("Invalid release policy");
  const tmp = mkdtempSync(join(tmpdir(), "pi-jobs-releases-"));
  try {
    const tags = releaseTags(git(tmp, "ls-remote", "--tags", source, "v*"), policy.minimum);
    git(tmp, "init", "-q", "--bare");
    for (const [version, revision] of tags) {
      if (compareVersions(version, installed) < 0) break;
      const tag = `refs/tags/v${version}`;
      git(tmp, "fetch", "-q", "--depth=1", "--no-tags", source, `${tag}:${tag}`);
      if (git(tmp, "rev-parse", `${tag}^{commit}`) !== revision) throw new Error("Release tag changed during check; retry");
      const metadata = git(tmp, "show", `${revision}:package.json`);
      let pkg;
      try { pkg = JSON.parse(metadata); } catch { continue; }
      if (pkg?.name !== "pi-jobs" || pkg.version !== version || pkg.piJobs?.apiVersion !== policy.api) continue;
      const notes = typeof pkg.piJobs.releaseNotes === "string" ? pkg.piJobs.releaseNotes.trim().slice(0, 4000) : "";
      return { installed, latest: version, available: compareVersions(version, installed) > 0, revision, notes };
    }
    throw new Error(`No compatible stable release at or above ${installed} (API v${policy.api}); refusing to downgrade`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

interface Service { dir: string; state: string; node: string; path: string; hosts: string; bytes: Buffer }

// The standalone installer (including v0.24.0) used exactly this service shape.
function agentConfig({ dir, state, node, path, hosts }: Service) {
  return {
    Label: label, ProgramArguments: [node, "src/main.ts"], WorkingDirectory: dir,
    EnvironmentVariables: { PATH: path, PI_JOBS_PORT: "8790", PI_JOBS_STATE_DIR: state, PI_JOBS_ALLOWED_HOSTS: hosts },
    StandardOutPath: `${state}/server.log`, StandardErrorPath: `${state}/server.log`,
    Umask: 63, KeepAlive: true, RunAtLoad: true, ThrottleInterval: 5,
  };
}

function service(adopting = false): Service | null {
  if (!lstatSync(plist, { throwIfNoEntry: false })) return null;
  const info = lstatSync(plist);
  if (!info.isFile() || info.size > 65536 || info.nlink !== 1 || info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o600) throw new Error("Unsafe pi-jobs LaunchAgent");
  const bytes = readFileSync(plist);
  const data = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], { input: bytes, encoding: "utf8" }));
  const env = data.EnvironmentVariables;
  const dir = data.WorkingDirectory, state = env?.PI_JOBS_STATE_DIR, node = data.ProgramArguments?.[0];
  if (data.Label !== label || data.Program || data.ProgramArguments?.length !== 2 || data.ProgramArguments[1] !== "src/main.ts" ||
      env?.PI_JOBS_PORT !== "8790" || ![dir, state, node].every((v) => typeof v === "string" && isAbsolute(v)) ||
      !lstatSync(state).isDirectory() || lstatSync(state).uid !== process.getuid!() || (lstatSync(state).mode & 0o077)) {
    throw new Error("Unsupported pi-jobs LaunchAgent or state directory");
  }
  const owner = { dir, state, node, path: env.PATH, hosts: env.PI_JOBS_ALLOWED_HOSTS, bytes };
  if (adopting && (!isDeepStrictEqual(data, agentConfig(owner)) || typeof owner.path !== "string" || !owner.path ||
      typeof owner.hosts !== "string" || /[^A-Za-z0-9.,:\[\]-]/.test(owner.hosts) || realpathSync(node) !== realpathSync(process.execPath) ||
      !lstatSync(dir).isDirectory() || !lstatSync(join(dir, "package.json")).isFile())) {
    throw new Error("Unsupported standalone pi-jobs configuration or Node executable; reconcile before adoption");
  }
  return owner;
}

function verifyLoadedService(owner: Service, adoption?: Pick<typeof standalone, "print" | "plist">) {
  const lines = (adoption ?? standalone).print().split("\n").map((s) => s.trim());
  const expected = [`path = ${adoption?.plist ?? plist}`, `working directory = ${owner.dir}`, `program = ${owner.node}`,
    `PI_JOBS_STATE_DIR => ${owner.state}`, "PI_JOBS_PORT => 8790"];
  if (adoption) {
    const args = lines.indexOf("arguments = {");
    if (args < 0 || lines[args + 1] !== owner.node || lines[args + 2] !== "src/main.ts" || lines[args + 3] !== "}") {
      throw new Error("Loaded pi-jobs arguments do not match its LaunchAgent");
    }
    expected.push("state = running", `PI_JOBS_ALLOWED_HOSTS => ${owner.hosts}`.trim(), `PATH => ${owner.path}`);
  }
  for (const line of expected) {
    if (!lines.includes(line)) throw new Error("Loaded pi-jobs service does not match its LaunchAgent");
  }
}

export function verifyCheckout(dir: string, source = origin) {
  if (!lstatSync(dir).isDirectory() || realpathSync(git(dir, "rev-parse", "--show-toplevel")) !== realpathSync(dir) ||
      git(dir, "remote", "get-url", "origin") !== source) throw new Error("Not a pi-jobs installation from the official repository");
  if (git(dir, "status", "--porcelain", "--untracked-files=all")) throw new Error("Local changes found; commit or stash them before updating");
  return git(dir, "rev-parse", "HEAD");
}

function privateJson(file: string, data: unknown) {
  replacePrivate(file, Buffer.from(JSON.stringify(data)));
}

export function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function updateStatus(state: string) {
  try {
    const saved = JSON.parse(readFileSync(join(state, "update-status.json"), "utf8"));
    if (!["failed", "complete"].includes(saved.phase) && (!alive(saved.pid) || saved.pendingUntil < Date.now())) {
      return { phase: "failed", message: "Update process stopped. Check pi-jobs doctor --local." };
    }
    return { phase: String(saved.phase), message: String(saved.message) };
  } catch { return { phase: "idle", message: null }; }
}

export async function withUpdateLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const file = join(dirname(dir), `.${dir.split("/").at(-1)}.update-lock`);
  try {
    writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch {
    throw new Error(`Another update owns ${file}. If interrupted, verify its PID is gone before removing the lock.`);
  }
  try { return await work(); } finally { rmSync(file, { force: true }); }
}

export function databaseBusy(state: string) {
  const db = new DatabaseSync(join(state, "pi-jobs.db"), { readOnly: true });
  try {
    // Older installs may not yet have the manager, or even a settings table.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get() &&
        db.prepare(`SELECT 1 FROM settings WHERE (key='jobManager' AND json_extract(value, '$.interrupted') IS NOT NULL)
          OR ((key GLOB 'agentSession:*' OR key GLOB 'agentCheckIn:*') AND json_extract(value, '$.interrupted') = 1) LIMIT 1`).get()) return true;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manager_discussions'").get() &&
        db.prepare("SELECT 1 FROM manager_discussions WHERE status='running' LIMIT 1").get()) return true;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manager_assignments'").get() &&
        db.prepare("SELECT 1 FROM manager_assignments WHERE status IN ('running','waiting') LIMIT 1").get()) return true;
    return !!db.prepare(`SELECT 1 FROM runs WHERE status IN ('queued','running')
      UNION ALL SELECT 1 FROM chat_turns WHERE status IN ('queued','running') LIMIT 1`).get();
  } finally { db.close(); }
}

export function backupDatabase(state: string) {
  const folder = join(state, "backups");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, `before-update-${Date.now()}-${randomUUID()}.db`);
  if (!lstatSync(folder).isDirectory() || lstatSync(folder).uid !== process.getuid!()) throw new Error("Unsafe backups directory");
  const db = new DatabaseSync(join(state, "pi-jobs.db"));
  try {
    db.prepare("VACUUM INTO ?").run(file);
    chmodSync(file, 0o600);
    const copy = new DatabaseSync(file, { readOnly: true });
    try {
      if (copy.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw new Error("Database backup is corrupt");
    } finally { copy.close(); }
    return file;
  } finally { db.close(); }
}

/** Only called while launchd is unloaded. Retain the failed database, including its WAL. */
export function restoreDatabase(state: string, backup: string) {
  const db = join(state, "pi-jobs.db");
  const temp = `${db}.${randomUUID()}`;
  copyFileSync(backup, temp);
  for (const suffix of ["-wal", "-shm", ""]) {
    if (existsSync(db + suffix)) renameSync(db + suffix, `${backup}.failed${suffix}`);
  }
  renameSync(temp, db);
}

async function health() {
  try {
    const res = await fetch(`${local}/api/health`, { redirect: "error", signal: AbortSignal.timeout(2000) });
    if (res.ok) return await res.json() as { ok: boolean; version: string; apiVersion: number; revision?: string; drained?: boolean };
  } catch { /* The service may be between bootout and bootstrap. */ }
  return null;
}

function loaded() {
  const result = spawnSync("/bin/launchctl", ["print", `${domain}/${label}`], { stdio: "ignore", timeout: 5000 });
  if (result.status === null) throw new Error("Cannot determine whether pi-jobs is loaded");
  return result.status === 0;
}

async function stop() {
  run(homedir(), "/bin/launchctl", ["bootout", `${domain}/${label}`]);
  for (let i = 0; i < 60; i++) {
    if (!loaded()) return;
    await sleep(500);
  }
  throw new Error("Timed out stopping pi-jobs");
}

async function start(version: string, api: number, revision: string) {
  run(homedir(), "/bin/launchctl", ["bootstrap", domain, plist]);
  for (let i = 0; i < 50; i++) {
    const h = await health();
    const legacy = compareVersions(version, stable.minimum) < 0;
    if (h?.ok && h.version === version && h.apiVersion === api && (legacy || (h.revision === revision && h.drained))) return;
    await sleep(500);
  }
  throw new Error("Expected pi-jobs version did not become healthy");
}

export async function waitForIdle(state: string, installed: string, timeout = 30 * 60_000, revision?: string) {
  const until = Date.now() + timeout;
  for (;;) {
    const current = await health();
    if (!current?.ok || current.version !== installed || current.apiVersion !== stable.api ||
        (revision && compareVersions(installed, stable.minimum) >= 0 && current.revision !== revision)) {
      throw new Error("Running service differs from this installation. Check pi-jobs doctor --local.");
    }
    // Pre-updater versions do not acknowledge drain requests. Only the one-time
    // bootstrap uses the older database-only preflight, checked again at stop.
    if (!databaseBusy(state) && (current.drained || compareVersions(installed, stable.minimum) < 0)) return;
    if (Date.now() >= until) throw new Error("Still busy after 30 minutes; no changes installed. Retry when idle.");
    await sleep(1500);
  }
}

function build(stage: string) {
  for (const cwd of [stage, join(stage, "ui")]) {
    run(cwd, "npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], 300_000);
  }
  run(join(stage, "ui"), "npm", ["run", "build"], 180_000);
  if (!existsSync(join(stage, "ui/dist/index.html"))) throw new Error("Missing built UI");
}

const launchd = { stop, start, loaded };

const standalone = {
  ...launchd, waitForIdle, plist, cli: join(homedir(), ".local/bin/pi-jobs"),
  print: () => run(homedir(), "/bin/launchctl", ["print", `${domain}/${label}`]),
  encode: (config: ReturnType<typeof agentConfig>) => execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input: JSON.stringify(config) }),
};

// Never run Git, npm, an installer or an updater in the standalone checkout.
// Even rollback may bootstrap it only if its server code matches the official
// tag and its runtime dependencies match the freshly built, locked copies.
function verifyRuntime(actual: string, trusted: string) {
  const stat = lstatSync(actual);
  if (stat.isDirectory() && lstatSync(trusted).isDirectory()) {
    const names = readdirSync(trusted).sort();
    if (isDeepStrictEqual(names, readdirSync(actual).sort())) {
      for (const name of names) verifyRuntime(join(actual, name), join(trusted, name));
      return;
    }
  } else if (stat.isFile() && lstatSync(trusted).isFile() && readFileSync(actual).equals(readFileSync(trusted))) return;
  throw new Error("Standalone pi-jobs runtime differs from the official release; cannot safely restart it");
}

function replacePrivate(file: string, bytes: Buffer) {
  const temp = `${file}.${randomUUID()}`;
  writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
  try { renameSync(temp, file); } finally { rmSync(temp, { force: true }); }
}

/** Adopt into an absent managed directory. Change only WorkingDirectory, not
 * the Node path, private state, proxy settings, client credentials or old tree. */
export async function adoptStandalone(dir: string, stage: string, owner: Service, consent: string, release: Release,
  services = standalone, source = origin) {
  const { state } = owner;
  const { cli, plist } = services;
  const drain = join(state, "update-drain.json");
  const previousCli = join(owner.dir, "bin/pi-jobs");
  function check() {
    const agent = lstatSync(plist), folder = lstatSync(state);
    if (!agent.isFile() || agent.nlink !== 1 || agent.uid !== process.getuid!() || (agent.mode & 0o777) !== 0o600 ||
        !folder.isDirectory() || folder.uid !== process.getuid!() || (folder.mode & 0o077)) throw new Error("Unsafe standalone pi-jobs configuration or state");
    if (consent !== owner.dir || lstatSync(dir, { throwIfNoEntry: false }) || !readFileSync(plist).equals(owner.bytes)) {
      throw new Error("Standalone pi-jobs adoption requires explicit approval for this installation and an empty destination");
    }
    verifyLoadedService(owner, services);
    const link = lstatSync(cli, { throwIfNoEntry: false });
    if (link && (!link.isSymbolicLink() || readlinkSync(cli) !== previousCli)) throw new Error("Refusing to replace an unrelated pi-jobs CLI");
    for (const name of ["pi-jobs.db", "pi-jobs.db-wal", "pi-jobs.db-shm", "server.log"]) {
      const file = lstatSync(join(state, name), { throwIfNoEntry: false });
      if (file ? !file.isFile() || file.nlink !== 1 || file.uid !== process.getuid!() : name === "pi-jobs.db") throw new Error("Unsafe standalone pi-jobs state");
    }
    return !!link;
  }
  check();
  const trusted = mkdtempSync(join(tmpdir(), "pi-jobs-rollback-"));
  let draining = false;
  try {
    git(trusted, "clone", "-q", "--depth=1", "--branch", `v${release.installed}`, source, ".");
    const previous = git(trusted, "rev-parse", `refs/tags/v${release.installed}^{commit}`);
    if (git(trusted, "rev-parse", "HEAD") !== previous || installedVersion(trusted) !== release.installed || compareVersions(release.latest, release.installed) < 0 ||
        compareVersions(release.latest, stable.minimum) < 0) throw new Error("Unsupported pi-jobs adoption version");
    function verifyRollback(build: string) {
      for (const name of ["package.json", "src", "bin"]) verifyRuntime(join(owner.dir, name), join(trusted, name));
      const pkg = JSON.parse(readFileSync(join(trusted, "package.json"), "utf8"));
      if (!lstatSync(join(owner.dir, "node_modules")).isDirectory()) throw new Error("Unsafe standalone dependencies");
      for (const name of Object.keys(pkg.dependencies)) verifyRuntime(join(owner.dir, "node_modules", name), join(build, "node_modules", name));
    }
    verifyRollback(stage);
    const next = { ...owner, dir };
    const candidate = services.encode(agentConfig(next));
    writeFileSync(drain, JSON.stringify({ pid: process.pid }), { flag: "wx", mode: 0o600 });
    draining = true;
    await services.waitForIdle(state, release.installed, undefined, previous);
    verifyRollback(stage);
    const hadCli = check();
    if (databaseBusy(state)) throw new Error("New work arrived. Retry when idle.");
    let backup: string | undefined;
    let moved = false, linked = false;
    const temp = `${cli}.${randomUUID()}`;
    try {
      await services.stop();
      if (databaseBusy(state)) throw new Error("New work arrived during the restart");
      backup = backupDatabase(state);
      renameSync(stage, dir);
      moved = true;
      replacePrivate(plist, candidate);
      await services.start(release.latest, stable.api, release.revision);
      verifyLoadedService(next, services);
      symlinkSync(join(dir, "bin/pi-jobs"), temp);
      renameSync(temp, cli);
      linked = true;
      replacePrivate(`${plist}.last-good`, owner.bytes);
    } catch (error) {
      if (services.loaded()) {
        if (!moved) throw error; // bootout itself failed; never stop an unknown service
        await services.stop();
      }
      if (linked) {
        if (hadCli) {
          symlinkSync(previousCli, temp);
          renameSync(temp, cli);
        } else rmSync(cli);
      }
      if (moved && backup) {
        replacePrivate(plist, owner.bytes);
        restoreDatabase(state, backup);
        renameSync(dir, stage);
      }
      verifyRollback(stage);
      if (!readFileSync(plist).equals(owner.bytes)) throw new Error("LaunchAgent changed during adoption; refusing to restart it");
      await services.start(release.installed, stable.api, previous);
      verifyLoadedService(owner, services);
      throw new Error(`Adoption failed; restored pi-jobs ${release.installed}.`, { cause: error });
    } finally { rmSync(temp, { force: true }); }
  } finally {
    if (draining) rmSync(drain, { force: true });
    rmSync(trusted, { recursive: true, force: true });
  }
}

/** Switch only after a successful build and idle handshake. Keep the original
 * checkout, branches, ignored files, service identity and client credentials. */
export async function activate(dir: string, stage: string, state: string, release: Release, api: number,
  services = launchd, source = origin) {
  const previous = verifyCheckout(dir, source);
  const branch = git(dir, "branch", "--show-current");
  const tag = `refs/tags/v${release.latest}`;
  git(dir, "fetch", "-q", "--no-tags", stage, `${tag}:${tag}`);
  if (git(dir, "rev-parse", `${tag}^{commit}`) !== release.revision) throw new Error("Staged tag changed");
  git(dir, "merge-base", "--is-ancestor", previous, release.revision);
  const swaps: { path: string; old: string; existed: boolean }[] = [];
  if (databaseBusy(state)) throw new Error("New work arrived. Retry when idle.");
  await services.stop();
  let backup: string | undefined;
  let switched = false;
  try {
    if (databaseBusy(state)) throw new Error("New work arrived during the restart");
    backup = backupDatabase(state);
    git(dir, "checkout", "-q", "--no-overwrite-ignore", "--detach", release.revision);
    switched = true;
    for (const name of ["node_modules", "ui/node_modules", "ui/dist"]) {
      const path = join(dir, name), old = join(stage, `old-${name.replaceAll("/", "-")}`);
      const existed = existsSync(path);
      if (existed) renameSync(path, old);
      swaps.push({ path, old, existed });
      renameSync(join(stage, name), path);
    }
    await services.start(release.latest, api, release.revision);
  } catch (error) {
    if (services.loaded()) await services.stop();
    if (switched) {
      git(dir, "checkout", "-q", "--no-overwrite-ignore", ...(branch ? [branch] : ["--detach", previous]));
      for (const swap of swaps.reverse()) {
        rmSync(swap.path, { recursive: true, force: true });
        if (swap.existed) renameSync(swap.old, swap.path);
      }
    }
    if (backup && switched) restoreDatabase(state, backup);
    await services.start(release.installed, api, previous);
    throw new Error(`Update failed; restored pi-jobs ${release.installed}.`, { cause: error });
  }
}

export async function localVersions() {
  const h = await health();
  return { installed: installedVersion(), running: h?.ok ? h.version : null };
}

// A detached child of the server would still be terminated by launchd's
// bootout. Submit a separate, one-shot job with no requester-controlled path.
export function submitUpdate(state: string, revision: string) {
  const owner = service();
  if (!sha.test(revision) || !owner || realpathSync(owner.dir) !== realpathSync(checkout) ||
      realpathSync(owner.state) !== realpathSync(state)) throw new Error("Not this Mac's installed pi-jobs server");
  verifyCheckout(checkout);
  const script = join(checkout, "src/update.ts");
  const binPath = [dirname(owner.node), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  const file = join(state, "update-status.json");
  privateJson(file, { pid: process.pid, phase: "checking", message: "Starting the updater…", pendingUntil: Date.now() + 30_000 });
  try {
    run(checkout, "/bin/launchctl", ["submit", "-l", `${label}.update.${randomUUID()}`, "--",
      "/usr/bin/env", `PATH=${binPath}`, `HOME=${homedir()}`, owner.node, script, "apply", revision]);
  } catch (error) {
    privateJson(file, { phase: "failed", message: "Could not start the updater." });
    throw error;
  }
}

/** Adoption is separate from setup: even an older updater must not interpret
 * explicit adoption consent as permission for an ordinary reinstall. */
export async function update(dir: string, { policy = stable, setup = false, adopt, expected, quiet = false }:
  { policy?: Policy; setup?: boolean; adopt?: string; expected?: string; quiet?: boolean } = {}) {
  if (process.platform !== "darwin" || !isAbsolute(dir)) throw new Error("Updates require a local macOS installation");
  return withUpdateLock(dir, async () => {
    const current = service(adopt !== undefined);
    const exists = !!lstatSync(dir, { throwIfNoEntry: false });
    const owns = current && exists && realpathSync(current.dir) === realpathSync(dir);
    if (!owns && !setup && !adopt) throw new Error("Not this Mac's installed pi-jobs server. Update on the server machine.");
    if (adopt !== undefined || (current && !owns)) {
      if (!current || adopt !== current.dir || exists) throw new Error("Standalone pi-jobs adoption requires --adopt <working-directory> and an absent destination");
    }
    if (current && (!setup || adopt)) verifyLoadedService(current, adopt ? standalone : undefined);
    if (!current && loaded()) throw new Error("Loaded pi-jobs service has no LaunchAgent; reconcile before setup");
    const state = owns ? current.state : null;
    const report: Progress = (phase, message) => {
      if (state) privateJson(join(state, "update-status.json"), { pid: process.pid, phase, message });
      if (!expected && !quiet) console.log(message);
    };
    const drain = state && join(state, "update-drain.json");
    let stage: string | undefined;
    try {
      report("checking", "Checking compatible stable pi-jobs releases…");
      const previous = exists ? verifyCheckout(dir) : null;
      const installed = adopt ? installedVersion(adopt) : exists ? installedVersion(dir) : "0.0.0";
      const release = resolveRelease(installed, policy);
      if (expected && expected !== release.revision) throw new Error("Release changed. Check for updates again.");
      if (!adopt && !release.available && previous !== release.revision) throw new Error("Checkout differs from the published version; refusing to replace local work");
      if (!release.available && owns && !setup) {
        const h = await health();
        if (!h?.ok || h.version !== installed || h.apiVersion !== policy.api || h.revision !== previous) {
          throw new Error("Installed and running versions differ; check pi-jobs doctor --local");
        }
        report("complete", `pi-jobs ${installed} is current.`);
        return release;
      }
      if (release.available || adopt) {
        report("building", `Building pi-jobs ${release.latest}…`);
        stage = mkdtempSync(join(dirname(dir), ".pi-jobs-stage-"));
        run(dirname(dir), "git", ["clone", "-q", "--single-branch", "--branch", `v${release.latest}`, origin, stage]);
        if (git(stage, "rev-parse", "HEAD") !== release.revision) throw new Error("Release changed before build");
        build(stage);
      }
      if (state && drain) {
        report("waiting", "Waiting for jobs and chats to finish…");
        privateJson(drain, { pid: process.pid });
        await waitForIdle(state, installed);
        verifyLoadedService(current!);
        if (verifyCheckout(dir) !== previous) throw new Error("Checkout changed during update");
      }
      report("installing", `Installing pi-jobs ${release.latest}…`);
      if (adopt && current && stage) {
        await adoptStandalone(dir, stage, current, adopt, release);
        stage = undefined;
      } else if (state && stage) {
        try {
          await activate(dir, stage, state, release, policy.api);
        } catch (error) {
          // If rollback itself failed, do not delete the last good build.
          if (existsSync(join(stage, "old-node_modules")) || existsSync(join(stage, "old-ui-dist"))) {
            const recovery = stage;
            stage = undefined;
            throw new Error(`Recovery incomplete; preserved build at ${recovery}. Check pi-jobs doctor --local.`, { cause: error });
          }
          throw error;
        }
      } else {
        if (current && databaseBusy(current.state)) throw new Error("Server is busy; retry setup when idle");
        if (stage) {
          if (exists) throw new Error("Unowned checkout already exists. Reconcile the installation before setup.");
          renameSync(stage, dir);
          stage = undefined;
        }
        if (exists) run(dir, "./install.sh", [], 600_000);
        else run(dir, "/usr/bin/env", ["PI_JOBS_SKIP_BUILD=1", "./install.sh"], 600_000);
      }
      report("complete", `pi-jobs ${release.latest} installed and healthy.`);
      return { ...release, installed: release.latest, available: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Update failed";
      report("failed", message);
      throw error;
    } finally {
      if (drain) rmSync(drain, { force: true });
      if (stage) rmSync(stage, { recursive: true, force: true });
    }
  });
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, root, minimum, api, flag, adopt, ...extra] = process.argv.slice(2);
    if (mode === "manage" || mode === "plan") {
      if (!root || !isAbsolute(root) || !minimum || !versionPattern.test(minimum) || Number(api) !== stable.api) throw new Error("Invalid pi-jobs policy");
      const policy = { minimum, api: Number(api) };
      if (mode === "manage") {
        const valid = flag === "--adopt" ? adopt && isAbsolute(adopt) : (flag === undefined || flag === "--setup") && adopt === undefined;
        if (!valid || extra.length) throw new Error("Invalid setup or adoption arguments");
        await update(root, { policy, setup: flag === "--setup", adopt });
      } else {
        const release = resolveRelease(existsSync(root) ? installedVersion(root) : "0.0.0", policy);
        console.log(`pi-jobs: ${release.installed} → ${release.latest}${release.available ? "" : " (current)"}`);
      }
    } else if (mode === "apply" && root && sha.test(root)) await update(checkout, { expected: root });
    else if (mode === "check") console.log(JSON.stringify(resolveRelease(installedVersion())));
    else throw new Error("Use pi-jobs update [--check]");
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
