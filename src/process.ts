import { execFile, spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** Session-scoped variables that leak in when the server is started from inside an agent session. */
export const SESSION_ENV = [
  "PI_JOBS_TOKEN",
  "PI_JOBS_PROFILE",
  "PI_JOBS_WORKSPACE",
  "PI_JOBS_OUTPUT_DIR",
  "PI_JOBS_MEMORY",
  "PI_JOBS_PROJECT_MEMORY",
  "PI_JOBS_PROJECT_SECTIONS",
  "PI_JOBS_PROJECT_ROOT",
  "PI_SESSION_FILE",
  "PI_SESSION_ID",
  "PI_CODING_AGENT",
  "PI_MODEL",
  "PI_PROVIDER",
  "PI_REASONING_LEVEL",
  "PI_ANTIGRAVITY_NO_NEST",
  "PI_ANTIGRAVITY_CWD",
  "PI_ANTIGRAVITY_MODELS",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_AGENT_SDK_VERSION",
];

/** The environment without variables from an enclosing agent session. */
export function withoutSessionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !SESSION_ENV.includes(key) && !key.startsWith("ANTIGRAVITY_")));
}

/**
 * The environment for unattended runs and chats: strips enclosing session variables and defaults
 * `CI=1` and `GIT_TERMINAL_PROMPT=0` so test suites, browsers and git don't block on interactive UI.
 */
export function headlessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = withoutSessionEnv(env);
  return {
    ...base,
    CI: base.CI ?? "1",
    GIT_TERMINAL_PROMPT: base.GIT_TERMINAL_PROMPT ?? "0",
  };
}

export function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/** Whether any process is left in the group `pid` led. */
function groupAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    // EPERM: processes are there, but not ours to signal.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * SIGKILLs every process left over from a run: those that inherited its PI_JOBS_RUN_TOKEN (macOS
 * `ps -E`; platform binaries hide their environment) and those whose working directory is inside
 * the run's worktree (unless it is null: a command job's directory is shared).
 */
export async function killRunProcesses(token: string, worktree: string | null): Promise<void> {
  const pids = new Set<number>();
  const marker = `PI_JOBS_RUN_TOKEN=${token}`;
  for (const line of (await commandOutput("ps", ["-AEww", "-o", "pid=,command="])).split("\n")) {
    if (line.includes(marker)) pids.add(Number.parseInt(line, 10));
  }
  // lsof -F prints "p<pid>" then "n<cwd>" for each process.
  let pid = 0;
  for (const line of worktree === null ? [] : (await commandOutput("lsof", ["-nP", "-d", "cwd", "-Fpn"])).split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && (line.slice(1) === worktree || line.startsWith(`n${worktree}/`))) pids.add(pid);
  }
  for (const target of pids) {
    if (!target || target === process.pid) continue;
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** Stdout of a listing command, even when it exits non-zero (lsof does when some processes are unreadable). */
async function commandOutput(command: string, args: string[]): Promise<string> {
  try {
    return (await execFileP(command, args, { maxBuffer: 64 * 1024 * 1024 })).stdout;
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    if (!stdout) console.error(`${command} failed while cleaning up after a run:`, error);
    return stdout ?? "";
  }
}


/** A process pi-jobs started in its own group, and the timer that escalates its stop to SIGKILL. */
export interface ProcessHandle {
  child: ChildProcess | null;
  killTimer: NodeJS.Timeout | null;
}

/**
 * Asks a process group to stop, escalating to SIGKILL after `graceMs`. Until then `killTimer` is set,
 * which is how long `runInGroup` lets the group finish; it is cleared once the group has exited, so
 * a reused PID is never hit.
 */
export function terminate(handle: ProcessHandle, graceMs: number): void {
  const pid = handle.child?.pid;
  if (pid === undefined) return;
  signalGroup(pid, "SIGTERM");
  // One escalation at a time: an earlier one must neither fire nor end a later one's grace period.
  if (handle.killTimer) clearTimeout(handle.killTimer);
  const timer = setTimeout(() => {
    signalGroup(pid, "SIGKILL");
    if (handle.killTimer === timer) handle.killTimer = null;
  }, graceMs);
  timer.unref();
  handle.killTimer = timer;
}

export interface GroupOptions {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: StdioOptions;
  /** PI_JOBS_RUN_TOKEN in `env`: what marks the processes it leaves behind. */
  token: string;
  /** Called with the child once it is started, e.g. to read its pipes. */
  onSpawn?: (child: ChildProcess) => void;
  /** Called once when it has exited, before leftovers are reaped (to close a log file, say). */
  onExit?: () => void;
  /** Also reap processes working inside `cwd` (default); off for a shared directory, such as a command job's. */
  sweepCwd?: boolean;
}

/**
 * Runs a command in its own process group, so it and everything it starts can be signalled together.
 * Resolves with its exit code (null for a signal) once it has exited and the processes it left behind
 * (its group, anything with its token, anything working inside `cwd`) are killed. When it was told to
 * stop (`terminate`), the rest of its group first gets what is left of the grace period.
 */
export function runInGroup(handle: ProcessHandle, options: GroupOptions): Promise<number | null> {
  const { argv, cwd, env, stdio, token } = options;
  let child: ChildProcess;
  try {
    child = spawn(argv[0]!, argv.slice(1), { cwd, detached: true, stdio, env });
  } catch (error) {
    options.onExit?.();
    return Promise.reject(new Error(`Could not start ${argv[0]}: ${(error as Error).message}`));
  }
  handle.child = child;
  options.onSpawn?.(child);
  // lsof reports resolved paths (/private/tmp, not /tmp); resolve now, while the directory exists.
  const realCwd = realpathSync(cwd);
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      options.onExit?.();
      handle.child = null;
      if (handle.killTimer) clearTimeout(handle.killTimer);
      handle.killTimer = null;
      done();
    };
    // A failed spawn emits "error" (and, on some versions, "close" as well); later errors are followed by "close".
    child.on("error", (error) => {
      if (child.pid === undefined) settle(() => reject(new Error(`Could not start ${argv[0]}: ${error.message}`)));
    });
    child.once("close", (code) => {
      void (async () => {
        // A stopped command often dies at once while what it started is still cleaning up (a backup
        // tool releasing its repository lock, say): killing that now would leave the mess for the next run.
        while (handle.killTimer && groupAlive(child.pid)) await delay(50);
        settle(() => {
          // Reap anything left running: the group, plus processes started in other sessions (Pi's bash tool detaches each command).
          signalGroup(child.pid, "SIGKILL");
          void killRunProcesses(token, options.sweepCwd === false ? null : realCwd).finally(() => resolve(code));
        });
      })();
    });
  });
}
