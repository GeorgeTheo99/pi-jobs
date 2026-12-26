import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { buildDigest, digestItem, formatDigest, MAX_UNDECIDED } from "../src/digest.ts";
import type { Run, RunMode } from "../src/store.ts";
import { listFindings, publishReport } from "../src/workspace-reports.ts";
import { setup } from "./helpers.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-25T10:00:00Z");
const daysAgo = (days: number) => new Date(NOW - days * DAY).toISOString();

function fixture(t: TestContext) {
  const { root, store, jobInput, cleanup } = setup();
  t.after(cleanup);
  const state = path.join(root, "state");
  const job = store.createJob(jobInput({ name: "Support" }), null).id;
  const reviewer = store.createJob(jobInput({ name: "Improver" }), null).id;
  const at = (id: number, days: number) =>
    store.db.prepare("UPDATE runs SET created_at=?, finished_at=? WHERE id=?").run(daysAgo(days), daysAgo(days), id);
  const run = (days: number, patch: Partial<Run> = {}, options: { jobId?: number; mode?: RunMode } = {}) => {
    const created = store.createRun(options.jobId ?? job, "manual", "pi", null, "queued");
    if (options.mode) store.db.prepare("UPDATE runs SET mode=? WHERE id=?").run(options.mode, created.id);
    store.updateRun(created.id, patch);
    at(created.id, days);
    return created.id;
  };
  const report = (days: number, keys: string[]) => {
    const id = run(days, { status: "succeeded" }, { jobId: reviewer });
    const output = path.join(root, `output-${id}`);
    mkdirSync(output);
    writeFileSync(path.join(output, "report.md"), "why");
    writeFileSync(path.join(output, "manifest.json"), JSON.stringify({ schemaVersion: 1, title: "Review", outcome: "issues", report: "report.md",
      artifacts: [], findings: keys.map((key) => ({ key, title: `Fix ${key}`, detail: "Because", evidence: [] })), verified: [] }));
    publishReport(store, state, store.getRun(id)!, output, false);
    return id;
  };
  const handoff = (itemId: number, sessionId: string, days: number, note: string | null = null) => {
    const { id } = store.createHandoff({ jobId: job, itemId, runId: itemId, kind: "item", agent: "pi", cwd: root, branch: null, worktree: null,
      handoffFile: "/x.md", tmuxSession: "s", tmuxWindowId: "@1", tmuxTarget: "s:1", tmuxWindowName: "w", note, requestedBy: null, sessionId });
    store.db.prepare("UPDATE handoffs SET created_at=? WHERE id=?").run(daysAgo(days), id);
    return id;
  };
  const session = (profile: string, id: string, entries: unknown[], tail = "") => {
    const dir = path.join(root, profile, "agent", "sessions", "--repo--");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `2026-12-20T00-00-00-000Z_${id}.jsonl`), entries.map((e) => JSON.stringify(e)).join("\n") + tail);
  };
  const digest = (days = 14) => buildDigest(path.join(state, "pi-jobs.db"), { days, jobId: reviewer, now: new Date(NOW), home: root });
  return { store, job, reviewer, run, report, handoff, session, digest };
}

test("failures with one cause are counted by item, newest first, without old ones or the reviewer's own", (t) => {
  const { store, job, reviewer, run, digest } = fixture(t);
  const failed = (days: number, error: string, jobId = job) => run(days, { status: "failed", error }, { jobId });
  const first = failed(3, "The check command failed: \u001b[31mError\u001b[39m: took 5000 ms");
  const retry = failed(2, "The check command failed: \u001b[31mError\u001b[39m: took 7000 ms");
  store.db.prepare("UPDATE runs SET item_id=? WHERE id=?").run(first, retry);
  const other = failed(1, "The check command failed: \u001b[31mError\u001b[39m: took 9 ms");
  failed(1, `The check command failed: missing token ${"a1".repeat(20)}`);
  failed(20, "The check command failed: long ago");
  failed(1, "The check command failed: reviewer", reviewer);
  const { failures, jobs } = digest();
  assert.equal(failures.length, 2);
  assert.deepEqual({ ...failures[0], kind: "" }, {
    cause: "The check command failed: Error: took 9 ms", kind: "", jobIds: [job], items: 2, first: daysAgo(3), last: daysAgo(1), runIds: [other, retry, first],
  });
  assert.equal(failures[1]!.cause, "The check command failed: missing token [redacted]");
  assert.deepEqual(jobs.map((j) => j.name), ["Support"]);
});

test("messages are the owner's words from items and Pi sessions; approvals, prompts and secrets are left out", (t) => {
  const { run, handoff, session, digest } = fixture(t);
  const item = run(5, { status: "succeeded", instructions: "Keep it on this device only. Proceed." });
  run(5, { instructions: "Approved, proceed and release." });
  run(5, { instructions: "Release it as documented" }, { mode: "release" });
  run(5, { instructions: "Investigate the submission and recommend a solution." }, { mode: "propose" });
  // Opened before the window, still used in it.
  handoff(item, "aaaa-1", 30, "An old note");
  handoff(item, "bbbb-2", 2, "Look at the map too");
  handoff(item, "gone-3", 2);
  const user = (days: number, content: unknown) => ({ type: "message", timestamp: daysAgo(days), message: { role: "user", content } });
  session(".pi", "aaaa-1", [
    user(4, [{ type: "text", text: '<file name="/handoff.md">generated' }]), user(3, [{ type: "text", text: "Why did you ask me\nagain?" }]), user(20, "Too old"),
    { type: "message", timestamp: daysAgo(3), message: { role: "assistant", content: 'says "role":"user"' } },
  ], '\n{"type":"message","message":{"role":"user"');
  session(".pi-claude", "bbbb-2", [user(1, `Use key abcdefghij0123456789${"Z".repeat(20)} here`)]);
  session(".pi", "unrelated", [user(1, "Private and not about pi-jobs")]);
  const { messages, omitted } = digest();
  assert.deepEqual(messages.map((m) => [m.source, m.text]), [
    ["pi", "Use key [redacted] here"], ["pi", "Look at the map too"], ["pi", "Why did you ask me again?"], ["item", "Keep it on this device only. Proceed."],
  ]);
  assert.deepEqual(messages[0]!.itemIds, [item]);
  assert.equal(omitted.approvals, 1);
  assert.equal(omitted.sessionsNotFound, 1);
});

test("dismissed items show what was proposed, ahead of the ones Pi closed", (t) => {
  const { store, run, handoff, digest } = fixture(t);
  const dismissed = run(3, { status: "canceled" });
  const proposal = run(3, { status: "succeeded", summary: "**Add a banner**\n\nDetails" }, { mode: "propose" });
  store.db.prepare("UPDATE runs SET item_id=? WHERE id=?").run(dismissed, proposal);
  const byPi = run(1, { status: "canceled" });
  store.db.prepare("INSERT INTO handoff_reports(handoff_id, message, created_at) VALUES (?,?,?)").run(handoff(byPi, "s-1", 1), "Closed by Pi: no fix needed", daysAgo(1));
  run(1, { status: "canceled", startedAt: daysAgo(1) });
  assert.deepEqual(digest().closedItems.map((c) => [c.itemId, c.proposed, c.outcome]), [
    [dismissed, "Add a banner", null], [byPi, null, "Closed by Pi: no fix needed"],
  ]);
});

test("a finished improvement falls due once, and leaves the Inbox while its work is under way", (t) => {
  const { store, reviewer, run, report, handoff, digest } = fixture(t);
  report(30, ["tests/clock", "tests/port"]);
  const finding = (key: string) => digest().improvements.find((i) => i.key === key)!;
  const link = (key: string, itemId: number) => store.db.prepare("UPDATE workspace_findings SET item_id=? WHERE key=?").run(itemId, key);
  assert.deepEqual(listFindings(store).map((f) => f.key), ["tests/clock", "tests/port"]);

  const released = run(29, { status: "succeeded" });
  link("tests/clock", released);
  assert.deepEqual(listFindings(store).map((f) => f.key), ["tests/port"], "its work item stands for it");
  assert.equal(listFindings(store, reviewer).length, 2, "the job still lists it");
  assert.equal(finding("tests/clock").followUpDue, false, "nothing was released yet");
  const release = run(13, { status: "succeeded" }, { mode: "release" });
  store.db.prepare("UPDATE runs SET item_id=? WHERE id=?").run(released, release);
  assert.equal(finding("tests/clock").followUpDue, false, "too soon");
  store.db.prepare("UPDATE runs SET finished_at=? WHERE id=?").run(daysAgo(15), release);
  assert.equal(finding("tests/clock").followUpDue, true);

  const inPi = run(29, { status: "canceled", closedAt: daysAgo(16) });
  store.db.prepare("INSERT INTO handoff_reports(handoff_id, message, created_at) VALUES (?,?,?)").run(handoff(inPi, "s-1", 16), "Closed by Pi: released", daysAgo(16));
  link("tests/port", inPi);
  assert.equal(finding("tests/port").followUpDue, true, "work finished in Pi counts");
  assert.match(digestItem(digest())!.id, /\/\d+,\d+$/);

  report(0, ["tests/clock"]);
  assert.equal(finding("tests/clock").followUpDue, false, "reporting it again records the follow-up");
  assert.deepEqual(listFindings(store).map((f) => f.key), ["tests/clock"], "and brings the result to the Inbox");
});

test("flow traffic enriches a digest without copying instruction text or creating another trigger", (t) => {
  const { store, job, run, digest } = fixture(t);
  const flow = { steps: [{ id: "analyze", label: "Private step", instruction: "Private instruction", next: [] }] };
  store.updateJob(job, { ...store.getJob(job)!, flow }, null);
  const id = run(2, { status: "succeeded", flowSnapshot: flow, structuredResult: { flowReport: { path: ["analyze"], note: "Private note" } } });
  run(1, { status: "succeeded", flowSnapshot: flow });
  run(1, { status: "succeeded", flowSnapshot: { steps: [{ ...flow.steps[0]!, label: "Other" }] } });
  const report = digest();
  assert.deepEqual(report.flows, [{ jobId: job, finished: 2, reported: 1, revisited: 0, departed: 0, runIds: [id] }]);
  assert.doesNotMatch(formatDigest(report), /Private (step|instruction|note)/);
  assert.equal(digestItem(report), null);
});

test("a review starts only for new evidence, and not while enough proposals wait", (t) => {
  const { run, report, digest } = fixture(t);
  assert.equal(digestItem(digest()), null);
  run(12, { status: "failed", error: "The check command failed: older" });
  run(2, { status: "failed", error: "The check command failed: newer" });
  const item = digestItem(digest())!;
  assert.equal(digestItem(digest(10))!.id, item.id, "old evidence leaving the window isn't news");
  run(1, { status: "failed", error: "The check command failed: newer" });
  assert.notEqual(digestItem(digest())!.id, item.id);
  report(0, Array.from({ length: MAX_UNDECIDED }, (_, i) => `proposal/${i}`));
  assert.equal(digestItem(digest()), null);
  assert.deepEqual(JSON.parse(formatDigest(digest())), JSON.parse(JSON.stringify(digest())));
});
