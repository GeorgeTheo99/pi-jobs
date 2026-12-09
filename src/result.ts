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
 */
export type FailureKind = "auth" | "config" | "check" | "push" | "release" | "timeout" | "transient";

export const NON_RETRYABLE_FAILURES: readonly FailureKind[] = ["auth", "config", "check", "push", "release"];

const AUTH_FAILURE =
  /\b(?:not logged in|please run \/login|authentication failed|invalid api key|api key (?:is )?(?:missing|expired|invalid)|oauth token .*expired|re-authenticate|run `?(?:claude|pi|codex|gh|sf|databricks) (?:auth )?login)\b/i;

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
  if (AUTH_FAILURE.test(combined)) return "auth";
  if (options.exitCode === 126 || options.exitCode === 127 || /^Could not start \S+:/.test(options.error ?? "")) {
    return "config";
  }
  if (options.timedOut) return "timeout";
  return "transient";
}

export type StructuredVerdict = Exclude<Verdict, "unknown"> | "answered";

/**
 * Structured sideband metadata written by an agent to `$PI_JOBS_RESULT_FILE`.
 * When present, these fields are authoritative over prose scraping.
 */
export interface StructuredRunResult {
  verdict?: StructuredVerdict;
  headline?: string;
  summary?: string;
  released?: boolean;
  reason?: string;
  stillToShip?: string[];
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

export function parseStructuredResult(raw: string | null | undefined): StructuredRunResult | null {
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
  return Object.keys(result).length > 0 ? result : null;
}

const KNOWN_TEST_RUNNERS: readonly [label: string, pattern: RegExp][] = [
  ["pytest", /\bpytest\b/],
  ["cargo test", /\bcargo\s+test\b/],
  ["xcodebuild", /\bxcodebuild\b/],
  ["go test", /\bgo\s+test\b/],
  ["vitest", /\bvitest\b/],
  ["playwright", /\bplaywright\s+test\b/],
  ["npm test", /\bnpm\s+(?:run\s+)?test\b/],
  ["pnpm test", /\bpnpm\s+(?:run\s+)?test\b/],
  ["bun test", /\bbun\s+test\b/],
];

/**
 * Static consistency checks across a job's fields so configuration drift (such as `releaseInstructions`
 * running a test suite that was removed from `checkCommand`, or `{{payload}}` with no trigger feeding it)
 * is surfaced at preflight/doctor time instead of 45 minutes into a run or release.
 */
export function jobConsistencyWarnings(job: {
  kind: "agent" | "command";
  prompt: string;
  watchCommand: string | null;
  checkCommand: string | null;
  releaseInstructions: string | null;
  webhookEnabled: boolean;
}): string[] {
  if (job.kind === "command") return [];
  const warnings: string[] = [];
  if (job.prompt.includes("{{payload}}") && !job.watchCommand && !job.webhookEnabled) {
    warnings.push("Prompt uses {{payload}}, but neither a watch command nor a webhook trigger is enabled.");
  }
  if (job.checkCommand && job.releaseInstructions) {
    // Split on sentences/clauses so a later "Do NOT push to github" doesn't mask an earlier "run pytest".
    const positiveClauses = job.releaseInstructions
      .split(/[.;\n]+/)
      .filter((clause) => !/\b(?:do\s+not|don't|never|skip|without)\b/i.test(clause))
      .join("\n");
    const drifted = KNOWN_TEST_RUNNERS.filter(
      ([, pattern]) => pattern.test(positiveClauses) && !pattern.test(job.checkCommand!),
    ).map(([label]) => label);
    if (drifted.length > 0) {
      warnings.push(
        `releaseInstructions runs ${drifted.join(", ")}, which is not in checkCommand. Reference $PI_JOBS_CHECK_COMMAND in releaseInstructions so work and release checks cannot drift.`,
      );
    }
  }
  return warnings;
}
