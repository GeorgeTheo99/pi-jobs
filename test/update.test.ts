import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { API_VERSION } from "../src/routes/admin.ts";
import { activate, databaseBusy, installedVersion, releaseTags, resolveRelease, verifyCheckout, withUpdateLock } from "../src/update.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const policy = { minimum: "0.32.0", api: 1 };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-jobs-upgrade-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const state = join(root, "state"), upstream = join(root, "source"), dir = join(root, "installed"), stage = join(root, "staging");
  mkdirSync(state);
  const file = join(state, "pi-jobs.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE runs(status TEXT); CREATE TABLE chat_turns(status TEXT); INSERT INTO runs VALUES ('awaiting_approval')");
  db.close();
  git(root, "init", "-q", "-b", "main", upstream);
  writeFileSync(join(upstream, ".gitignore"), "node_modules/\nui/dist/\n");
  function tag(version: string, apiVersion: number, actual = version) {
    writeFileSync(join(upstream, "package.json"), JSON.stringify({ name: "pi-jobs", version: actual, piJobs: { apiVersion, releaseNotes: "New behavior" } }));
    git(upstream, "add", ".");
    git(upstream, "commit", "-qm", version);
    git(upstream, "tag", "-a", `v${version}`, "-m", version);
    return git(upstream, "rev-parse", "HEAD");
  }
  const before = tag("0.31.0", 1);
  git(root, "clone", "-q", upstream, dir);
  const after = tag("0.32.0", 1);
  git(root, "clone", "-q", "--single-branch", "--branch", "v0.32.0", upstream, stage);
  for (const base of [dir, stage]) {
    for (const name of ["node_modules", "ui/node_modules", "ui/dist"]) {
      mkdirSync(join(base, name), { recursive: true });
      writeFileSync(join(base, name, "content"), base === dir ? "old" : "new");
    }
  }
  const release = { installed: "0.31.0", latest: "0.32.0", revision: after, notes: "New behavior", available: true };
  let running = true;
  const services = { stop: async () => { running = false; }, start: async () => { running = true; }, loaded: () => running };
  return { root, upstream, state, file, dir, stage, before, after, tag, services, release };
}

test("stable tags are numeric, exact, and peeled; release metadata matches the API", () => {
  const refs = ["1.2.0", "1.10.0", "1.10.0^{}", "1.11.0-rc.1", "2.0.01", "0.1.1", "3.0.0/evil"].map((v, i) => `${String(i).repeat(40)}\trefs/tags/v${v}`).join("\n");
  assert.deepEqual(releaseTags(refs, "1.0.0"), [["1.10.0", "2".repeat(40)], ["1.2.0", "0".repeat(40)]]);
  assert.equal(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).piJobs.apiVersion, API_VERSION);
});

test("check skips incompatible, prerelease and mislabeled tags without modifying the checkout", (t) => {
  const f = fixture(t);
  f.tag("0.33.0", 1, "0.32.1");
  f.tag("1.0.0", 2);
  f.tag("1.1.0-beta", 1);
  assert.deepEqual(resolveRelease(installedVersion(f.dir), policy, f.upstream), f.release);
  assert.equal(resolveRelease("0.32.0", policy, f.upstream).available, false);
  assert.throws(() => resolveRelease("0.34.0", policy, f.upstream), /refusing to downgrade/);
  assert.throws(() => resolveRelease("0.31.0", { ...policy, minimum: "0.40.0" }, f.upstream), /No compatible/);
  assert.equal(git(f.dir, "rev-parse", "HEAD"), f.before);
  assert.equal(git(f.dir, "tag"), "v0.31.0");
});

test("lock, source identity, local edits, and active work prevent a switch", async (t) => {
  const f = fixture(t);
  await withUpdateLock(f.dir, async () => {
    await assert.rejects(withUpdateLock(f.dir, async () => {}), /Another update/);
  });
  assert.throws(() => verifyCheckout(f.dir), /official repository/);
  writeFileSync(join(f.dir, "untracked"), "local");
  assert.throws(() => verifyCheckout(f.dir, f.upstream), /Local changes/);
  rmSync(join(f.dir, "untracked"));
  const db = new DatabaseSync(f.file);
  assert.equal(databaseBusy(f.state), false);
  db.exec("INSERT INTO chat_turns VALUES ('running')");
  assert.equal(databaseBusy(f.state), true);
  db.exec("DELETE FROM chat_turns; INSERT INTO runs VALUES ('queued')");
  db.close();
  await assert.rejects(activate(f.dir, f.stage, f.state, f.release, 1, f.services, f.upstream), /New work/);
  assert.equal(f.services.loaded(), true);
  assert.equal(git(f.dir, "rev-parse", "HEAD"), f.before);
});

test("activation updates the same checkout and backs up the database before launch", async (t) => {
  const f = fixture(t);
  await activate(f.dir, f.stage, f.state, f.release, 1, f.services, f.upstream);
  assert.equal(f.services.loaded(), true);
  assert.equal(verifyCheckout(f.dir, f.upstream), f.after);
  const folder = join(f.state, "backups");
  const backup = join(folder, readdirSync(folder).find((s) => s.endsWith(".db"))!);
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(f.dir, "ui/dist/content"), "utf8"), "new");
  assert.equal(git(f.dir, "rev-parse", "main"), f.before, "never reset the user's branch");
});

test("failed health after migration restores branch, UI, dependencies, data and service", async (t) => {
  const f = fixture(t);
  const starts: string[] = [];
  await assert.rejects(activate(f.dir, f.stage, f.state, f.release, 1, {
    ...f.services,
    async start(version) {
      starts.push(version);
      await f.services.start();
      if (version === "0.32.0") {
        const db = new DatabaseSync(f.file);
        db.exec("PRAGMA journal_mode=WAL; DELETE FROM runs;");
        db.close();
        throw new Error("health failed");
      }
    },
  }, f.upstream), /restored pi-jobs/);
  assert.deepEqual(starts, ["0.32.0", "0.31.0"]);
  assert.equal(f.services.loaded(), true);
  assert.equal(git(f.dir, "branch", "--show-current"), "main");
  assert.equal(git(f.dir, "rev-parse", "HEAD"), f.before);
  for (const name of ["node_modules", "ui/node_modules", "ui/dist"]) assert.equal(readFileSync(join(f.dir, name, "content"), "utf8"), "old");
  const db = new DatabaseSync(f.file, { readOnly: true });
  assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "awaiting_approval");
  db.close();
});
