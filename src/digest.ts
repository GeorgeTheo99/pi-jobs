/**
 * Evidence for improving the jobs themselves: what failed, what the owner said or turned down, and how
 * earlier improvements turned out. Read-only and local: it reads the server's database and the Pi
 * sessions opened from it, so nothing here is exposed by the API.
 */
import { globSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stripVTControlCharacters } from "node:util";
import { summaryHeadline } from "./report.ts";
import { parseJobFlow, type FlowReport } from "../shared/job-flow.ts";
import { flowUsage } from "../shared/flow-usage.ts";
import { parseStructuredResult } from "./result.ts";
import { causeKey, failureKindOf } from "./resolution.ts";
import type { Run } from "./store.ts";

const DAY_MS = 86_400_000;
const MAX_MESSAGES = 80;
const MAX_CAUSES = 60;
const MAX_CLOSED = 40;
/** How long after its work is done an improvement is checked against what happened since. */
export const FOLLOW_UP_DAYS = 14;
/** With this many proposals undecided, more would only add to the pile. */
export const MAX_UNDECIDED = 3;

export interface Failure {
  cause: string;
  kind: string;
  jobIds: number[];
  /** Pieces of work affected; automatic retries of one item count once. */
  items: number;
  first: string;
  last: string;
  /** Newest first, at most five. */
  runIds: number[];
}

export interface OwnerMessage {
  at: string;
  /** Where it was written: on an item, in a pi-jobs chat, or in a Pi session opened from pi-jobs. */
  source: "item" | "chat" | "pi";
  itemIds: number[];
  text: string;
}

export interface ClosedItem {
  at: string;
  itemId: number;
  jobId: number;
  proposed: string | null;
  /** What Pi recorded when it closed the item; null when the owner dismissed it. */
  outcome: string | null;
}

export interface Improvement {
  findingId: number;
  key: string;
  title: string;
  status: string;
  reason: string;
  itemId: number | null;
  /** When its work was released, or closed from Pi, where work is often finished. */
  doneAt: string | null;
  followUpDue: boolean;
}

export interface Digest {
  since: string;
  until: string;
  jobs: { id: number; name: string; repoPath: string }[];
  failures: Failure[];
  messages: OwnerMessage[];
  closedItems: ClosedItem[];
  improvements: Improvement[];
  /** Self-reported paths on the current version only. No instructions, step text or free-form notes. */
  flows?: { jobId: number; finished: number; reported: number; revisited: number; departed: number; runIds: number[] }[];
  /** Left out to keep this readable, so silence about them isn't mistaken for their absence. */
  omitted: { approvals: number; messages: number; failures: number; closed: number; sessionsNotFound: number };
}

const APPROVAL = /^(?:(?:ok(?:ay)?|yes|yeah|yep|agreed|approved?|proceed|continue|release|and|please|lets?|let's|then|with|this|it|go|ahead|is|do|a|you|can|ou)\b[\s.,!-]*)+$/i;
// Prompts the app writes for a button, not the owner's words.
const GENERATED = /^(?:Investigate the submission and recommend a solution\.$|<file name=|Combined batch |What went wrong in run #\d+ and what is the cleanest fix\?|Investigate why run #\d+ failed\.)/;
/** Long mixed letter-and-digit strings: credentials, mostly. Commit ids go too, which costs little here. */
const SECRET = /(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{32,}/g;

/** One readable line of evidence, without credentials. */
function clip(text: string, max: number): string {
  const line = stripVTControlCharacters(text).replace(SECRET, "[redacted]").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The owner's own words, or null for a bare approval (counted) or a generated prompt. */
function ownerText(text: string, omitted: Digest["omitted"]): string | null {
  const trimmed = text.trim();
  if (!trimmed || GENERATED.test(trimmed)) return null;
  if (APPROVAL.test(trimmed)) {
    omitted.approvals++;
    return null;
  }
  return clip(trimmed, 300);
}

/** What was typed into a Pi session, from its JSONL file. */
function sessionMessages(file: string): { at: string; text: string }[] {
  const messages: { at: string; text: string }[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"role":"user"')) continue;
    let entry: { type?: string; timestamp?: string; message?: { role?: string; content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // The last line of a session still being written.
    }
    if (entry.type !== "message" || entry.message?.role !== "user" || !entry.timestamp) continue;
    const { content } = entry.message;
    const text = typeof content === "string" ? content
      : Array.isArray(content) ? content.map((block) => (block?.type === "text" ? String(block.text) : "")).join("\n") : "";
    messages.push({ at: entry.timestamp, text });
  }
  return messages;
}

/**
 * The last `days` of evidence. `jobId` is the job that proposes improvements: its own runs aren't
 * evidence, and its findings are the earlier improvements.
 */
export function buildDigest(dbFile: string, options: { days: number; jobId?: number; now?: Date; home?: string }): Digest {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - options.days * DAY_MS).toISOString();
  const jobId = options.jobId ?? 0;
  const home = options.home ?? os.homedir();
  const omitted = { approvals: 0, messages: 0, failures: 0, closed: 0, sessionsNotFound: 0 };
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN");

    type FailedRow = Parameters<typeof causeKey>[0] & { itemId: number; at: string };
    const failed = (db.prepare(`SELECT id, job_id AS jobId, item_id AS itemId, mode, status, agent, attempt, branch,
        base_commit AS baseCommit, error, summary, exit_code AS exitCode, check_status AS checkStatus,
        failure_kind AS failureKind, phases, coalesce(finished_at, created_at) AS at
      FROM runs WHERE status IN ('failed','timed_out') AND coalesce(finished_at, created_at) >= ? AND job_id != ? ORDER BY id DESC`)
      .all(since, jobId) as unknown as (Omit<FailedRow, "phases"> & { phases: string })[])
      .map((row): FailedRow => ({ ...row, phases: JSON.parse(row.phases) as Run["phases"] }));
    const causes = new Map<string, { failure: Failure; items: Set<number> }>();
    for (const run of failed) {
      const kind = failureKindOf(run);
      // Without a comparable cause, only the same job's failures of the same kind belong together.
      const key = causeKey(run) ?? `${run.jobId}|${run.mode}|${kind}`;
      let group = causes.get(key);
      if (!group) {
        const cause = clip(run.error ?? "No error recorded", 300);
        group = { failure: { cause, kind, jobIds: [], items: 0, first: run.at, last: run.at, runIds: [] }, items: new Set() };
        causes.set(key, group);
      }
      const { failure, items } = group;
      items.add(run.itemId);
      failure.items = items.size;
      if (run.at < failure.first) failure.first = run.at;
      if (run.at > failure.last) failure.last = run.at;
      if (!failure.jobIds.includes(run.jobId)) failure.jobIds.push(run.jobId);
      if (failure.runIds.length < 5) failure.runIds.push(run.id);
    }
    const failures = [...causes.values()].map((group) => group.failure)
      .sort((a, b) => b.items - a.items || b.last.localeCompare(a.last));

    const messages: OwnerMessage[] = [];
    const add = (source: OwnerMessage["source"], at: string, itemIds: number[], raw: string) => {
      const text = at >= since ? ownerText(raw, omitted) : null;
      if (text) messages.push({ at, source, itemIds, text });
    };
    // A release's instructions are the job's, not something the owner wrote about the item.
    for (const row of db.prepare(`SELECT created_at AS at, item_id AS itemId, instructions AS text FROM runs
      WHERE instructions IS NOT NULL AND mode IN ('change','propose','ask','command') AND created_at >= ? AND job_id != ?`)
      .all(since, jobId)) add("item", String(row.at), [Number(row.itemId)], String(row.text));
    for (const row of db.prepare(`SELECT t.created_at AS at, t.message AS text, r.item_id AS itemId FROM chat_turns t
      JOIN chats c ON c.id = t.chat_id LEFT JOIN runs r ON r.id = c.run_id WHERE t.created_at >= ?`).all(since)) {
      add("chat", String(row.at), row.itemId === null ? [] : [Number(row.itemId)], String(row.text));
    }
    // A session opened before the window can still have been used in it.
    const sessions = new Map<string, Set<number>>();
    for (const row of db.prepare("SELECT session_id AS id, item_id AS itemId, note, created_at AS at FROM handoffs WHERE session_id IS NOT NULL ORDER BY id").all()) {
      const id = String(row.id);
      if (!sessions.has(id)) {
        sessions.set(id, new Set());
        if (row.note !== null) add("pi", String(row.at), row.itemId === null ? [] : [Number(row.itemId)], String(row.note));
      }
      if (row.itemId !== null) sessions.get(id)!.add(Number(row.itemId));
    }
    // Launchers keep separate profiles: ~/.pi, ~/.pi-claude, …
    const files = new Map(sessions.size === 0 ? [] : globSync(".pi*/agent/sessions/*/*.jsonl", { cwd: home })
      .map((file) => [path.basename(file, ".jsonl").split("_").at(-1)!, path.join(home, file)]));
    for (const [id, itemIds] of sessions) {
      const file = files.get(id);
      if (!file) {
        omitted.sessionsNotFound++;
        continue;
      }
      for (const message of sessionMessages(file)) add("pi", message.at, [...itemIds], message.text);
    }
    messages.sort((a, b) => b.at.localeCompare(a.at));

    // Items that ended without their own run starting: dismissed, or finished in a Pi session. Items
    // folded into a batch carry on there.
    const closed = db.prepare(`SELECT r.item_id AS itemId, r.job_id AS jobId, coalesce(r.closed_at, r.finished_at, r.created_at) AS at,
        (SELECT summary FROM runs p WHERE p.item_id = r.item_id AND p.mode = 'propose' ORDER BY p.id DESC LIMIT 1) AS proposal,
        (SELECT h.message FROM handoff_reports h JOIN handoffs o ON o.id = h.handoff_id WHERE o.item_id = r.item_id ORDER BY h.id DESC LIMIT 1) AS outcome
      FROM runs r WHERE r.id = (SELECT max(w.id) FROM runs w WHERE w.item_id = r.item_id AND w.mode NOT IN ('ask','propose'))
        AND r.status = 'canceled' AND r.started_at IS NULL AND r.job_id != ?
        AND NOT EXISTS (SELECT 1 FROM batch_members b WHERE b.member_id = r.item_id)
        AND coalesce(r.closed_at, r.finished_at, r.created_at) >= ? ORDER BY at DESC`).all(jobId, since)
      .map((row): ClosedItem => ({
        at: String(row.at), itemId: Number(row.itemId), jobId: Number(row.jobId),
        proposed: row.proposal === null ? null : clip(summaryHeadline(String(row.proposal)) ?? "", 160),
        outcome: row.outcome === null ? null : clip(String(row.outcome), 200),
      }))
      // What the owner turned down says more than what Pi finished.
      .sort((a, b) => Number(a.outcome !== null) - Number(b.outcome !== null));

    const improvements = db.prepare(`SELECT f.id AS findingId, f.key, h.title, f.status, f.reason, f.item_id AS itemId,
        coalesce((SELECT max(finished_at) FROM runs r WHERE r.item_id = f.item_id AND r.mode = 'release' AND r.status = 'succeeded'),
          (SELECT max(closed_at) FROM runs r WHERE r.item_id = f.item_id
            AND EXISTS (SELECT 1 FROM handoffs o JOIN handoff_reports h ON h.handoff_id = o.id WHERE o.item_id = f.item_id))) AS doneAt,
        (SELECT created_at FROM runs r WHERE r.id = f.last_run_id) AS seenAt
      FROM workspace_findings f JOIN workspace_finding_history h ON h.job_id = f.job_id AND h.key = f.key AND h.run_id = f.last_run_id
      WHERE f.job_id = ? ORDER BY f.id`).all(jobId).map((row): Improvement => {
      const { seenAt, ...rest } = row as unknown as Improvement & { seenAt: string };
      const due = rest.doneAt ? new Date(Date.parse(rest.doneAt) + FOLLOW_UP_DAYS * DAY_MS).toISOString() : null;
      // Reporting the finding again is what records the follow-up.
      return { ...rest, followUpDue: rest.status === "open" && due !== null && due <= now.toISOString() && seenAt < due };
    });

    const flows = flowEvidence(db, since, jobId);
    const referenced = new Set([...failures.flatMap((f) => f.jobIds), ...closed.map((c) => c.jobId), ...flows.map((f) => f.jobId)]);
    for (const itemId of messages.flatMap((m) => m.itemIds)) {
      const row = db.prepare("SELECT job_id AS id FROM runs WHERE id = ?").get(itemId);
      if (row) referenced.add(Number(row.id));
    }
    const jobs = db.prepare("SELECT id, name, repo_path AS repoPath FROM jobs ORDER BY id").all()
      .filter((job) => referenced.has(Number(job.id))) as unknown as Digest["jobs"];

    omitted.messages = Math.max(0, messages.length - MAX_MESSAGES);
    omitted.failures = Math.max(0, failures.length - MAX_CAUSES);
    omitted.closed = Math.max(0, closed.length - MAX_CLOSED);
    return {
      since, until: now.toISOString(), jobs, failures: failures.slice(0, MAX_CAUSES), messages: messages.slice(0, MAX_MESSAGES),
      closedItems: closed.slice(0, MAX_CLOSED), improvements, ...(flows.length ? { flows } : {}), omitted,
    };
  } finally {
    db.close();
  }
}

// Enrich a review triggered by other evidence. Successful routine runs alone
// should not start another agent or change the watch watermark.
function flowEvidence(db: DatabaseSync, since: string, reviewerId: number): NonNullable<Digest["flows"]> {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'flow_snapshot'").get()) return [];
  const jobs = db.prepare("SELECT id, flow FROM jobs WHERE id != ? AND flow IS NOT NULL ORDER BY id").all(reviewerId);
  const recent = db.prepare(`SELECT id, result_json FROM runs WHERE job_id = ? AND finished_at >= ?
    AND mode = 'change' AND status IN ('succeeded','failed') AND flow_snapshot = ? ORDER BY id DESC LIMIT 100`);
  return jobs.flatMap((job) => {
    let flow;
    try { flow = parseJobFlow(JSON.parse(String(job.flow))); } catch { return []; }
    if (!flow) return [];
    const rows = recent.all(job.id!, since, job.flow!);
    if (!rows.length) return [];
    const reports: FlowReport[] = [];
    const runIds: number[] = [];
    for (const row of rows) {
      const report = parseStructuredResult(String(row.result_json), flow)?.flowReport;
      if (!report) continue;
      reports.push(report);
      if (runIds.length < 5) runIds.push(Number(row.id));
    }
    const { reported, revisited, departed } = flowUsage(flow, reports);
    return [{ jobId: Number(job.id), finished: rows.length, reported, revisited, departed, runIds }];
  });
}

/** JSON with one entry a line, so it stays short and a cut-off copy is still readable. */
export function formatDigest(digest: Digest): string {
  const fields = Object.entries(digest).map(([name, value]) => `${JSON.stringify(name)}: ${
    Array.isArray(value) && value.length > 0 ? `[\n${value.map((entry) => JSON.stringify(entry)).join(",\n")}\n]` : JSON.stringify(value)}`);
  return `{\n${fields.join(",\n")}\n}`;
}

/**
 * The digest as a watch item, or null when a review would have nothing to work with. Its id changes
 * only when evidence arrives or a follow-up falls due, not when old evidence leaves the window.
 */
export function digestItem(digest: Digest): { id: string; title: string; followUps: number[] } | null {
  const followUps = digest.improvements.filter((i) => i.followUpDue).map((i) => i.findingId);
  const undecided = digest.improvements.filter((i) => i.status === "open" && i.itemId === null).length;
  const evidence = undecided >= MAX_UNDECIDED ? [] : [
    ...digest.failures.map((f) => f.last), ...digest.messages.map((m) => m.at), ...digest.closedItems.map((c) => c.at),
  ];
  if (evidence.length === 0 && followUps.length === 0) return null;
  const newest = evidence.sort().at(-1) ?? "none";
  return {
    id: `${newest}/${followUps.join(",")}`,
    title: `Review ${digest.failures.length} failure causes, ${digest.messages.length} messages and ${followUps.length} follow-ups`,
    followUps,
  };
}
