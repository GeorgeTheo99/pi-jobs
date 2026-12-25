/** What an agent's report says, read from its text, and what a webhook or watch payload is about. */
import { stripVTControlCharacters } from "node:util";

/** A payload's title, description or first text field, for a one-line summary; null when it has none. */
export function summarizePayload(payload: string | null): string | null {
  if (!payload) return null;
  try {
    const value: unknown = JSON.parse(payload);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      for (const key of ["title", "summary", "subject", "description", "message", "details", "body"]) {
        const field = record[key];
        if (typeof field === "string" && field.trim()) return field.trim().split("\n")[0]!.slice(0, 120);
      }
    }
  } catch {
    // Not JSON: its first line.
  }
  return payload.trim().split("\n")[0]!.slice(0, 120) || null;
}

/** A report's "Verdict: …" line, which the triage prompt asks for, so lists can show the verdict without the report. */
export function summaryVerdict(summary: string | null): string | null {
  const line = summary?.split("\n").find((l) => /^\W*verdict\W*:/i.test(l.replace(/\*\*|__|`/g, "").trim()));
  return line ? line.trim().slice(0, 300) : null;
}

/** The first line of an agent's report, without Markdown emphasis or heading marks, for lists. */
export function summaryHeadline(summary: string | null): string | null {
  const line = summary
    ?.split("\n")
    .map((l) => l.trim())
    .find((l) => l && !/^[-=*_`]{3,}$/.test(l));
  if (!line) return null;
  const plain = line
    .replace(/^#+\s*/, "")
    .replace(/^[-*]\s+/, "")
    .replace(/\*\*|__|`/g, "")
    .trim();
  return plain.length > 200 ? `${plain.slice(0, 199)}…` : plain || null;
}


export type Verdict = "implemented" | "fixed" | "needs_decision" | "cant_reproduce" | "duplicate" | "not_actionable" | "unknown";

/** Plain text of a Markdown line: no emphasis, code ticks, heading or list marks; curly quotes made straight. */
export function plainLine(line: string): string {
  return line
    .replace(/^\s*(#{1,6}\s+|[-*+]\s+|>\s*)/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/[‘’]/g, "'")
    .trim();
}

/** "not implemented", "hasn't been fixed", "could not be fixed": a done-word that says it wasn't done. */
const NEGATED_DONE = /(?:\bnot|n't|\bnever|\bunable to|\bwithout being)\s+(?:\w+\s+){0,2}(implemented|fixed|resolved)\b/;

function classify(text: string): Verdict {
  const t = plainLine(text).toLowerCase();
  const negated = NEGATED_DONE.test(t);
  // Waiting on the owner wins over done-words: "triage note committed as abc; needs your decision".
  if (/\b(needs?|awaiting|requires)\b.{0,20}\b(decision|owner|input|call)\b/.test(t) || /\bfeature idea\b/.test(t)) {
    return "needs_decision";
  }
  if (!negated && /\bimplemented\b/.test(t)) return "implemented";
  if (!negated && /\bfixed\b(?!-)|\bcommitted as\b|\bresolved\b/.test(t)) return "fixed";
  if (/\b(can't|cannot|could ?not|unable to) reproduce\b/.test(t)) return "cant_reproduce";
  if (/\bduplicate of\b|^duplicate\b/.test(t)) return "duplicate";
  if (/\bnot actionable\b/.test(t)) return "not_actionable";
  if (negated) return "needs_decision";
  return "unknown";
}

/**
 * The verdict of a report: from an explicit "Verdict:" line when there is one (the triage prompt asks
 * for it), otherwise from the first line, where agents put their headline.
 */
export function parseVerdict(summary: string | null | undefined): Verdict {
  if (!summary) return "unknown";
  const explicit = summary.split("\n").find((line) => /^\W*verdict\W*:/i.test(plainLine(line)));
  if (explicit) {
    const verdict = classify(plainLine(explicit).replace(/^\W*verdict\W*:\s*/i, ""));
    if (verdict !== "unknown") return verdict;
  }
  const first = summary.split("\n").find((line) => line.trim());
  return first ? classify(first) : "unknown";
}

/** The verdict of a report's "Verdict:" line only, or null without one: what automatic releases go by. */
export function explicitVerdict(summary: string | null | undefined): Verdict | null {
  const line = summary?.split("\n").findLast((l) => /^\W*verdict\W*:/i.test(plainLine(l)));
  return line ? classify(plainLine(line).replace(/^\W*verdict\W*:\s*/i, "")) : null;
}

/** Verdicts that mean the item's changes are the work it asked for, so it can be released without the owner. */
export const RELEASABLE_VERDICTS: readonly Verdict[] = ["implemented", "fixed"];

const ERROR_LINE =
  /(?:^|\b)(?:[A-Z][A-Za-z0-9_]*(?:Error|Exception)(?:\s*\[[^\]]+\])?|ERROR|FATAL|CRITICAL|PANIC|Failed|Error)\s*[:(]\s*\S|^(?:FAILED|ERROR)\s+\S+|^✖\s+(?!failing tests\b)\S|\b(?:permission denied|command not found|not authenticated|connection refused|timed out|no such file|already locked|token .*expired|blocked by .*ACL)\b/i;

/**
 * Extracts the most informative error line from a failed command or script's output, so Inbox cards,
 * notifications and run headers say *why* it failed instead of only "exited with code 1".
 * Returns null when no meaningful diagnostic line can be found.
 */
export function extractFailureReason(output: string | null | undefined, maxLen = 280): string | null {
  if (!output) return null;
  output = stripVTControlCharacters(output);
  const clip = (s: string) => {
    // JSON strings may contain escaped terminal codes that only appear after parsing.
    const clean = stripVTControlCharacters(s).replace(/\s+/g, " ").trim();
    if (!clean) return null;
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
  };
  // Even the statistics can look like errors ("Test Files  1 failed (1)").
  const lines = output.split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^(?:Duration|Start at|Test Files|Tests)\b\s*:?\s*\d/i.test(line));
  if (lines.length === 0) return null;

  // Look for a trailing JSON block with an "error", "failures" or "alerts" field (common for sync and monitor scripts).
  const jsonStart = output.lastIndexOf("\n{");
  const candidateJson = jsonStart >= 0 ? output.slice(jsonStart + 1).trim() : output.trim().startsWith("{") ? output.trim() : null;
  if (candidateJson && candidateJson.endsWith("}")) {
    try {
      const parsed = JSON.parse(candidateJson) as Record<string, unknown>;
      if (typeof parsed.error === "string" && parsed.error.trim()) return clip(parsed.error);
      if (Array.isArray(parsed.failures) && parsed.failures.length > 0) {
        const first = parsed.failures[0];
        if (typeof first === "string" && first.trim()) return clip(first);
        if (Array.isArray(first) && first.length >= 2) return clip(`${String(first[0])}: ${String(first[1])}`);
        if (first && typeof first === "object") {
          const rec = first as Record<string, unknown>;
          const msg = rec.error ?? rec.message ?? rec.reason;
          if (typeof msg === "string" && msg.trim()) return clip(rec.name ? `${String(rec.name)}: ${msg}` : msg);
        }
      }
      // Alerts are separate findings, so show all of them.
      if (Array.isArray(parsed.alerts)) {
        const alerts = parsed.alerts.filter((alert): alert is string => typeof alert === "string" && alert.trim() !== "");
        if (alerts.length > 0) return clip(alerts.join("; "));
      }
    } catch {
      // Not valid JSON; fall through to line matching.
    }
  }

  // Lines that appear at the end of stack traces or runtime dumps and never explain *what* failed.
  const RUNTIME_NOISE =
    /^(?:[{}\[\],"]+|Traceback\b.*|Node\.js\s+v\d+\.\d+\.\d+.*|at\s+\S.*(?:\([^)]+:\d+:\d+\)|file:\/\/|\S+:\d+:\d+)|File\s+"[^"]+",\s+line\s+\d+.*|\^+|~+)$/i;

  // Vitest prints each FAIL heading before its exception. Keep mixed failures visible
  // even when the last exception alone would look like a transient timeout.
  let heading: string | undefined;
  let lastError: string | undefined;
  let namedError: string | undefined;
  let assertion: string | undefined;
  let timeout: string | undefined;
  for (const line of lines) {
    if (/^(?:FAIL|×|✗)\s+\S/.test(line)) {
      heading = line;
      continue;
    }
    if (!ERROR_LINE.test(line) || RUNTIME_NOISE.test(line)) continue;
    lastError = line;
    const reason = heading ? `${heading} — ${line}` : line;
    const detailed = heading?.startsWith("FAIL");
    if (/^AssertionError\b/i.test(line)) assertion ??= reason;
    else if (/^(?:TimeoutError\b|(?:Error:|Test|Hook)\s+.*\btimed out\b)/i.test(line)) timeout ??= reason;
    // Prefer the detailed FAIL block over the initial × progress entry.
    if (heading && (detailed || !namedError)) namedError = reason;
    heading = undefined;
  }
  if (assertion && timeout) return clip(`Mixed assertion and timeout failures: ${assertion}; ${timeout}`);
  if (namedError) return clip(namedError);

  if (lastError) {
    // Strip leading timestamp like "2026-11-30 15:11:23 " and JSON string quotes if present.
    return clip(lastError.replace(/^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\]?\s+/, "").replace(/^"(.*)",?$/, "$1"));
  }
  if (heading) return clip(heading);

  // Fall back to the last readable line, skipping test runner statistics.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (RUNTIME_NOISE.test(line) || /^"[a-zA-Z0-9_]+":\s*/.test(line)) continue;
    return clip(line);
  }
  return null;
}

/**
 * Whether a failed check's output shows only tests that ran out of time, which a busy machine can cause:
 * running the check again may pass. One failure for any other reason, or one with no reason given, means
 * no. With `stopped` (the check itself hit its time limit), output naming no failed test counts too.
 */
export function onlyTimedOut(output: string, stopped = false): boolean {
  const TIMEOUT = /\btimed out\b|\b\w*Timeout(?:Error|Expired)\b/i;
  const reasons: string[] = [];
  let open = false; // A Vitest FAIL heading whose reason hasn't been printed yet.
  for (const raw of stripVTControlCharacters(output).split("\n")) {
    const line = raw.trim();
    if (/^(?:✖|not ok)\s/.test(line)) return false; // node:test and TAP: the reason isn't reliably beside the name.
    const pytest = /^(?:FAILED|ERROR)\s+\S+\.py\S*(?:\s+-\s+(.*))?$/.exec(line);
    if (pytest) reasons.push(pytest[1] ?? "");
    else if (/^FAIL\b/.test(line)) {
      if (open) return false;
      open = true;
    } else if (open && /^(?:\w*(?:Error|Exception))\b.*:/.test(line)) {
      reasons.push(line);
      open = false;
    }
  }
  if (open) return false;
  return reasons.length > 0 ? reasons.every((reason) => TIMEOUT.test(reason)) : stopped;
}

/**
 * Extracts a copyable remediation shell command from failure output or a JSON payload (e.g.
 * `"fix": "databricks auth login -p ..."` or `"run: sf org login web --instance-url ..."`).
 */
export function extractFixCommand(text: string | null | undefined, payload?: string | null): string | null {
  if (payload) {
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (typeof parsed.fix === "string" && parsed.fix.trim()) return parsed.fix.trim();
    } catch {
      // Ignore non-JSON payload.
    }
  }
  if (!text) return null;
  // Match explicit `run: <cmd>` or `run `<cmd>`` hints in errors/reports.
  const runMatch = /\brun:\s*`?([a-zA-Z0-9_./-][^\n`"]{3,200})`?/i.exec(text);
  if (runMatch?.[1]) return runMatch[1].trim().replace(/[.,;)]+$/, "");
  const verdictRun = /\bVerdict:[^\n]*?\brun\s+((?:databricks|sf|gh|git|restic|npm|uv|brew)\s+[^\n`"]{3,180})/i.exec(text);
  if (verdictRun?.[1]) return verdictRun[1].trim().replace(/[.,;)]+$/, "");
  return null;
}
