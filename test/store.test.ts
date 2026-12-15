import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Store, type Chat, type ChatAction } from "../src/store.ts";

test("opening a database from before push_branch/pushed_to and catch-up/retries adds the columns", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "old.db");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, repo_path TEXT NOT NULL,
      base_ref TEXT NOT NULL, prompt TEXT NOT NULL, agent TEXT, schedule TEXT, webhook_token TEXT,
      timeout_minutes INTEGER NOT NULL, check_command TEXT, enabled INTEGER NOT NULL, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL);
    CREATE TABLE runs (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL, trigger TEXT NOT NULL,
      status TEXT NOT NULL, agent TEXT NOT NULL, payload TEXT, branch TEXT, worktree TEXT, base_commit TEXT,
      head_commit TEXT, commits INTEGER, exit_code INTEGER, check_status TEXT, error TEXT, created_at TEXT NOT NULL,
      started_at TEXT, finished_at TEXT);
    INSERT INTO jobs VALUES (1, 'Old', '/r', 'main', 'p', NULL, NULL, NULL, 30, NULL, 1, 'x', 'x');`);
  old.close();
  const store = new Store(file);
  t.after(() => store.close());
  assert.equal(store.getJob(1)?.pushBranch, false);
  assert.equal(store.getJob(1)?.catchUp, true);
  assert.equal(store.getJob(1)?.retries, 2);
  assert.equal(store.getJob(1)?.lastFiredAt, null);
  assert.equal(store.getJob(1)?.folder, null);
  const run = store.createRun(1, "manual", "pi", null);
  assert.equal(run.pushedTo, null);
  assert.equal(run.attempt, 1);
  assert.equal(run.retryOf, null);
});

test("a job's streak of failed scheduled runs counts each run by its last attempt, back to the last success", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const input = { name: "j", kind: "command", command: "true", repoPath: "/r", baseRef: "", prompt: "", agent: null, schedule: "0 * * * *", timeoutMinutes: 5,
    checkCommand: null, pushBranch: false, catchUp: true, retries: 1, watchCommand: null, approveRuns: false, proposeBeforeApproval: false, releaseInstructions: null,
    verifyCommand: null, autoRelease: false, enabled: true } as const;
  const job = store.createJob(input, null);
  const other = store.createJob(input, null);
  const finish = (trigger: "schedule" | "manual", status: "succeeded" | "failed" | "timed_out" | "canceled", at: string, jobId = job.id) =>
    store.updateRun(store.createRun(jobId, trigger, "command", null, "queued", "command").id, { status, finishedAt: at });
  const ok = finish("schedule", "succeeded", "2026-11-25T01:00:00.000Z");
  assert.deepEqual(store.scheduleStreak(ok), { failed: 0, since: null, last: null });
  assert.equal(store.scheduleStreak(finish("manual", "failed", "2026-11-25T01:30:00.000Z")), null, "not from the schedule");
  const first = finish("schedule", "failed", "2026-11-25T02:00:00.000Z");
  assert.deepEqual(store.scheduleStreak(first), { failed: 0, since: null, last: null }, "the first failure after a success");
  // Its retry succeeding would end the streak; failing, the item counts once.
  store.updateRun(store.createRetry(first, new Date()).id, { status: "failed", finishedAt: "2026-11-25T02:05:00.000Z" });
  finish("schedule", "canceled", "2026-11-25T03:00:00.000Z");
  const elsewhere = finish("schedule", "succeeded", "2026-11-25T03:30:00.000Z", other.id);
  finish("schedule", "timed_out", "2026-11-25T04:00:00.000Z");
  const latest = finish("schedule", "failed", "2026-11-25T05:00:00.000Z");
  assert.deepEqual(store.scheduleStreak(latest), { failed: 2, since: "2026-11-25T02:05:00.000Z", last: "2026-11-25T04:00:00.000Z" });
  assert.deepEqual([...store.succeededItems()], [[job.id, ok.itemId], [other.id, elsewhere.itemId]]);
  const fixed = finish("manual", "succeeded", "2026-11-25T06:00:00.000Z");
  assert.deepEqual(store.scheduleStreak(finish("schedule", "failed", "2026-11-25T07:00:00.000Z")), { failed: 0, since: null, last: null }, "Run now succeeded: the next failure is a new one");
  assert.equal(store.succeededItems().get(job.id), fixed.itemId);
});

function itemChats(store: Store) {
  const job = store.createJob(
    { name: "Triage", kind: "agent", command: null, repoPath: "/r", baseRef: "main", prompt: "p", agent: null, schedule: null, timeoutMinutes: 5,
      checkCommand: null, pushBranch: false, catchUp: true, retries: 0, watchCommand: null, approveRuns: false, proposeBeforeApproval: false,
      releaseInstructions: null, verifyCommand: null, autoRelease: false, enabled: true },
    null,
  );
  const run = store.createRun(job.id, "watch", "pi", null);
  const chat = (scope: Partial<Chat> = {}) =>
    store.createChat({ title: "Same title", jobId: null, runId: null, agent: "pi", sessionId: null, ...scope }).id;
  const turn = (id: number, ...actions: Partial<ChatAction>[]) => store.updateTurn(store.createTurn(id, "Investigate").id, {
    status: "succeeded",
    reply: `Released run #${run.id} externally`,
    actions: actions.map((action) => ({
      type: "start_session", args: {}, title: "Start session", changes: [], risky: true, basis: null, status: "applied", result: null, error: null, ...action,
    })),
  });
  return { run, chat, turn };
}

test("item chats follow applied child sessions beyond recent-chat limits, once per chat even with stale or cyclic links", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { run, chat, turn } = itemChats(store);
  const followUp = store.createFollowUp(run, "pi", "go");
  const parent = chat({ runId: followUp.id });
  const child = chat({ cwd: "/r", mode: "manage" });
  const grandchild = chat({ cwd: "/r", mode: "directory" });
  const deleted = chat();
  const unrelated = chat();
  turn(parent,
    { resultChatId: child }, { resultChatId: deleted }, { resultChatId: parent },
    { status: "proposed", resultChatId: unrelated }, { status: "failed", resultChatId: unrelated }, { result: `Started chat #${unrelated}` },
  );
  turn(child, { resultChatId: grandchild }, { resultChatId: grandchild });
  turn(grandchild, { resultChatId: parent });
  turn(unrelated, { result: `Released run #${run.id}` });
  store.deleteChat(deleted);
  for (let i = 0; i < 101; i++) chat();
  const newer = Array.from({ length: 11 }, () => chat({ runId: run.id }));
  const related = store.chatsForItem(run.itemId);
  assert.equal(related.length, newer.length + 3);
  assert.deepEqual(related.filter(({ id }) => !newer.includes(id)).sort((a, b) => a.id - b.id), [
    { id: parent, linkedRunIds: [followUp.id], title: "Same title", updatedAt: store.getChat(parent)!.updatedAt, actions: [] },
    { id: child, title: "Same title", updatedAt: store.getChat(child)!.updatedAt, actions: [], viaChatId: parent },
    { id: grandchild, title: "Same title", updatedAt: store.getChat(grandchild)!.updatedAt, actions: [], viaChatId: child },
  ]);
  assert.deepEqual(store.chatsForItem(run.itemId, 1).map((c) => c.id), [newer.at(-1)]);
  assert.deepEqual(store.chatsForJob(run.jobId), related);
  assert.deepEqual(store.chatOrigin(child), { chatId: parent, runId: followUp.id, jobId: null });
  assert.equal(store.chatOrigin(unrelated), undefined);
  assert.deepEqual(store.itemRuns(run.itemId), [run, followUp], "a chat report isn't a tracked release");
});

test("shared selections, source chats, action-only links and ambiguous children stay references, not roots for other conversations", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { run, chat, turn } = itemChats(store);
  const other = store.createRun(run.jobId, "manual", "pi", null);
  const selection = chat({ runIds: [run.id, other.id] });
  const inbox = chat({ inbox: true, runIds: [run.id] });
  const source = chat();
  store.updateRun(run.id, { sourceChatId: source });
  const actionOnly = chat();
  turn(actionOnly, { type: "approve_run", args: { runId: run.id }, result: "Approved" });
  const parent = chat({ runId: run.id });
  const foreign = chat({ runId: other.id });
  const ambiguous = chat();
  turn(parent, { resultChatId: ambiguous }, { resultChatId: foreign });
  turn(foreign, { resultChatId: ambiguous });
  const mixed = chat({ runId: run.id });
  store.updateRun(other.id, { sourceChatId: mixed });
  for (const id of [selection, inbox, source, actionOnly, ambiguous, mixed]) turn(id, { resultChatId: chat() });
  const related = store.chatsForItem(run.itemId);
  assert.deepEqual(related.map((c) => c.id).sort((a, b) => a - b), [selection, inbox, source, actionOnly, parent, ambiguous, mixed]);
  assert.ok(related.every((c) => c.viaChatId === undefined));
  assert.equal(store.chatOrigin(ambiguous), undefined);
  for (const id of [source, actionOnly, selection]) {
    assert.deepEqual(related.find((c) => c.id === id)?.linkedRunIds, [run.id]);
  }
  assert.deepEqual(related.find((c) => c.id === actionOnly)?.actions, ["Approved"]);
});

test("tokens are stored hashed and authenticate by secret", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { token, secret } = store.createToken("laptop");
  assert.equal(store.authenticate(secret)?.id, token.id);
  assert.equal(store.authenticate(`${secret}x`), null);
  const raw = JSON.stringify(store.db.prepare("SELECT * FROM api_tokens").all());
  assert.ok(!raw.includes(secret));
  assert.ok(store.deleteToken(token.id));
  assert.equal(store.authenticate(secret), null);
});

test("runs from before items were stored get their item from the run they retry or follow up on", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "items.db");
  const first = new Store(file);
  const job = first.createJob(
    { name: "j", kind: "agent", command: null, repoPath: dir, baseRef: "main", prompt: "p", agent: null, schedule: null, timeoutMinutes: 5, checkCommand: null,
      pushBranch: false, catchUp: true, retries: 0, watchCommand: null, approveRuns: false, proposeBeforeApproval: false, releaseInstructions: null, verifyCommand: null, autoRelease: false, enabled: true },
    null,
  );
  const root = first.createRun(job.id, "watch", "pi", null);
  const followUp = first.createFollowUp(root, "pi", "go");
  const retry = first.createRetry(followUp, new Date());
  const other = first.createRun(job.id, "manual", "pi", null);
  assert.deepEqual([root, followUp, retry, other].map((r) => r.itemId), [root.id, root.id, root.id, other.id]);
  first.db.exec("UPDATE runs SET item_id = NULL");
  first.close();

  const reopened = new Store(file);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.itemRuns(root.id).map((r) => r.id), [root.id, followUp.id, retry.id]);
  assert.deepEqual(reopened.itemRuns(other.id).map((r) => r.id), [other.id]);
  assert.equal(reopened.getRun(retry.id)!.mode, "change");
  assert.equal(statSync(file).mode & 0o777, 0o600, "SQLite database stays owner-only even under umask 022");
});

test("legacy ship_command jobs and ship-mode runs migrate cleanly to releaseInstructions and release mode", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "legacy-ship.db");
  const first = new Store(file);
  const job = first.createJob(
    { name: "Legacy ship", kind: "agent", command: null, repoPath: dir, baseRef: "main", prompt: "p", agent: null, schedule: null, timeoutMinutes: 5, checkCommand: null,
      pushBranch: false, catchUp: true, retries: 0, watchCommand: null, approveRuns: false, proposeBeforeApproval: false, releaseInstructions: null, verifyCommand: null, autoRelease: false, enabled: true },
    null,
  );
  const root = first.createRun(job.id, "manual", "pi", null);
  const rel = first.createRelease(root, "pi", "scripts/ship.sh");
  first.db.exec(`UPDATE jobs SET ship_command = '  scripts/ship.sh --prod  ', release_instructions = NULL WHERE id = ${job.id};
    UPDATE runs SET mode = 'ship' WHERE id = ${rel.id};`);
  first.close();

  const migrated = new Store(file);
  t.after(() => migrated.close());
  assert.equal(migrated.getJob(job.id)?.releaseInstructions, "Run: scripts/ship.sh --prod");
  assert.equal(migrated.getRun(rel.id)?.mode, "release");
});

test("job folders list, organize, rename, merge, and unfile atomically", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const base = {
    kind: "command" as const,
    command: "true",
    repoPath: "/r",
    baseRef: "",
    prompt: "",
    agent: null,
    schedule: null,
    timeoutMinutes: 5,
    checkCommand: null,
    pushBranch: false,
    catchUp: true,
    retries: 0,
    watchCommand: null,
    approveRuns: false,
    proposeBeforeApproval: false,
    releaseInstructions: null,
    verifyCommand: null,
    autoRelease: false,
    enabled: true,
  };
  const a = store.createJob({ ...base, name: "A", folder: "Support" }, null);
  const b = store.createJob({ ...base, name: "B", folder: null }, null);
  const c = store.createJob({ ...base, name: "C", folder: "backups" }, null);

  assert.deepEqual(store.listFolders(), ["backups", "Support"]);

  const organized = store.organizeJobs([
    { jobId: a.id, folder: "Support" }, // unchanged
    { jobId: b.id, folder: "Finance" },
    { jobId: c.id, folder: "Backups" },
  ]);
  assert.deepEqual(
    organized.map((j) => [j.id, j.folder]),
    [
      [b.id, "Finance"],
      [c.id, "Backups"],
    ],
  );
  assert.deepEqual(store.listFolders(), ["Backups", "Finance", "Support"]);

  // Rename Support -> Operations, then merge Finance into Operations.
  assert.equal(store.renameFolder("Support", "Operations").length, 1);
  assert.equal(store.getJob(a.id)?.folder, "Operations");
  assert.equal(store.renameFolder("Finance", "Operations").length, 1);
  assert.deepEqual(store.listFolders(), ["Backups", "Operations"]);

  // Removing a folder unfiles its jobs without deleting them.
  assert.equal(store.renameFolder("Operations", null).length, 2);
  assert.equal(store.getJob(a.id)?.folder, null);
  assert.equal(store.getJob(b.id)?.folder, null);
  assert.deepEqual(store.listFolders(), ["Backups"]);
});
