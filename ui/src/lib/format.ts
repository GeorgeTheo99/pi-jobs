const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "in 3 hours", "5 minutes ago", "now". */
export function relativeTime(iso: string, now = Date.now()): string {
  const diff = Date.parse(iso) - now;
  for (const [unit, ms] of UNITS) {
    if (Math.abs(diff) >= ms) return rtf.format(Math.round(diff / ms), unit);
  }
  return diff > 0 ? "in under a minute" : "just now";
}

export function dateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function durationMs(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function duration(startIso: string | null, endIso: string | null, now = Date.now()): string {
  if (!startIso) return "—";
  return durationMs((endIso ? Date.parse(endIso) : now) - Date.parse(startIso));
}

/**
 * Formats a run's duration, distinguishing awake runtime from wall-clock elapsed time when the
 * laptop slept during the run (gap > 2 minutes).
 */
export function runDuration(
  run: { startedAt: string | null; finishedAt: string | null; awakeMs?: number | null },
  now = Date.now(),
): { text: string; slept: boolean } {
  if (!run.startedAt) return { text: "—", slept: false };
  const wallMs = Math.max(0, (run.finishedAt ? Date.parse(run.finishedAt) : now) - Date.parse(run.startedAt));
  if (run.awakeMs != null && run.finishedAt && wallMs - run.awakeMs > 120_000) {
    return { text: `${durationMs(run.awakeMs)} awake (${durationMs(wallMs)} elapsed)`, slept: true };
  }
  return { text: durationMs(wallMs), slept: false };
}

/**
 * Describes why and how long a run was delayed before starting (server downtime, Mac sleep, or queue waits).
 * Returns null if the run started promptly.
 */
export function runDelaySummary(
  run: {
    trigger: string;
    status: string;
    createdAt: string;
    startedAt: string | null;
    scheduledFor?: string | null;
    caughtUp?: boolean;
    delayedReason?: string | null;
    waitReason?: string | null;
    requestedBy?: string | null;
  },
  now = Date.now(),
): string | null {
  if (run.waitReason === "sleep_settle") return "Waiting for Mac to stay awake (paused after sleep)";
  const reference = run.scheduledFor ?? run.createdAt;
  const end = run.startedAt ? Date.parse(run.startedAt) : run.status === "queued" ? now : null;
  const delayMs = end !== null ? Math.max(0, end - Date.parse(reference)) : 0;
  if (run.caughtUp) {
    const why =
      run.delayedReason === "server_down"
        ? "pi-jobs wasn't running"
        : run.delayedReason === "sleep"
          ? "Mac was asleep"
          : "server was down or Mac asleep";
    if (run.scheduledFor) {
      return `Delayed ${durationMs(delayMs)} (scheduled ${dateTime(run.scheduledFor)}, ${why})`;
    }
    return delayMs > 120_000
      ? `Caught up — ${why} (delayed ${durationMs(delayMs)})`
      : `Caught up (${why})`;
  }
  if (run.delayedReason === "sleep_settle") {
    return delayMs > 120_000
      ? `Delayed ${durationMs(delayMs)} while Mac was asleep`
      : "Waited for Mac to stay awake after sleep";
  }
  const queuedMs = run.startedAt !== null ? Date.parse(run.startedAt) - Date.parse(run.createdAt) : 0;
  if (queuedMs > 120_000) {
    if (run.delayedReason === "directory") return `Delayed ${durationMs(delayMs)} waiting for another run in this directory`;
    if (run.delayedReason === "item") return `Delayed ${durationMs(delayMs)} waiting for another run of this item`;
    if (run.delayedReason === "slot") return `Delayed ${durationMs(delayMs)} waiting for a run slot`;
    if (run.trigger === "schedule" && !run.requestedBy) return `Delayed ${durationMs(delayMs)} in queue`;
  }
  return null;
}

/** What a queued run waits for when it is another run, or null: one of its own item, or one working in the same directory. */
export function queuedBehind(run: { waitReason?: string | null; waitingForRunId?: number | null }): string | null {
  const other = run.waitingForRunId ? `run #${run.waitingForRunId}` : "another run";
  if (run.waitReason === "item") return `Waiting for ${other} of this item to finish.`;
  if (run.waitReason === "directory") return `Waiting for ${other} to finish: commands and releases run one at a time in a directory.`;
  return null;
}

export function repoName(repoPath: string): string {
  return repoPath.replace(/\/+$/, "").split("/").pop() || repoPath;
}

/** Compact display for a directory path: the last two segments, with the full path in `title`. */
export function shortDirPath(fullPath: string): string {
  const parts = fullPath.split("/").filter(Boolean);
  return parts.length <= 2 ? fullPath : parts.slice(-2).join("/");
}

export const SCHEDULE_PRESETS: { label: string; expression: string }[] = [
  { label: "Hourly", expression: "0 * * * *" },
  { label: "Daily 6:00", expression: "0 6 * * *" },
  { label: "Weekdays 9:00", expression: "0 9 * * 1-5" },
  { label: "Mondays 8:00", expression: "0 8 * * 1" },
];

export function describeSchedule(expression: string | null): string {
  if (!expression) return "No schedule";
  const preset = SCHEDULE_PRESETS.find((p) => p.expression === expression)?.label;
  if (preset) return preset;
  // Common steps read as words: "*/15 * * * *" is every 15 minutes, "0 */2 * * *" every 2 hours.
  const minutes = /^\*\/(\d+) \* \* \* \*$/.exec(expression);
  if (minutes) return `Every ${minutes[1]} min`;
  const hours = /^0 \*\/(\d+) \* \* \*$/.exec(expression);
  if (hours) return `Every ${hours[1]} hours`;
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(expression);
  if (daily) return `Daily ${daily[2]}:${daily[1]!.padStart(2, "0")}`;
  return expression;
}

/** Keys whose string value best says what a webhook or watch item is about, in order of preference. */
const HEADLINE_KEYS = ["title", "subject", "summary", "description", "message", "name", "text"];
const MAX_HEADLINE = 200;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

export interface PayloadSummary {
  /** One line saying what the item is about, if the payload has one. */
  headline: string | null;
  /** The payload's top-level plain values, labeled for people; nested values stay in the raw payload. */
  fields: { label: string; value: string }[];
}

/** Makes a run's payload readable: a JSON object's headline and fields, or the first line of other text. */
export function summarizePayload(payload: string | null): PayloadSummary {
  if (!payload?.trim()) return { headline: null, fields: [] };
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return { headline: clip(payload.trim().split("\n")[0]), fields: [] };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { headline: null, fields: [] };
  const entries = Object.entries(value as Record<string, unknown>);
  const headlineKey = HEADLINE_KEYS.find((key) => entries.some(([k, v]) => k.toLowerCase() === key && typeof v === "string" && v.trim()));
  let headline: string | null = null;
  const fields: PayloadSummary["fields"] = [];
  for (const [key, raw] of entries) {
    if (headline === null && key.toLowerCase() === headlineKey) {
      headline = clip((raw as string).trim());
      continue;
    }
    if (typeof raw === "string" && raw.trim()) {
      fields.push({ label: humanize(key), value: ISO_DATE.test(raw) && !Number.isNaN(Date.parse(raw)) ? dateTime(raw) : raw });
    } else if (typeof raw === "number") {
      fields.push({ label: humanize(key), value: String(raw) });
    } else if (typeof raw === "boolean") {
      fields.push({ label: humanize(key), value: raw ? "Yes" : "No" });
    }
  }
  return { headline, fields };
}

function clip(text: string): string {
  return text.length > MAX_HEADLINE ? `${text.slice(0, MAX_HEADLINE - 1)}…` : text;
}

/** "received_at", "receivedAt" and "received-at" all become "Received at". */
function humanize(key: string): string {
  const words = key
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
}

/** A setting's value on a chat action's card, exactly as it would be saved. */
export function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "(none)";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}
