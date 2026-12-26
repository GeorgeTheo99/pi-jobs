import { parseFlowReport, type FlowReport, type JobFlow } from "../shared/job-flow.ts";
import type { Verdict } from "./report.ts";

export type PhaseName = "setup" | "agent" | "checkpoint" | "check" | "verify" | "push";
export type PhaseStatus = "running" | "succeeded" | "failed" | "timed_out" | "skipped" | "canceled";

/** One recorded execution phase of a run, with exact byte offsets into `runs/<id>.log`. */
export interface RunPhase {
  name: PhaseName;
  status: PhaseStatus;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  logStart: number;
  logEnd: number | null;
  error: string | null;
}

/**
 * Why a run failed: determines whether automatic retries can help or would just burn time/tokens.
 * `auth`, `config`, `check`, `push`, and `release` never trigger an automatic from-scratch retry.
 * `transient` names passing trouble; `unknown` is anything unrecognized, retried as the job allows.
 */
export type FailureKind = "auth" | "config" | "check" | "push" | "release" | "timeout" | "transient" | "unknown";

export const NON_RETRYABLE_FAILURES: readonly FailureKind[] = ["auth", "config", "check", "push", "release"];

const AUTH_FAILURE =
  /\b(?:not logged in|please run \/login|authentication failed|invalid api key|api key (?:is )?(?:missing|expired|invalid)|oauth token .*expired|re-authenticate|run `?(?:claude|pi|codex|gh|sf|databricks) (?:auth )?login)\b/i;

/** A credential the error itself says ran out. Not looked for in output, where an agent may only be discussing one. */
const EXPIRED_CREDENTIAL = /\b(?:(?:token|credentials?|session|certificate) (?:has |have |is |are )?expired|expired (?:\w+ )?(?:token|credentials?|session|certificate))\b/i;

/** Trouble with a network or service that may be gone on the next try. */
const PASSING_TROUBLE =
  /could not resolve|failed to connect|connection (?:refused|reset|closed|timed out)|\bE(?:CONN\w+|TIMEDOUT|AI_AGAIN|HOSTUNREACH|NETUNREACH|PIPE)\b|\btimed out\b|\btimeout\b|try again|temporar(?:y|ily)|rate.?limit|too many requests|overloaded|unavailable|socket hang up|the server stopped/i;

/** The shell's own words for a program or file that isn't there (or can't be run), ending the run's error line. */
const MISSING = /: (?:command not found|No such file or directory|Permission denied)\s*$/;

export function classifyFailureKind(options: {
  output?: string | null;
  error?: string | null;
  exitCode?: number | null;
  checkFailed?: boolean;
  pushFailed?: boolean;
  release?: boolean;
  timedOut?: boolean;
  configError?: boolean;
}): FailureKind {
  if (options.release) return "release";
  if (options.checkFailed) return "check";
  if (options.pushFailed) return "push";
  if (options.configError) return "config";
  const combined = `${options.error ?? ""}\n${options.output ?? ""}`;
  if (AUTH_FAILURE.test(combined) || EXPIRED_CREDENTIAL.test(options.error ?? "")) return "auth";
  if (options.exitCode === 126 || options.exitCode === 127 || /^Could not start \S+:/.test(options.error ?? "") || MISSING.test(options.error ?? "")) {
    return "config";
  }
  if (options.timedOut) return "timeout";
  return PASSING_TROUBLE.test(options.error ?? "") ? "transient" : "unknown";
}

export type StructuredVerdict = Exclude<Verdict, "unknown"> | "answered";

/**
 * Structured sideband metadata written by an agent to `$PI_JOBS_RESULT_FILE`.
 * When present, these fields are authoritative over prose scraping.
 */
export interface StructuredRunResult {
  /** Proposed settings only. No commands, permission changes or job IDs. */
  jobFix?: { schedule?: string; timeoutMinutes?: number; retries?: number };
  verdict?: StructuredVerdict;
  /** A recommendation is never itself permission to execute. */
  plan?: "ready" | "decision" | "answer";
  choices?: string[];
  headline?: string;
  summary?: string;
  released?: boolean;
  reason?: string;
  stillToShip?: string[];
  flowReport?: FlowReport;
}

function normalizeVerdict(raw: unknown): StructuredVerdict | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/['’]/g, "");
  if (clean === "implemented") return "implemented";
  if (clean === "fixed" || clean === "resolved" || clean === "updated") return "fixed";
  if (clean === "needs_decision" || clean === "needs_the_owners_decision" || clean === "needs_owners_decision" || clean === "decision") {
    return "needs_decision";
  }
  if (clean === "cant_reproduce" || clean === "cannot_reproduce") return "cant_reproduce";
  if (clean === "duplicate" || clean.startsWith("duplicate_of")) return "duplicate";
  if (clean === "not_actionable") return "not_actionable";
  if (clean === "answered" || clean === "answer") return "answered";
  return undefined;
}

export function parseStructuredResult(raw: string | null | undefined, flow: JobFlow | null = null): StructuredRunResult | null {
  if (!raw || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const result: StructuredRunResult = {};
  if (obj.plan === "ready" || obj.plan === "answer" || obj.plan === "decision") result.plan = obj.plan;
  if (result.plan === "decision" && Array.isArray(obj.choices) && obj.choices.length <= 6 &&
      obj.choices.every((c) => typeof c === "string" && c.trim() && c.length <= 100 && !/[\r\n]/.test(c))) {
    result.choices = obj.choices.map((c: string) => c.trim());
  }
  if (result.plan === "answer" && obj.jobFix && typeof obj.jobFix === "object" && !Array.isArray(obj.jobFix)) {
    const fix = obj.jobFix as Record<string, unknown>;
    const keys = Object.keys(fix);
    if (keys.length && keys.every((key) => {
      if (key === "schedule") return typeof fix.schedule === "string" && fix.schedule.length <= 120 && /^\S+( \S+){4}$/.test(fix.schedule);
      return (key === "timeoutMinutes" || key === "retries") && Number.isInteger(fix[key]);
    })) result.jobFix = fix;
  }
  const verdict = normalizeVerdict(obj.verdict);
  if (verdict) result.verdict = verdict;
  if (typeof obj.headline === "string" && obj.headline.trim()) {
    result.headline = obj.headline.trim().split("\n")[0]!.trim().slice(0, 240);
  }
  if (typeof obj.summary === "string" && obj.summary.trim()) {
    result.summary = obj.summary.trim().slice(0, 20_000);
  }
  if (typeof obj.released === "boolean") {
    result.released = obj.released;
  }
  if (typeof obj.reason === "string" && obj.reason.trim()) {
    result.reason = obj.reason.trim().slice(0, 500);
  }
  if (Array.isArray(obj.stillToShip)) {
    const items = obj.stillToShip
      .filter((x): x is string => typeof x === "string")
      .map((x) => x.trim())
      .filter((x) => x.length > 0 && !/^(none|nothing|n\/a)\b/i.test(x));
    if (items.length > 0) result.stillToShip = items;
  }
  if (obj.flowReport !== undefined) {
    const flowReport = parseFlowReport(obj.flowReport, flow);
    if (flowReport) result.flowReport = flowReport;
  }
  return Object.keys(result).length > 0 ? result : null;
}

export const SOFT_MAX_PROMPT_CHARS = 2_500;
export const SOFT_MAX_INLINE_WATCH_CHARS = 400;

/**
 * Lightweight configuration checks across a job's fields: missing payload triggers and oversized inline
 * prompts or watch scripts that belong in versioned repository files.
 */
export function jobConsistencyWarnings(job: {
  kind: "agent" | "command";
  prompt: string;
  watchCommand: string | null;
  webhookEnabled: boolean;
}): string[] {
  if (job.kind === "command") return [];
  const warnings: string[] = [];
  if (job.prompt.includes("{{payload}}") && !job.watchCommand && !job.webhookEnabled) {
    warnings.push("Prompt uses {{payload}}, but neither a watch command nor a webhook trigger is enabled.");
  }
  if (job.prompt.length > SOFT_MAX_PROMPT_CHARS) {
    warnings.push(
      `Instructions are ${job.prompt.length.toLocaleString("en-US")} chars; consider moving repo runbooks into git (AGENTS.md or docs/) and keeping the job brief.`,
    );
  }
  if (job.watchCommand && (job.watchCommand.length > SOFT_MAX_INLINE_WATCH_CHARS || job.watchCommand.includes("\n"))) {
    warnings.push("Watch command is a multi-line or long inline script; consider moving it to a script in the repository.");
  }
  return warnings;
}
