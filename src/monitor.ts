/** An opt-in LaunchAgent independent of the server and its job queue. */
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { localDoctor } from "./local-doctor.ts";

const label = "com.local.pi-jobs-monitor";
const home = homedir();
const domain = `gui/${process.getuid?.()}`;
const plist = join(home, "Library/LaunchAgents", `${label}.plist`);
const state = join(home, ".local/state/pi-jobs-monitor");

export function transition(previous: string | undefined, ok: boolean): string | null {
  if (ok) return previous === "failed" ? "Local checks recovered." : null;
  return previous === "failed" ? null : "Local check failed. Run pi-jobs doctor --local for details.";
}

async function check() {
  const status = join(state, "status");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  let previous;
  try { previous = readFileSync(status, "utf8"); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const report = await localDoctor(join(home, ".config/pi-jobs/client.json")).catch(() => ({ ok: false }));
  const message = transition(previous, report.ok);
  if (!message) return;
  // Only fixed text, never agent output, paths, payloads, host names or credentials.
  execFileSync("/usr/bin/osascript", ["-e", `display notification "${message}" with title "pi-jobs"`], { timeout: 5000 });
  writeFileSync(`${status}.new`, report.ok ? "healthy" : "failed", { mode: 0o600 });
  renameSync(`${status}.new`, status);
}

function install() {
  const config = {
    Label: label, ProgramArguments: [process.execPath, import.meta.filename, "check"],
    RunAtLoad: true, StartInterval: 300,
    EnvironmentVariables: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
  };
  const xml = execFileSync("plutil", ["-convert", "xml1", "-o", "-", "--", "-"], { input: JSON.stringify(config) });
  const file = `${plist}.${process.pid}`;
  writeFileSync(file, xml, { mode: 0o600, flag: "wx" });
  try {
    execFileSync("plutil", ["-lint", file]);
    // Don't silently replace an existing monitor or disrupt the server's LaunchAgent.
    linkSync(file, plist);
    try { execFileSync("launchctl", ["bootstrap", domain, plist]); }
    catch (err) { rmSync(plist); throw err; }
  } finally { rmSync(file, { force: true }); }
}

if (import.meta.main) {
  if (process.argv[2] === "install") install();
  else if (process.argv[2] === "check") await check();
  else throw new Error("Usage: node src/monitor.ts install|check");
}
