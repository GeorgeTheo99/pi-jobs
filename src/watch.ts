import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { Run } from "./store.ts";
import { awakeTimeout } from "./awake.ts";
import { signalGroup } from "./process.ts";
import { extractFailureReason } from "./report.ts";

/** A watch command must finish within this, and its output is capped. */
export const WATCH_TIMEOUT_MS = 120_000;
const MAX_WATCH_OUTPUT = 1024 * 1024;
const MAX_WATCH_STDERR = 32 * 1024;
const MAX_ITEM_ID = 200;

/** What one check of a job's watch command did. */
export interface WatchResult {
  /** Runs started for items not seen before. */
  runs: Run[];
  /** Items printed that were already seen. */
  seen: number;
  /** Why the check failed, or why some items were left for the next check. */
  error: string | null;
  /** Attempts needed (2 when a transient first failure recovered on retry). */
  attempts?: number;
  /** Wall-clock milliseconds taken by the watch command. */
  durationMs?: number;
}

export interface WatchExecution {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error: string | null;
  attempts: number;
  durationMs: number;
}

export interface WatchRunOptions {
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

/**
 * The items a watch command printed: one JSON object a line with a string or number `id`. Blank
 * lines are skipped; anything else is an error naming the line.
 */
export function parseWatchOutput(stdout: string): { items: { id: string; payload: string }[]; error: string | null } {
  const items: { id: string; payload: string }[] = [];
  const ids = new Set<string>();
  const lines = stdout.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return { items, error: `Line ${index + 1} is not JSON` };
    }
    const id = value && typeof value === "object" && !Array.isArray(value) ? (value as { id?: unknown }).id : undefined;
    if ((typeof id !== "string" && typeof id !== "number") || String(id) === "" || String(id).length > MAX_ITEM_ID) {
      return { items, error: `Line ${index + 1} has no "id" (a string or number of up to ${MAX_ITEM_ID} characters)` };
    }
    if (ids.has(String(id))) continue;
    ids.add(String(id));
    items.push({ id: String(id), payload: JSON.stringify(value, null, 2) });
  }
  return { items, error: null };
}

interface SingleWatchAttempt {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error: string | null;
  retryable: boolean;
}

function runWatchOnce(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<SingleWatchAttempt> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, PI_JOBS_WATCH: "1" },
    });
    const stdout: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let failure: string | null = null;
    let overflowed = false;
    let killEscalation: NodeJS.Timeout | null = null;
    const stop = (reason: string, immediate = false) => {
      failure ??= reason;
      if (immediate) {
        signalGroup(child.pid, "SIGKILL");
        return;
      }
      signalGroup(child.pid, "SIGTERM");
      killEscalation = setTimeout(() => signalGroup(child.pid, "SIGKILL"), 2_000);
      killEscalation.unref();
    };
    const timer = awakeTimeout(() => stop(`The watch command took longer than ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_WATCH_OUTPUT) {
        overflowed = true;
        stop(`The watch command printed more than ${MAX_WATCH_OUTPUT / 1024} KiB`, true);
      } else {
        stdout.push(chunk);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_WATCH_STDERR) {
        stderr += chunk.toString("utf8").slice(0, MAX_WATCH_STDERR - stderr.length);
      }
    });
    child.on("error", (error) => {
      timer.clear();
      if (killEscalation) clearTimeout(killEscalation);
      resolve({
        ok: false,
        stdout: "",
        stderr,
        exitCode: null,
        error: `Could not start the watch command: ${error.message}`,
        retryable: false,
      });
    });
    child.on("close", (code) => {
      timer.clear();
      if (killEscalation) clearTimeout(killEscalation);
      signalGroup(child.pid, "SIGKILL");
      const stdoutText = Buffer.concat(stdout).toString("utf8");
      if (failure) {
        return resolve({
          ok: false,
          stdout: stdoutText,
          stderr,
          exitCode: code,
          error: failure,
          retryable: !overflowed,
        });
      }
      if (code !== 0) {
        // Extract the real root-cause line (skipping runtime footers like "Node.js v26.14.0" and stack frames).
        const detail = (extractFailureReason(stderr, 200) ?? stderr.trim().split("\n").at(-1)?.slice(0, 200)) || null;
        return resolve({
          ok: false,
          stdout: stdoutText,
          stderr,
          exitCode: code,
          error: `The watch command exited with ${code === null ? "a signal" : `code ${code}`}${detail ? `: ${detail}` : ""}`,
          retryable: code !== 126 && code !== 127,
        });
      }
      resolve({
        ok: true,
        stdout: stdoutText,
        stderr,
        exitCode: 0,
        error: null,
        retryable: false,
      });
    });
  });
}

/**
 * Runs a watch command with optional transient-failure retry, capturing bounded stderr and duration
 * so watch logs and history can diagnose failures instead of losing stack traces.
 */
export async function executeWatchCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: WatchRunOptions = {},
): Promise<WatchExecution> {
  const timeoutMs = options.timeoutMs ?? WATCH_TIMEOUT_MS;
  const maxRetries = Math.max(0, options.retries ?? 1);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 2_000);
  const started = Date.now();
  let attempts = 0;
  let last: SingleWatchAttempt | null = null;
  while (attempts <= maxRetries) {
    attempts += 1;
    last = await runWatchOnce(command, cwd, env, timeoutMs);
    if (last.ok || !last.retryable || attempts > maxRetries) break;
    if (retryDelayMs > 0) await delay(retryDelayMs);
  }
  return {
    ok: last!.ok,
    stdout: last!.stdout,
    stderr: last!.stderr,
    exitCode: last!.exitCode,
    error: last!.error,
    attempts,
    durationMs: Date.now() - started,
  };
}

/** The watch command's stdout. Rejects on non-zero exit or timeout. */
export async function runWatchCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: WatchRunOptions = {},
): Promise<string> {
  const res = await executeWatchCommand(command, cwd, env, options);
  if (!res.ok) throw new Error(res.error ?? "The watch command failed");
  return res.stdout;
}
