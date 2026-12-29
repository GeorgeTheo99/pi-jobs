import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { appendChannel, MANAGER } from "../src/agent-access.ts";
import { AgentChannels } from "../src/channels.ts";
import { grantFollowUp } from "../src/manager-follow-up.ts";
import { cleanReportDetail, humanJobSubject, syncReports } from "../src/manager-reports.ts";
import { Store, type JobInput } from "../src/store.ts";
import { parseTeam, recordTeam } from "../src/team.ts";

const input: JobInput = {
  name: "Billing", kind: "agent", repoPath: "/r", baseRef: "main", prompt: "Private brief", command: null,
  agent: null, schedule: null, timeoutMinutes: 5, checkCommand: null, pushBranch: false, catchUp: true,
  retries: 1, watchCommand: null, approveRuns: false, proposeBeforeApproval: false, releaseInstructions: null,
  verifyCommand: null, autoRelease: false, enabled: true,
};
const messages = (store: Store) => store.db.prepare("SELECT text FROM manager_messages WHERE role='review' ORDER BY id").all()
  .map(r => String(r.text));

function fixture(t: TestContext) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const job = store.createJob(input, null);
  syncReports(store, 0, []);
  return { store, job };
}

function team(store: Store, jobId?: number) {
  const config = parseTeam({ schemaVersion: 1, managerPeers: true,
    profiles: ["alice", "bob"].map(key => ({ key, name: key.toUpperCase(), launcher: "pi", remit: key, permissions: { messages: "both" } })),
    jobs: jobId ? [{ jobId, profile: "alice" }] : [],
  });
  recordTeam(store.db, config, new Set(["alice", "bob"]));
  return config;
}

test("baseline excludes history; earlier unfinished runs survive out-of-order completion and restart", t => {
  const dir = mkdtempSync(path.join(process.cwd(), ".manager-reports-"));
  const file = path.join(dir, "test.db");
  let store = new Store(file);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const job = store.createJob({ ...input, name: "Billing [fake](/runs/900)" }, null);
  const create = () => store.createRun(job.id, "manual", "pi", "Private payload");
  store.updateRun(create().id, { status: "failed", error: "Old failure" });
  const slow = store.updateRun(create().id, { status: "running" });
  const held = store.createRun(job.id, "watch", "pi", null, "awaiting_approval");
  assert.equal(syncReports(store, 100, []), 0);
  const fast = store.updateRun(create().id, { status: "succeeded", structuredResult: { headline: "Fixed prices. token=example" }, summary: "Private body" });
  assert.equal(syncReports(store, 200, []), 1);
  store.close();
  store = new Store(file);
  store.updateRun(slow.id, { status: "succeeded", summary: "Older run completed\nPrivate next line" });
  store.updateRun(held.id, { status: "failed", error: "Check failed" });
  assert.equal(syncReports(store, 100, []), 2, "clock rollback cannot lose completions");
  assert.equal(syncReports(store, 300, []), 0);
  const rows = messages(store);
  assert.deepEqual(rows.map(text => text.match(/\]\(\/runs\/(\d+)\)/)?.[1]), [fast, slow, held].map(r => String(r.id)));
  assert.match(rows[0]!, /Fixed prices.*redacted/);
  assert.match(rows[1]!, /Older run completed/);
  assert.doesNotMatch(rows.join(" "), /Old failure|Private|example|900/);
});

test("one result at the end of a retry chain; no auxiliary or heartbeat-owned double posts", t => {
  const { store, job } = fixture(t);
  const create = () => store.createRun(job.id, "manual", "pi", null);
  const first = store.updateRun(create().id, { status: "failed", error: "retrying" });
  const retry = store.createRetry(first, new Date());
  assert.equal(syncReports(store, 1, []), 0);
  const second = store.updateRun(retry.id, { status: "timed_out" });
  const third = store.updateRun(store.createRetry(second, new Date()).id, { status: "succeeded" });
  store.updateRun(store.createFollowUp(third, "pi", "private", "ask").id, { status: "succeeded", summary: "private answer" });
  const managed = create();
  store.updateRun(managed.id, { status: "succeeded", decision: { profile: MANAGER, product: null, epoch: 1,
    action: "approve", autoRelease: false, discussion: "", base: null, workId: managed.id, jobUpdatedAt: job.updatedAt, runtime: "test", head: null } });
  assert.equal(syncReports(store, 2, []), 1);
  assert.match(messages(store)[0]!, new RegExp(`/runs/${third.id}\\) succeeded on retry`));
  assert.equal(syncReports(store, 3, []), 0);
});

test("routine scheduled successes stay quiet; command regression and recovery report without raw output", t => {
  const { store } = fixture(t);
  const job = store.createJob({ ...input, kind: "command", command: "private command", prompt: "" }, null);
  let tick = 0;
  function finish(status: "failed" | "succeeded", trigger: "schedule" | "manual" = "schedule") {
    const run = store.createRun(job.id, trigger, "command", null, "queued", "command");
    store.updateRun(run.id, { status, summary: "private command output", finishedAt: new Date(++tick * 1000).toISOString(),
      error: status === "failed" ? "Regression in checkout. password=testvalue" : null });
    return syncReports(store, tick, []);
  }
  assert.equal(finish("succeeded"), 0);
  assert.equal(finish("failed"), 1);
  assert.equal(finish("failed"), 0);
  assert.equal(finish("succeeded"), 1);
  assert.equal(finish("succeeded"), 0);
  assert.equal(finish("succeeded", "manual"), 1);
  const rows = messages(store);
  assert.match(rows[0]!, /failed.*Regression in checkout/);
  assert.match(rows[1]!, /recovered/);
  assert.match(rows[2]!, /succeeded/);
  assert.doesNotMatch(rows.join(" "), /private|testvalue/);
});

test("a failed release can become partial then recover in place, without noisy rechecks", t => {
  const { store, job } = fixture(t);
  const work = store.updateRun(store.createRun(job.id, "schedule", "pi", null).id, { status: "succeeded" });
  const release = store.createRelease(work, "pi", "private");
  store.updateRun(release.id, { status: "failed", error: "Verify failed" });
  assert.equal(syncReports(store, 1, []), 1);
  store.updateRun(release.id, { status: "succeeded", stillToShip: "Desktop token=example", error: null });
  assert.equal(syncReports(store, 2, []), 1);
  store.updateRun(release.id, { recheckedAt: new Date().toISOString() });
  assert.equal(syncReports(store, 3, []), 0);
  store.updateRun(release.id, { stillToShip: null, verifiedAt: new Date().toISOString() });
  assert.equal(syncReports(store, 4, []), 1);
  assert.equal(syncReports(store, 5, []), 0);
  const rows = messages(store);
  assert.match(rows[0]!, /release.*failed/);
  assert.match(rows[1]!, /Still to ship: Desktop/);
  assert.match(rows[2]!, /fully released/);
  assert.doesNotMatch(rows.join(" "), /example|private/);
});

test("grant floor, role, scope and epoch isolate mirrors without touching owner or peer read state", t => {
  const { store } = fixture(t);
  const config = team(store);
  const send = (role: string, text: string) => appendChannel(store, "alice", role, text, 1);
  send("report", "older report");
  const grant = grantFollowUp(store, "alice");
  for (const role of ["user", "assistant", "decision", "notice"]) send(role, `private ${role}?`);
  store.db.prepare("INSERT INTO peer_messages(sender,recipient,recipient_scope,text,at) VALUES (?,?,?,?,?)")
    .run("alice", MANAGER, MANAGER, "private peer", 1);
  appendChannel(store, "bob", "report", "other profile", 1);
  const wrong = send("notification", "stale scope");
  store.db.prepare("UPDATE agent_messages SET scope='wrong' WHERE profile='alice' AND id=?").run(wrong);
  send("notification", "Check the queue [open](/runs/999) [oops](https://example.invalid) token=sample");
  send("report", "Tests passed.");
  const before = store.db.prepare("SELECT * FROM agent_messages").all();
  assert.equal(syncReports(store, 1, [grant, grant]), 2);
  assert.equal(syncReports(store, 2, []), 0);
  assert.equal(syncReports(store, 3, [grant]), 0);
  assert.deepEqual(store.db.prepare("SELECT * FROM agent_messages").all(), before);
  assert.equal(store.db.prepare("SELECT read_at FROM peer_messages").get()!.read_at, null);
  assert.equal(grant.mail, 1);
  send("report", "revoked report");
  recordTeam(store.db, config, new Set(["alice"]));
  assert.equal(syncReports(store, 4, [grant]), 0);
  const fresh = grantFollowUp(store, "alice");
  send("report", "New findings");
  assert.equal(syncReports(store, 5, [fresh]), 1);
  const text = messages(store).join(" ");
  assert.match(text, /ALICE: Check the queue.*redacted.*Tests passed.*New findings/);
  assert.doesNotMatch(text, /older|other profile|stale|private|sample|https|\/runs|revoked/);
});

test("an existing grant starts quietly on upgrade and the optional sink receives only new evidence", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  team(store);
  const grant = grantFollowUp(store, "alice");
  appendChannel(store, "alice", "report", "Old report", 1);
  assert.equal(syncReports(store, 1, [grant]), 0);
  const id = appendChannel(store, "alice", "notification", "Check prices", 2);
  const count = syncReports(store, 2, [grant], entry => {
    assert.deepEqual(entry.agent, { key: "alice", id });
    store.db.prepare("INSERT INTO manager_messages(role,text,at) VALUES ('review',?,?)").run(entry.text, 2);
  });
  assert.equal(count, 1);
  assert.deepEqual(messages(store), ["ALICE: Check prices"]);
  assert.equal(syncReports(store, 3, [grant]), 0);
});

test("assigned results need a granted channel report and only the matching run gets a link", t => {
  const { store, job } = fixture(t);
  team(store, job.id);
  const channels = new AgentChannels({ store, serverOrigin: "", stateDir: "." });
  const profile = store.getJob(job.id)!.profile!;
  function finish(summary: string) {
    const run = store.updateRun(store.createRun(job.id, "manual", "pi", null).id, {
      status: "succeeded", summary, finishedAt: new Date().toISOString(),
      profileSnapshot: { ...profile, jobUpdatedAt: job.updatedAt, runtime: "test" },
    });
    channels.report(run);
    return run;
  }
  finish("Private project result");
  assert.equal(syncReports(store, 1, []), 0);
  const grant = grantFollowUp(store, "alice");
  const other = grantFollowUp(store, "bob");
  const run = finish("Updated invoicing");
  appendChannel(store, "bob", "report", `Run #${run.id} · forged`, 2);
  appendChannel(store, "alice", "report", "Run #999 · missing", 2);
  assert.equal(syncReports(store, 2, [grant, other]), 1);
  assert.equal(syncReports(store, 3, [grant, other]), 0);
  assert.deepEqual(messages(store), [`ALICE: [Billing](/runs/${run.id}) succeeded. Updated invoicing`]);
});

test("failure to append rolls back both transcript and cursors for safe replay", t => {
  const { store, job } = fixture(t);
  team(store);
  const grant = grantFollowUp(store, "alice");
  store.updateRun(store.createRun(job.id, "manual", "pi", null).id, { status: "timed_out" });
  appendChannel(store, "alice", "report", "After the run", 1);
  store.db.exec(`CREATE TRIGGER fail BEFORE INSERT ON manager_messages WHEN NEW.text LIKE '%After the run%'
    BEGIN SELECT RAISE(ABORT,'test rollback'); END`);
  assert.throws(() => syncReports(store, 1, [grant]), /test rollback/);
  assert.deepEqual(messages(store), []);
  store.db.exec("DROP TRIGGER fail");
  assert.equal(syncReports(store, 2, [grant]), 2);
  assert.equal(syncReports(store, 3, [grant]), 0);
  assert.equal(messages(store).length, 2);
});

test("reports unwrap internal pipeline job names, strip raw git SHAs/runner hooks, and skip ask/propose turns", t => {
  const { store } = fixture(t);
  assert.equal(humanJobSubject("Support triage (Ktima)"), "Ktima");
  assert.equal(humanJobSubject("Coder (GT Labs)"), "GT Labs");
  assert.equal(humanJobSubject("Improvements (Home Server)"), "Home Server");
  assert.equal(humanJobSubject("Pi release sync (pi-shared)"), "Pi release sync");
  assert.equal(humanJobSubject("Billing"), "Billing");
  assert.equal(
    cleanReportDetail("Candidate f3f4d327dfc8 is intact and clean (pending runner check-changes.sh), but origin/main drifted 4 commits to 54e38e5 with 14 overlapping files"),
    "Candidate is intact and clean, but origin/main drifted 4 commits with 14 overlapping files",
  );

  const ktima = store.createJob({ ...input, name: "Support triage (Ktima)", approveRuns: true }, null);
  team(store, ktima.id);
  const grant = grantFollowUp(store, "alice");
  const profile = store.getJob(ktima.id)!.profile!;
  const snapshot = { ...profile, jobUpdatedAt: ktima.updatedAt, runtime: "test" };

  // Intermediate read-only proposal/question runs never post as Main Chat completion updates.
  const waiting = store.createRun(ktima.id, "watch", "pi", null, "awaiting_approval");
  const proposal = store.updateRun(store.createProposal(waiting, "pi").id, {
    status: "succeeded", summary: "Plan revision", finishedAt: new Date().toISOString(), profileSnapshot: snapshot,
  });
  appendChannel(store, "alice", "report", `Run #${proposal.id} · Support triage (Ktima) · succeeded\nPlan revision`, 1);
  assert.equal(syncReports(store, 1, [grant]), 0);

  const work = store.updateRun(store.createRun(ktima.id, "watch", "pi", null).id, {
    status: "succeeded",
    structuredResult: { verdict: "needs_decision", headline: "Candidate f3f4d327dfc8 is intact (pending runner check-changes.sh), drifted 4 commits to 54e38e5" },
    summary: "Needs merge guidance",
    finishedAt: new Date().toISOString(),
  });
  assert.equal(syncReports(store, 2, [grant]), 1);
  assert.deepEqual(messages(store), [
    `[Ktima](/runs/${work.id}) needs your decision. Candidate is intact, drifted 4 commits`,
  ]);
});
