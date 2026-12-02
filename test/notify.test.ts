import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { Notifier, finishedNotification } from "../src/notify.ts";
import { DESKTOP_NOTIFY_COMMAND, LEGACY_DESKTOP_NOTIFY_COMMAND, Store, type Job, type Run, type Streak } from "../src/store.ts";

const run = (overrides: Partial<Run>): Run =>
  ({ id: 3, jobId: 1, mode: "change", status: "succeeded", commits: 0, checkStatus: null, summary: null, error: null, ...overrides }) as Run;
const job = { id: 1, name: "Triage", autoRelease: false } as Job;

test("finished runs notify only when they need the owner", () => {
  assert.equal(finishedNotification(run({ summary: "Implemented it", commits: 1 }), job, false)?.event, "review");
  assert.equal(finishedNotification(run({ summary: "Verdict: needs the owner's decision" }), job, false)?.event, "decision");
  assert.equal(finishedNotification(run({ status: "failed", error: "boom" }), job, false)?.event, "failed");
  assert.equal(finishedNotification(run({ status: "failed" }), job, true), null, "a retry is coming");
  assert.equal(finishedNotification(run({ mode: "ask", summary: "Answer" }), job, false), null);
  assert.equal(finishedNotification(run({ mode: "command", summary: "Needs your decision: disk full" }), job, false), null, "a command's output isn't a report");
  assert.equal(finishedNotification(run({ mode: "command", status: "failed", error: "exit 1" }), job, false)?.event, "failed");
  assert.equal(finishedNotification(run({ summary: "Nothing to do" }), job, false), null);
  assert.equal(finishedNotification(run({ mode: "release" }), job, false)?.event, "released");
  assert.deepEqual(
    [finishedNotification(run({ mode: "release", stillToShip: "Mac package: 0.5.1 lacks it" }), job, false)?.title, finishedNotification(run({ mode: "release", stillToShip: "Mac package: 0.5.1 lacks it" }), job, false)?.message],
    ["Partly released: Triage", "Still to ship: Mac package: 0.5.1 lacks it"],
  );
  assert.equal(finishedNotification(run({ mode: "ship", status: "failed", error: "exit 1" }), job, false)?.event, "release_failed");
  assert.deepEqual(
    [finishedNotification(run({ mode: "release", stage: "staging" }), job, false)?.event, finishedNotification(run({ mode: "release", stage: "staging" }), job, false)?.title],
    ["staged", "Staged, ready to promote: Triage"],
  );
  assert.equal(finishedNotification(run({ mode: "release", stage: "staging", status: "failed" }), job, false)?.event, "release_failed");
  assert.equal(finishedNotification(run({ mode: "release", stage: "production" }), job, false)?.title, "Promoted: Triage");
  assert.equal(finishedNotification(run({ mode: "release", stage: "production", status: "failed" }), job, false)?.title, "Promote failed: Triage");
  const auto = { ...job, autoRelease: true, enabled: true, checkCommand: "npm test", verifyCommand: "true", releaseInstructions: "Release it" } as Job;
  assert.equal(finishedNotification(run({ summary: "Implemented it\nVerdict: implemented", commits: 1, checkStatus: "passed" }), auto, false), null, "its release says it");
  assert.equal(finishedNotification(run({ summary: "Implemented it\nVerdict: implemented", commits: 1, checkStatus: "failed" }), auto, false)?.event, "review");
  assert.equal(finishedNotification(run({ summary: "Implemented it", commits: 1, checkStatus: "passed" }), auto, false)?.event, "review", "no Verdict: line, no automatic release");
});

test("a job that keeps failing on its schedule says so at the first failure, then once a day, and when it works again", () => {
  const at = (hours: number) => new Date(Date.parse("2026-11-25T08:00:00Z") + hours * 3_600_000).toISOString();
  const failed = (hours: number) => run({ mode: "command", trigger: "schedule", status: "failed", error: "exit 1", finishedAt: at(hours) });
  const streak = (count: number, sinceHours: number, lastHours: number): Streak => ({ failed: count, since: at(sinceHours), last: at(lastHours) });
  const none: Streak = { failed: 0, since: null, last: null };
  assert.equal(finishedNotification(failed(0), job, false, none)?.title, "Failed: Triage");
  assert.equal(finishedNotification(failed(4), job, false, streak(1, 0, 0)), null, "the owner heard at the first one");
  assert.equal(finishedNotification(failed(20), job, false, streak(5, 0, 16)), null);
  const nextDay = finishedNotification(failed(24), job, false, streak(6, 0, 20));
  assert.deepEqual([nextDay?.event, nextDay?.title, nextDay?.message], ["failed", "Still failing: Triage", "7 scheduled runs in a row have failed. exit 1"]);
  assert.equal(finishedNotification(failed(28), job, false, streak(7, 0, 24)), null, "once a day");
  assert.equal(finishedNotification(failed(50), job, false, streak(8, 0, 28))?.title, "Still failing: Triage");
  assert.equal(finishedNotification(failed(4), job, false, null)?.title, "Failed: Triage", "runs the schedule didn't start stand alone");

  const recovered = finishedNotification(run({ id: 9, mode: "command", trigger: "schedule" }), job, false, streak(33, 0, 120));
  assert.deepEqual([recovered?.event, recovered?.title, recovered?.message], ["recovered", "Working again: Triage", "Run #9 succeeded after 33 failed scheduled runs."]);
  assert.equal(finishedNotification(run({ mode: "command", trigger: "schedule" }), job, false, none), null, "nothing to recover from");
  assert.equal(finishedNotification(run({ trigger: "schedule", summary: "Implemented it", commits: 1 }), job, false, streak(2, 0, 4))?.event, "review", "work to review says more");
});

test("new installs on a Mac notify on the desktop until the owner chooses otherwise", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const expected = process.platform === "darwin" ? DESKTOP_NOTIFY_COMMAND : null;
  assert.equal(store.getSettings().notifyCommand, expected);
  const { notifyCommand: _notify, ...before } = store.getSettings();
  store.db.prepare("INSERT INTO settings (key, value) VALUES ('settings', ?)").run(JSON.stringify(before));
  assert.equal(store.getSettings().notifyCommand, expected, "settings saved before notifications existed");
  store.saveSettings({ ...store.getSettings(), notifyCommand: null });
  assert.equal(store.getSettings().notifyCommand, null, "the owner turned them off");
  if (process.platform === "darwin") {
    store.db.prepare("INSERT INTO settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      JSON.stringify({ ...store.getSettings(), notifyCommand: LEGACY_DESKTOP_NOTIFY_COMMAND }),
    );
    assert.equal(store.getSettings().notifyCommand, DESKTOP_NOTIFY_COMMAND, "the old osascript default upgrades to the clickable command");
  }
});

test("the notify command gets the event in its environment; failures are reported, not thrown", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-notify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, "db"));
  t.after(() => store.close());
  const out = path.join(dir, "out.txt");
  const notifier = new Notifier(store, { ...loadConfig({}), port: 8790, host: "127.0.0.1" });
  store.saveSettings({ ...store.getSettings(), notifyCommand: null });
  assert.equal(await notifier.send({ event: "test", title: "T", message: "M", path: "/" }), null, "no command, nothing to do");
  store.saveSettings({ ...store.getSettings(), notifyCommand: `printf '%s|%s|%s|%s' "$PI_JOBS_EVENT" "$PI_JOBS_TITLE" "$PI_JOBS_URL" "$PI_JOBS_RUN_ID" > ${out}`, publicUrl: "https://host.example/pi-jobs" });
  assert.equal(await notifier.send({ event: "review", title: "Ready", message: "M", path: "/runs/4", runId: 4 }), null);
  assert.equal(readFileSync(out, "utf8"), "review|Ready|https://host.example/pi-jobs/runs/4|4");
  store.saveSettings({ ...store.getSettings(), notifyCommand: "echo nope >&2; exit 2" });
  assert.equal(await notifier.send({ event: "test", title: "T", message: "M", path: "/" }), "The notify command exited with code 2: nope");
});
