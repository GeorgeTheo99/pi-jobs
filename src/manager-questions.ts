import { HttpError } from "./http.ts";
import { sanitizeText } from "./manager-inbox.ts";
import type { ManagerAssignment, QuestionThread, ReplyNeeded } from "./manager-types.ts";
import type { Store } from "./store.ts";

// Main Chat is instructed to lead with its question. A prose question is only a reminder:
// never interpret it as a tool request, a link to work to close, or an approval.
function question(text: string) {
  const plain = sanitizeText(text.slice(0, 1400).replace(/^#{1,4}\s+/, "").replace(/\[([^\]\n]+)\]\([^\s)]+\)/g, "$1").replaceAll("**", ""), 1100);
  const title = /^(?:(?:should|shall|can|may|could|do|would|will) (?:I|we|you)|are (?:we|you)|which|what|(?:where|how|when|who) (?:should|would|do|can|will)|(?:when|if|after|once) you\b[^.?!]{1,180},\s*(?:what|which|where|how|do|does|is|are|can)|is (?:it|that|this))\b[^?]{1,350}\?(?=\s|$)/i.exec(plain)?.[0];
  if (!title) return /^About .+’s update: .+\?$/.test(plain) ? { title: plain, detail: "" } : null;
  // Don't fold unrelated status roundups into a recommendation.
  const body = plain.slice(title.length).trim().split(/\s+(?:Meanwhile:|[-•] )/)[0]!;
  return { title, detail: sanitizeText(body, 165) };
}

/** Only the leading question supplies context. Later paragraphs can discuss
 * unrelated work. These references never authorize any mutation. */
function references(text: string) {
  const first = text.split("?", 1)[0]!;
  return [...new Set(Array.from(first.matchAll(/\]\(\/runs\/(\d+)\)/g), m => Number(m[1])).filter(Number.isSafeInteger))];
}

/** Called only after a successful, final assistant reply or a Main Chat review, not for
 * intermediate tool messages, confirmations, reports, or existing item decision cards. */
export function recordQuestion(store: Store, text: string | null, assignmentId: number | null, reviewId?: number, revisiting: number[] = []) {
  const prompt = text && question(text);
  if (!prompt) return;
  // A recurring reminder is still one question. Keep its original reply target.
  const linked = references(text);
  if (reviewId && (revisiting.length || linked.length)) {
    const links = JSON.stringify(linked);
    const prior = pendingQuestions(store).find(q => q.messageId < reviewId && q.title === prompt.title &&
      (revisiting.includes(q.messageId) || (linked.length && !assignmentId && !q.assignmentId)) &&
      JSON.stringify(q.runIds ?? []) === links);
    if (prior && store.db.prepare(`UPDATE manager_questions SET reminder_id=?
      WHERE message_id=? AND answered_by IS NULL AND NOT dismissed`).run(reviewId, prior.messageId).changes) return;
  }
  if (reviewId && store.db.prepare(`SELECT 1 FROM manager_questions q JOIN manager_messages m ON m.id=q.message_id
    WHERE q.answered_by IS NULL AND NOT q.dismissed AND m.assignment_id IS ? AND m.text=? LIMIT 1`).get(assignmentId, text)) return;
  const id = reviewId ?? store.db.prepare(`SELECT id FROM manager_messages WHERE assignment_id IS ?
    AND role='assistant' AND text=? ORDER BY id DESC LIMIT 1`).get(assignmentId, text)?.id;
  if (id == null) return;
  store.db.prepare("INSERT OR IGNORE INTO manager_questions(message_id) VALUES (?)").run(id);
}

/** Carry open prompts across the upgrade, without reviving the whole chat archive.
 * Old replies weren't linked to questions: stop at the last owner message. */
export function seedQuestions(store: Store) {
  // Older RPC clients dropped final replies followed by display-only events.
  // Repair only the still-unanswered tail; never reopen dismissed or linked rows.
  if (store.db.prepare("SELECT value FROM settings WHERE key='managerQuestions:v1'").get()?.value === "3") return;
  store.transaction(() => {
    const rows = store.db.prepare(`SELECT m.id,m.role,m.text,m.assignment_id FROM manager_messages m
      LEFT JOIN manager_assignments a ON m.assignment_id=a.id
      WHERE m.id > coalesce((SELECT max(id) FROM manager_messages WHERE role='user'),0)
        AND m.suggestions IS NULL AND (m.assignment_id IS NULL OR (a.status='completed' AND a.decision IS NULL))
        AND NOT EXISTS (SELECT 1 FROM manager_questions q WHERE q.reminder_id=m.id OR q.message_id=m.id)
        AND (m.role='assistant' OR (m.role='review' AND m.assignment_id IS NULL)) ORDER BY m.id DESC LIMIT 100`).all();
    const seen = new Set<number | null>();
    for (const row of rows) {
      const scope = row.assignment_id == null ? null : Number(row.assignment_id);
      if (row.role === "assistant") {
        if (seen.has(scope)) continue;
        seen.add(scope);
      }
      const text = String(row.text);
      // These server-written questions are already on the corresponding item.
      if (row.role === "review" && (text.includes("[View plan](/runs/") || text.startsWith("**Should we release the [changes for "))) continue;
      recordQuestion(store, text, scope, Number(row.id));
    }
    // Old background reviews could ask twice outside the reminder window.
    // Keep both messages, but only the newest identical, linked review needs a reply.
    const seenLinks = new Map<string, number>();
    const supersede = store.db.prepare(`UPDATE manager_questions SET superseded_by=? WHERE message_id=?
      AND NOT dismissed AND answered_by IS NULL`);
    for (const q of pendingQuestions(store)) {
      if (q.assignmentId || !q.runIds?.length) continue;
      const key = JSON.stringify([q.title, q.runIds]);
      const newer = seenLinks.get(key);
      if (newer) supersede.run(newer, q.messageId);
      else seenLinks.set(key, q.messageId);
    }
    store.db.exec("INSERT OR REPLACE INTO settings(key,value) VALUES ('managerQuestions:v1','3')");
  });
}

/** A plan already has a waiting item. Show the owner's actual choice there,
 * not a second reminder or another way to authorize it. */
export function planQuestions(store: Store) {
  const rows = store.db.prepare(`SELECT m.id AS messageId, m.suggestions, substr(m.text,1,1400) AS text, r.id AS planId FROM manager_messages m
    JOIN runs r ON r.id = json_extract(m.suggestions,'$.planId')
    JOIN runs w ON w.id=r.follow_up_of AND w.item_id=r.item_id
    WHERE m.role='review' AND m.suggestions IS NOT NULL AND r.status='succeeded'
      AND ((r.mode='propose' AND w.status='awaiting_approval') OR (r.mode='ask' AND w.status IN ('failed','timed_out')))
      AND r.id=(SELECT max(id) FROM runs WHERE item_id=r.item_id)
      AND NOT EXISTS (SELECT 1 FROM runs w WHERE w.item_id=r.item_id AND w.closed_at IS NOT NULL)
    ORDER BY m.id`).all();
  const plans: Record<string, { title: string; detail: string; messageId: number; choices: string[] }> = {};
  for (const row of rows) {
    const [title, ...detail] = String(row.text).replace(/\[View plan\]\(\/runs\/\d+\)/g, "").replaceAll("**", "").split("\n");
    if (title) plans[Number(row.planId)] = { title: sanitizeText(title, 350), detail: sanitizeText(detail.join(" "), 240),
      messageId: Number(row.messageId), choices: JSON.parse(String(row.suggestions)).choices };
  }
  return plans;
}

/** A failed or interrupted prompt may already have acted. Keep it visible for
 * recovery, but never reopen the input as if it were safe to send a second time. */
const uncertain = "('failed','interrupted','stopped')";

/** A standalone “retry now?” can be followed by an independent Main Chat
 * assignment. Only an actual later command receipt for that exact job makes
 * the old reminder obsolete. Never infer approval from words like “yes”. */
export function workReceipt(store: Store, messageId: number) {
  const message = store.db.prepare(`SELECT m.text,m.at,m.role FROM manager_questions q JOIN manager_messages m ON q.message_id=m.id
    WHERE m.id=? AND q.answered_by IS NULL AND NOT q.dismissed`).get(messageId);
  if (!message) return;
  const text = String(message.text);
  const title = question(text)?.title ?? "";
  // A combined verification already in progress is work, not a request to
  // authorize testing again. Require a later isolated dispatch in the same
  // checkout explicitly naming every linked revision. Never infer release
  // consent or resolve a choice between alternatives from a job name.
  const preparation = /^(should|shall) (I|we) prepare .+ for (one|a single) release\?$/i.test(title);
  const testing = /^(should|shall) (I|we) (test|verify|compare) .+ together(?: with .+)?\?$/i.test(title);
  const scope = preparation ? title.replace(/ for (one|a single) release\?$/i, "") : title;
  if (message.role === "review" && (preparation || testing) &&
      !/\b(or|release|deploy|publish|ship|push|production|live|access|permissions?|credentials?|automatic|enable|disable|approve|charge|delete)\b/i.test(scope)) {
    const ids = references(text);
    if (ids.length < 2 || ids.length > 12) return;
    const sources = ids.map(id => store.getRun(id));
    const repo = sources[0] && store.getJob(sources[0].jobId)?.repoPath;
    if (!repo || sources.some(r => !r || r.mode !== "change" || !r.headCommit || !/^[0-9a-f]{12,64}$/i.test(r.headCommit) ||
        store.getJob(r.jobId)?.repoPath !== repo)) return;
    const heads = sources.map(r => r!.headCommit!.toLowerCase());
    if (new Set(heads.map(h => h.slice(0, 12))).size !== ids.length) return;
    const runs = store.db.prepare(`SELECT r.id, coalesce(r.instructions,'') || ' ' || coalesce(r.payload,'') AS brief
      FROM runs r JOIN jobs j ON j.id=r.job_id
      WHERE r.id>? AND r.created_at>=? AND r.mode='change' AND r.trigger='manual'
      AND j.repo_path=? AND j.kind='agent' AND NOT j.auto_release AND r.closed_at IS NULL
      AND (r.status IN ('queued','running') OR (r.status='succeeded' AND r.check_status='passed'))
      AND (r.requested_by='Job Manager' OR EXISTS (SELECT 1 FROM manager_assignment_runs a WHERE a.run_id=r.id))
      ORDER BY r.id DESC LIMIT 40`).all(Math.max(...ids), new Date(Number(message.at)).toISOString(), repo);
    for (const candidate of runs) {
      const brief = String(candidate.brief).trim().toLowerCase();
      if (!/^(?:test|verify|integrate and (?:test|verify))\b.{0,200}\b(?:together|combined|jointly)\b/.test(brief)) continue;
      const commits = brief.match(/\b[a-f0-9]{12,64}\b/g) ?? [];
      if (heads.every(head => commits.some(commit => head.startsWith(commit)))) return Number(candidate.id);
    }
    return;
  }
  const match = /^(?:should|shall) (?:I|we) (?:retry|rerun) \[([^\]\n]+)\]\(\/runs\/(\d+)\)(?: once)?(?: now)?\?(?:\s|$)/i
    .exec(text.replaceAll("**", "").trim());
  if (!match) return;
  const linked = store.getRun(Number(match[2]));
  if (!linked) return;
  let source = linked;
  if (source.mode !== "command") {
    // A diagnostic often links the investigation, not the failed command.
    try {
      const ref = JSON.parse(linked.payload ?? "");
      if (!Number.isSafeInteger(ref?.run?.id)) return;
      const original = store.getRun(ref.run.id);
      if (!original || original.jobId !== ref.job?.id || original.itemId !== ref.item?.id || original.id >= linked.id) return;
      source = original;
    } catch { return; }
  }
  if (source.mode !== "command" || !["failed", "timed_out"].includes(source.status) ||
      !store.getJob(source.jobId)?.name.toLowerCase().includes(match[1]!.toLowerCase())) return;
  const receipt = store.db.prepare(`SELECT r.id FROM manager_assignment_runs a JOIN runs r ON r.id=a.run_id
    JOIN manager_assignments m ON m.id=a.assignment_id
    WHERE m.created_at>=? AND r.id>? AND r.job_id=? AND r.mode='command'
      AND (r.retry_of=? OR (r.retry_of IS NULL AND r.trigger='manual' AND r.payload IS ?))
      AND r.status<>'canceled' ORDER BY r.id LIMIT 1`).get(message.at!, linked.id, source.jobId, source.id, source.payload);
  return receipt ? Number(receipt.id) : undefined;
}

export function questionThread(store: Store, id: number): QuestionThread {
  const row = store.db.prepare(`SELECT coalesce(n.text,m.text) AS text,coalesce(n.at,m.at) AS at,m.assignment_id,q.dismissed,q.superseded_by,a.id,a.status
    FROM manager_questions q JOIN manager_messages m ON q.message_id=m.id
    LEFT JOIN manager_messages n ON n.id=q.reminder_id
    LEFT JOIN manager_assignments a ON a.id=q.answered_by WHERE q.message_id=?`).get(id);
  if (!row) throw new HttpError(404, "Question not found.");
  if (row.superseded_by) throw new HttpError(409, "There’s a newer version of this question. Open it in Needs you.");
  const handledByRun = workReceipt(store, id);
  return { id, text: String(row.text), at: Number(row.at), dismissed: !!row.dismissed,
    ...(handledByRun && { handledByRun }),
    ...(row.assignment_id && { assignmentId: Number(row.assignment_id) }),
    ...(row.id && { response: { id: Number(row.id), status: row.status as ManagerAssignment["status"] } }) };
}

export function pendingQuestions(store: Store): ReplyNeeded[] {
  const rows = store.db.prepare(`SELECT m.id,m.assignment_id,q.reminder_id,coalesce(n.at,m.at) AS at,substr(coalesce(n.text,m.text),1,1400) AS text,a.status
    FROM manager_questions q JOIN manager_messages m ON q.message_id=m.id
    LEFT JOIN manager_messages n ON n.id=q.reminder_id
    LEFT JOIN manager_assignments a ON a.id=q.answered_by
    WHERE (q.answered_by IS NULL OR a.status IN ${uncertain}) AND NOT q.dismissed AND q.superseded_by IS NULL ORDER BY coalesce(n.id,m.id) DESC`).all();
  return rows.flatMap(row => {
    const prompt = question(String(row.text));
    const runIds = references(String(row.text));
    if (prompt && runIds.length && workReceipt(store, Number(row.id))) return [];
    return prompt ? [{ messageId: Number(row.id), ...(row.reminder_id && { reminderId: Number(row.reminder_id) }), ...(runIds.length && { runIds }), ...(row.assignment_id && { assignmentId: Number(row.assignment_id) }),
      at: Number(row.at), ...prompt, ...(row.status && { detail: `Reply ${row.status}. Check what ran before continuing.` }) }] : [];
  });
}

export function dismissQuestion(store: Store, messageId: number, dismissed: boolean) {
  const changed = store.db.prepare(`UPDATE manager_questions SET dismissed=? WHERE message_id=?
    AND (answered_by IS NULL OR answered_by IN (SELECT id FROM manager_assignments WHERE status IN ${uncertain}))
    AND superseded_by IS NULL AND dismissed<>?`).run(Number(dismissed), messageId, Number(dismissed));
  if (!changed.changes) throw new HttpError(409, "This question changed. Check the Inbox again.");
  return { ok: true };
}
