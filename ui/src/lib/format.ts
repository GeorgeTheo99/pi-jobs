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
      ? `Caught up: ${why} (delayed ${durationMs(delayMs)})`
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

export const flowUrl = (jobId: number, runId?: number) => `/jobs/${jobId}?view=flow${runId ? `&run=${runId}` : ""}`;

export function repoName(repoPath: string): string {
  return repoPath.replace(/\/+$/, "").split("/").pop() || repoPath;
}

export function unwrapJobName(name?: string): string | undefined {
  if (!name) return undefined;
  const match = /^Support triage \(([^)]+)\)$/i.exec(name.trim());
  return match ? match[1]!.trim() : name;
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

const WEEKDAYS_LONG = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"];
const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function ordinalDay(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${day}th`;
  switch (day % 10) {
    case 1: return `${day}st`;
    case 2: return `${day}nd`;
    case 3: return `${day}rd`;
    default: return `${day}th`;
  }
}

export function describeSchedule(expression: string | null): string {
  if (!expression) return "No schedule";
  const trimmed = expression.trim().replace(/\s+/g, " ");
  const preset = SCHEDULE_PRESETS.find((p) => p.expression === trimmed)?.label;
  if (preset) return preset;
  // Common steps read as words: "*/15 * * * *" is every 15 minutes, "0 */2 * * *" every 2 hours.
  const minutes = /^\*\/(\d+) \* \* \* \*$/.exec(trimmed);
  if (minutes) return `Every ${minutes[1]} min`;
  const hourlyAt = /^(\d{1,2}) \* \* \* \*$/.exec(trimmed);
  if (hourlyAt && Number(hourlyAt[1]) <= 59) return `Hourly at :${hourlyAt[1]!.padStart(2, "0")}`;
  const hours = /^0 \*\/(\d+) \* \* \*$/.exec(trimmed);
  if (hours) return `Every ${hours[1]} hours`;
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(trimmed);
  if (daily && Number(daily[1]) <= 59 && Number(daily[2]) <= 23) {
    return `Daily ${Number(daily[2])}:${daily[1]!.padStart(2, "0")}`;
  }
  const weekdays = /^(\d{1,2}) (\d{1,2}) \* \* 1-5$/.exec(trimmed);
  if (weekdays && Number(weekdays[1]) <= 59 && Number(weekdays[2]) <= 23) {
    return `Weekdays ${Number(weekdays[2])}:${weekdays[1]!.padStart(2, "0")}`;
  }
  const weekly = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7](?:,[0-7])*)$/.exec(trimmed);
  if (weekly && Number(weekly[1]) <= 59 && Number(weekly[2]) <= 23) {
    const time = `${Number(weekly[2])}:${weekly[1]!.padStart(2, "0")}`;
    const days = weekly[3]!.split(",").map(Number);
    if (days.length === 1) return `${WEEKDAYS_LONG[days[0]!]} ${time}`;
    return `${days.map((d) => WEEKDAYS_SHORT[d]).join(", ")} ${time}`;
  }
  const monthly = /^(\d{1,2}) (\d{1,2}) (\d{1,2}(?:,\d{1,2})*) \* \*$/.exec(trimmed);
  if (monthly && Number(monthly[1]) <= 59 && Number(monthly[2]) <= 23) {
    const days = monthly[3]!.split(",").map(Number);
    if (days.every((d) => d >= 1 && d <= 31)) {
      const time = `${Number(monthly[2])}:${monthly[1]!.padStart(2, "0")}`;
      if (days.length === 1) return `Monthly on ${ordinalDay(days[0]!)} at ${time}`;
      if (days.length === 2) return `${ordinalDay(days[0]!)} & ${ordinalDay(days[1]!)} at ${time}`;
      return `Monthly on ${days.map(ordinalDay).join(", ")} at ${time}`;
    }
  }
  return expression;
}

const WRITTEN_KEYS = ["title", "subject", "summary", "description", "message", "text", "body"];
const MAX_HEADLINE = 100;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

type PayloadField = { label: string; value: string };

export interface SubmissionData {
  /** Unmodified report text, in source order, including any title used for a preview. */
  written: PayloadField[];
  /** Other simple values for the details view. Nested values stay in the original JSON. */
  fields: PayloadField[];
  raw: string | null;
}

export function parseSubmission(payload: string | null): SubmissionData | null {
  if (!payload?.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return { written: [{ label: "Text", value: payload }], fields: [], raw: null };
  }
  const written: PayloadField[] = [];
  const fields: PayloadField[] = [];
  if (typeof value === "string" && value.trim()) written.push({ label: "Text", value });
  if (!value || typeof value !== "object" || Array.isArray(value)) return { written, fields, raw: payload };
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string" && raw.trim()) {
      if (WRITTEN_KEYS.includes(key.toLowerCase())) {
        written.push({ label: humanize(key.toLowerCase()), value: raw });
      } else {
        fields.push({ label: humanize(key), value: ISO_DATE.test(raw) && !Number.isNaN(Date.parse(raw)) ? dateTime(raw) : raw });
      }
    } else if (typeof raw === "number") {
      fields.push({ label: humanize(key), value: String(raw) });
    } else if (typeof raw === "boolean") {
      fields.push({ label: humanize(key), value: raw ? "Yes" : "No" });
    }
  }
  return { written, fields, raw: payload };
}

function conciseTitle(written: PayloadField[]): string | null {
  for (const label of ["Title", "Subject"]) {
    const title = written.find((field) => field.label === label)?.value.trim();
    if (title && title.length <= MAX_HEADLINE && !/[\r\n]/.test(title)) return title;
  }
  return null;
}

/** A title-only report belongs in the submission, not repeated in the item heading. */
export function submissionTitle(payload: string | null): string | null {
  const written = parseSubmission(payload)?.written;
  return written && written.length > 1 ? conciseTitle(written) : null;
}

export interface PayloadSummary {
  headline: string | null;
  fields: PayloadField[];
}

/** A compact list preview, never the source of the full submission. */
export function summarizePayload(payload: string | null): PayloadSummary {
  const { written, fields } = parseSubmission(payload) ?? { written: [], fields: [] };
  const line = conciseTitle(written) ?? written[0]?.value.trim().split(/[\r\n]/, 1)[0];
  if (!line || line.length <= MAX_HEADLINE) return { headline: line ?? null, fields };
  const preview = line.slice(0, MAX_HEADLINE - 1).replace(/[\uD800-\uDBFF]$/, "");
  return { headline: `${preview}…`, fields };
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
