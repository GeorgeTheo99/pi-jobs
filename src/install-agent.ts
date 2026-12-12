/** The LaunchAgent transaction for install.sh. stdout is the selected state directory. */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const home = process.env.HOME!;
const label = "com.local.pi-jobs";
const domain = `gui/${process.getuid!()}`;
const agents = join(home, "Library/LaunchAgents");
const plist = join(agents, `${label}.plist`);
const port = "8790";
const defaultPath = `${home}/.local/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;

function service(node: string, repo: string, state: string, hosts: string, path: string) {
  if (![node, repo, state].every(p => typeof p === "string" && isAbsolute(p) && !/[\0\r\n]/.test(p)) ||
      resolve(state) === "/" || resolve(state) === resolve(home) || typeof path !== "string" || !path) {
    throw new Error("Invalid LaunchAgent paths");
  }
  if (typeof hosts !== "string" || /[^A-Za-z0-9.,:\[\]-]/.test(hosts)) {
    throw new Error("PI_JOBS_ALLOWED_HOSTS may hold only host names, IPs and commas");
  }
  return {
    Label: label,
    ProgramArguments: [node, "src/main.ts"],
    WorkingDirectory: repo,
    EnvironmentVariables: { PATH: path, PI_JOBS_PORT: port, PI_JOBS_STATE_DIR: state, PI_JOBS_ALLOWED_HOSTS: hosts },
    StandardOutPath: `${state}/server.log`, StandardErrorPath: `${state}/server.log`,
    Umask: 63, KeepAlive: true, RunAtLoad: true, ThrottleInterval: 5,
  };
}

// plutil can overwrite its input unless output is explicitly routed to stdout.
function convert(format: string, input: Buffer | string) {
  return execFileSync("plutil", ["-convert", format, "-o", "-", "--", "-"], { input });
}

function read(file: string) {
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o600 || info.size > 65536) {
    throw new Error(`Unsafe LaunchAgent: ${file} (requires a private, owner-only 0600 file)`);
  }
  const bytes = readFileSync(file);
  const data: ReturnType<typeof service> = JSON.parse(convert("json", bytes).toString());
  return { bytes, data };
}

function previous() {
  if (!lstatSync(plist, { throwIfNoEntry: false })) return;
  try {
    const old = read(plist);
    const env = old.data.EnvironmentVariables;
    // Regenerate using the old identity. Unknown settings must not silently disappear.
    const expected = service(old.data.ProgramArguments[0]!, old.data.WorkingDirectory,
      env.PI_JOBS_STATE_DIR, env.PI_JOBS_ALLOWED_HOSTS, env.PATH);
    if (!isDeepStrictEqual(old.data, expected)) throw new Error("Unsupported configuration");
    return old;
  } catch {
    throw new Error(`Cannot safely recover settings from ${plist}; check ownership, mode (0600) and custom settings or restore a verified backup. Nothing replaced.`);
  }
}

function loaded() {
  const result = spawnSync("launchctl", ["print", `${domain}/${label}`], { stdio: "ignore" });
  if (result.error) throw result.error;
  return result.status === 0;
}

function stop() {
  execFileSync("launchctl", ["bootout", `${domain}/${label}`]);
  // bootout returns before the old instance is gone; bootstrap fails until it is.
  for (let i = 0; loaded(); i++) {
    if (i >= 40) throw new Error("Timed out waiting for launchctl bootout");
    execFileSync("sleep", ["0.5"]);
  }
}

function start() {
  execFileSync("launchctl", ["bootstrap", domain, plist]);
  for (let i = 0; i < 40; i++) {
    const probe = spawnSync("curl", ["-q", "--noproxy", "*", "-m", "2", "-s", "-o", "/dev/null",
      "-w", "%{http_code}", `http://127.0.0.1:${port}/api/health`], { encoding: "utf8" });
    if (probe.status === 0 && probe.stdout === "200") return;
    execFileSync("sleep", ["0.5"]);
  }
  throw new Error("pi-jobs did not become healthy; check server.log");
}

function install(node: string, repo: string) {
  const old = previous();
  const saved = old?.data.EnvironmentVariables;
  const state = process.env.PI_JOBS_STATE_DIR || saved?.PI_JOBS_STATE_DIR || join(home, ".local/state/pi-jobs");
  const hosts = process.env.PI_JOBS_ALLOWED_HOSTS ?? saved?.PI_JOBS_ALLOWED_HOSTS ?? "";
  const expected = service(node, repo, state, hosts, saved?.PATH ?? defaultPath);
  accessSync(node, constants.X_OK);
  if (!statSync(node).isFile() || !statSync(join(repo, "src/main.ts")).isFile()) throw new Error("Invalid LaunchAgent entry point");
  mkdirSync(agents, { recursive: true });
  const candidate = join(agents, `.${label}.${randomUUID()}`);
  const backup = `${candidate}.backup`;
  const privateFile = { flag: "wx", mode: 0o600 };
  let replaced = false;
  try {
    writeFileSync(candidate, convert("xml1", JSON.stringify(expected)), privateFile);
    execFileSync("plutil", ["-lint", candidate]);
    const checked = read(candidate);
    if (!isDeepStrictEqual(checked.data, expected)) throw new Error("Invalid LaunchAgent candidate");
    const running = loaded();
    if (running && !old) throw new Error("Loaded pi-jobs service has no plist; cannot recover its settings");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    if (!lstatSync(state).isDirectory()) throw new Error("Invalid state directory");
    chmodSync(state, 0o700);
    writeFileSync(backup, old?.bytes ?? checked.bytes, privateFile);
    renameSync(candidate, plist);
    replaced = true;
    let activating = false;
    try {
      if (running) stop();
      activating = true;
      start();
      renameSync(backup, `${plist}.last-good`);
    } catch (error) {
      console.error("LaunchAgent activation failed; restoring the previous installation.");
      if (old) renameSync(backup, plist);
      else rmSync(plist);
      replaced = false;
      if (activating && loaded()) stop();
      if (running && !loaded()) start();
      throw error;
    }
    return state;
  } finally {
    rmSync(candidate, { force: true });
    // Retain the recovery copy if even the rollback rename failed.
    if (!replaced) rmSync(backup, { force: true });
  }
}

try {
  console.log(install(process.argv[2]!, process.argv[3]!));
} catch (error) {
  console.error(error instanceof Error ? error.message : "LaunchAgent installation failed");
  process.exitCode = 1;
}
