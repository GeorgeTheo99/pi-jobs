import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const label = "com.local.pi-jobs";
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

function command(program: string, args: string[], input?: Buffer): string | null {
  const result = spawnSync(program, args, { input, encoding: "utf8", timeout: 3000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function checkoutRevision(dir: string, ref = "HEAD"): string | null {
  if (!existsSync(path.join(dir, ".git"))) return null;
  const revision = command("git", ["--no-lazy-fetch", "-C", dir, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  return revision && sha.test(revision) ? revision : null;
}

// Read the installed pi-shared formula's pin, never a development checkout or a remote.
function packagePin(): string | null {
  const files = process.env.PI_JOBS_MANIFEST ? [process.env.PI_JOBS_MANIFEST] :
    ["/opt/homebrew", "/usr/local"].map((prefix) => `${prefix}/opt/pi-shared/libexec/manifest.yaml`);
  try {
    const file = files.find((file) => existsSync(file));
    if (!file) return null;
    const manifest = readFileSync(file, "utf8");
    const module = /^  pi-jobs:\s*\n((?:    .*\n?)*)/m.exec(manifest)?.[1];
    return /^    ref: +["']?([\w./-]+)["']? *(?:#.*)?$/m.exec(module ?? "")?.[1] ?? null;
  } catch {
    return null;
  }
}

function absolute(file: unknown): file is string {
  return typeof file === "string" && path.isAbsolute(file) && !/[\0\r\n]/.test(file);
}

function accessible(file: unknown, kind: "node" | "repo" | "state"): boolean {
  if (!absolute(file)) return false;
  try {
    if (kind === "repo") return statSync(path.join(file, "src/main.ts")).isFile();
    if (kind === "node") {
      accessSync(file, constants.X_OK);
      return path.basename(file) === "node" && statSync(file).isFile();
    }
    accessSync(file, constants.X_OK | constants.W_OK);
    const stat = lstatSync(file);
    return stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

async function healthy(base: string): Promise<boolean> {
  try {
    const url = new URL(base);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || !/^https?:$/.test(url.protocol) || url.search || url.hash) return false;
    const res = await fetch(`${base.replace(/\/+$/, "")}/api/health`, { redirect: "error", signal: AbortSignal.timeout(4000) });
    return res.ok && (await res.json() as { ok?: boolean }).ok === true;
  } catch {
    return false;
  }
}

// Never send a remote client's token to a local port or forward credentials via a proxy.
async function runningRevision(base: string, clientFile: string): Promise<string | null> {
  if (process.env.PI_JOBS_RUN_ID || process.env.PI_JOBS_CHAT_ID) return null;
  try {
    const client = process.env.PI_JOBS_URL || process.env.PI_JOBS_TOKEN
      ? { url: process.env.PI_JOBS_URL, token: process.env.PI_JOBS_TOKEN }
      : JSON.parse(readFileSync(clientFile, "utf8"));
    if (client.url?.replace(/\/+$/, "") !== base || typeof client.token !== "string" || !client.token) return null;
    const res = await fetch(`${base}/api/doctor?revision=1`, {
      headers: { authorization: `Bearer ${client.token}` }, redirect: "error", signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const { revision } = await res.json() as { revision?: string };
    return typeof revision === "string" && sha.test(revision) ? revision : null;
  } catch {
    return null;
  }
}

export async function localDoctor(clientFile: string) {
  const checks: { name: string; ok: boolean; message: string }[] = [];
  function check(name: string, ok: boolean, failure: string) {
    checks.push({ name, ok, message: ok ? "OK" : failure });
  }
  const uid = process.getuid?.() ?? 0;
  const plist = path.join(os.homedir(), "Library/LaunchAgents", `${label}.plist`);
  const loaded = command("launchctl", ["print", `gui/${uid}/${label}`]);
  const lines = loaded?.split("\n").map((line) => line.trim()) ?? [];
  check("launchctl", lines.includes("state = running"), loaded ? "LaunchAgent is not running" : "LaunchAgent not loaded or launchctl unavailable");

  let config: {
    Label?: unknown;
    ProgramArguments?: unknown;
    Program?: unknown;
    EnvironmentVariables?: { PI_JOBS_PORT?: unknown; PI_JOBS_STATE_DIR?: unknown };
    WorkingDirectory?: unknown;
  } | null = null;
  try {
    const stat = lstatSync(plist);
    check("permissions", stat.uid === uid && (stat.mode & 0o777) === 0o600, "LaunchAgent plist must be owned by this user with mode 0600");
    if (stat.isFile() && stat.nlink === 1 && stat.size <= 65536) {
      // Both input and output are pipes: plutil never receives a writable file path.
      config = JSON.parse(command("plutil", ["-convert", "json", "-o", "-", "-"], readFileSync(plist)) ?? "null");
    }
  } catch { /* Report startup failure independently of live health. */ }
  const valid = !!config && typeof config === "object" && !Array.isArray(config);
  check("plist", valid, "Startup failure: LaunchAgent plist is missing, unreadable or not a dictionary");
  const port = config?.EnvironmentVariables?.PI_JOBS_PORT;
  const validPort = typeof port === "string" && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535;
  const cwd = config?.WorkingDirectory;
  if (config && valid) {
    const args = Array.isArray(config.ProgramArguments) ? config.ProgramArguments : [];
    const state = config.EnvironmentVariables?.PI_JOBS_STATE_DIR;
    check("label", config.Label === label, "Wrong LaunchAgent label");
    check("arguments", args.length === 2 && args[1] === "src/main.ts" && !("Program" in config), "Unexpected ProgramArguments or Program override");
    check("executable", accessible(args[0], "node"), "Node executable missing or not executable");
    check("workingDirectory", accessible(cwd, "repo"), "WorkingDirectory must contain src/main.ts");
    check("port", validPort && (!process.env.PI_JOBS_PORT || port === process.env.PI_JOBS_PORT), "Invalid or unexpected PI_JOBS_PORT");
    check("stateDirectory", accessible(state, "state") && (!process.env.PI_JOBS_STATE_DIR || state === process.env.PI_JOBS_STATE_DIR), "Expected a private, writable state directory");
    if (loaded) {
      const start = lines.indexOf("arguments = {");
      const actual = lines.slice(start + 1, lines.indexOf("}", start + 1));
      const matches = start >= 0 && validPort && absolute(state) && absolute(cwd) && absolute(args[0]) &&
        actual.length === args.length && actual.every((arg, i) => arg === args[i]) &&
        lines.includes(`path = ${plist}`) && lines.includes(`program = ${args[0]}`) && lines.includes(`working directory = ${cwd}`) &&
        lines.includes(`PI_JOBS_PORT => ${port}`) && lines.includes(`PI_JOBS_STATE_DIR => ${state}`);
      check("loadedConfig", matches, "Loaded LaunchAgent differs from startup plist");
    }
  }

  // A damaged plist need not describe the service that is still answering.
  const livePort = lines.find((line) => /^PI_JOBS_PORT => \d+$/.test(line))?.split(" => ")[1];
  const direct = `http://127.0.0.1:${Number(process.env.PI_JOBS_PORT || livePort || (validPort ? port : 8790))}`;
  const proxy = process.env.PI_JOBS_LOCAL_PROXY_URL;
  const [online, proxied] = await Promise.all([healthy(direct), proxy ? healthy(proxy) : null]);
  check("direct", online, "Direct API health probe failed");
  if (proxied !== null) check("proxy", proxied, "Local proxy health probe failed (expected loopback URL)");

  const channel = packagePin();
  const loadedDir = lines.find((line) => line.startsWith("working directory = "))?.slice("working directory = ".length);
  const dir = absolute(cwd) ? cwd : loadedDir;
  const installed = dir ? checkoutRevision(dir) : null;
  // A stable channel has no exact package pin. Compare the checkout with
  // its own release tag and the running server, not the bootstrap revision.
  let pin = channel;
  if (channel === "stable" && dir) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
      if (/^\d+\.\d+\.\d+$/.test(pkg.version)) pin = `refs/tags/v${pkg.version}`;
    } catch { /* fall through to an unresolved pin */ }
  }
  const expected = pin && (sha.test(pin) ? pin : dir ? checkoutRevision(dir, pin) : null);
  const running = online ? await runningRevision(direct, clientFile) : null;
  if (pin) check("pin", !!expected && expected === installed, expected ? "Installed revision differs from package pin" : "Cannot resolve package pin locally");
  if (installed && running) check("revision", installed === running, "Running revision differs from installed checkout");
  const revisions = { pin: pin?.replace(/^refs\/tags\//, "") ?? "unknown", expected: expected ?? "unknown", installed: installed ?? "unknown", running: running ?? "unknown" };
  return { ok: checks.every((c) => c.ok), checks, revisions };
}
