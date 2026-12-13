import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { API_VERSION } from "../src/routes/admin.ts";
import { activate, adoptStandalone, databaseBusy, installedVersion, releaseTags, resolveRelease, verifyCheckout, waitForIdle, withUpdateLock } from "../src/update.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const policy = { minimum: "0.32.0", api: 1 };

function fixture(t: TestContext, installed = "0.31.0") {
  const root = mkdtempSync(join(tmpdir(), "pi-jobs-upgrade-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const state = join(root, "state"), upstream = join(root, "source"), dir = join(root, "installed"), stage = join(root, "staging");
  mkdirSync(state, { mode: 0o700 });
  const file = join(state, "pi-jobs.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE runs(status TEXT); CREATE TABLE chat_turns(status TEXT); INSERT INTO runs VALUES ('awaiting_approval')");
  db.close();
  git(root, "init", "-q", "-b", "main", upstream);
  writeFileSync(join(upstream, ".gitignore"), "node_modules/\nui/dist/\n");
  for (const file of ["src/main.ts", "bin/pi-jobs"]) {
    mkdirSync(join(upstream, file.split("/")[0]!));
    writeFileSync(join(upstream, file), "official");
  }
  function tag(version: string, apiVersion: number, actual = version) {
    writeFileSync(join(upstream, "package.json"), JSON.stringify({ name: "pi-jobs", version: actual, dependencies: { croner: "1" }, piJobs: { apiVersion, releaseNotes: "New behavior" } }));
    git(upstream, "add", ".");
    git(upstream, "commit", "-qm", version);
    git(upstream, "tag", "-a", `v${version}`, "-m", version);
    return git(upstream, "rev-parse", "HEAD");
  }
  const before = tag(installed, 1);
  git(root, "clone", "-q", upstream, dir);
  const after = tag("0.32.0", 1);
  git(root, "clone", "-q", "--single-branch", "--branch", "v0.32.0", upstream, stage);
  for (const base of [dir, stage]) {
    for (const name of ["node_modules", "ui/node_modules", "ui/dist"]) {
      mkdirSync(join(base, name), { recursive: true });
      writeFileSync(join(base, name, "content"), base === dir ? "old" : "new");
    }
  }
  const release = { installed, latest: "0.32.0", revision: after, notes: "New behavior", available: true };
  let running = true;
  const services = { stop: async () => { running = false; }, start: async () => { running = true; }, loaded: () => running };
  return { root, upstream, state, file, dir, stage, before, after, tag, services, release };
}

function standaloneFixture(t: TestContext) {
  const f = fixture(t, "0.24.0");
  const dest = join(f.root, "managed"), plist = join(f.root, "service.plist"), cli = join(f.root, "pi-jobs");
  const drain = join(f.state, "update-drain.json");
  const owner = { dir: f.dir, state: f.state, path: "/custom/bin:/bin", hosts: "example.org,[::1]", node: process.execPath,
    bytes: Buffer.from(JSON.stringify({ WorkingDirectory: f.dir })) };
  writeFileSync(plist, owner.bytes, { mode: 0o600 });
  symlinkSync(join(f.dir, "bin/pi-jobs"), cli);
  for (const base of [f.dir, f.stage]) writeFileSync(join(base, "node_modules/croner"), "official");
  // Even 'git status' in an untrusted checkout can invoke a configured fsmonitor.
  git(f.dir, "config", "core.fsmonitor", `touch '${join(f.root, "executed")}'`);
  const starts: string[] = [];
  const services = {
    ...f.services, cli, plist,
    encode: (config: unknown) => Buffer.from(JSON.stringify(config)),
    print() {
      const dir = JSON.parse(readFileSync(plist, "utf8")).WorkingDirectory;
      return ["state = running", `path = ${plist}`, `working directory = ${dir}`, `program = ${owner.node}`, "arguments = {", owner.node, "src/main.ts", "}",
        `PI_JOBS_STATE_DIR => ${owner.state}`, "PI_JOBS_PORT => 8790", `PI_JOBS_ALLOWED_HOSTS => ${owner.hosts}`, `PATH => ${owner.path}`].join("\n");
    },
    async waitForIdle(state: string, installed: string, _timeout?: number, revision?: string) {
      assert.equal(state, f.state);
      assert.equal(installed, "0.24.0");
      assert.equal(revision, f.before);
      assert.equal(JSON.parse(readFileSync(drain, "utf8")).pid, process.pid);
    },
    async start(version: string, api: number, revision: string) {
      assert.equal(api, 1);
      assert.equal(revision, version === f.release.latest ? f.after : f.before);
      assert.ok(existsSync(drain));
      starts.push(version);
      await f.services.start();
    },
  };
  const adopt = (consent = f.dir) => adoptStandalone(dest, f.stage, owner, consent, f.release, services, f.upstream);
  return { ...f, dest, cli, plist, owner, starts, services, drain, adopt };
}

test("manage --setup cannot silently adopt a standalone agent; --adopt binds the approved path", { skip: process.platform !== "darwin" }, (t) => {
  const f = standaloneFixture(t);
  const agents = join(f.root, "Library/LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const file = join(agents, "com.local.pi-jobs.plist");
  const config = {
    Label: "com.local.pi-jobs", ProgramArguments: [process.execPath, "src/main.ts"], WorkingDirectory: f.dir,
    EnvironmentVariables: { PI_JOBS_ALLOWED_HOSTS: "", PI_JOBS_PORT: "8790", PI_JOBS_STATE_DIR: f.state, PATH: f.owner.path },
    StandardOutPath: `${f.state}/server.log`, StandardErrorPath: `${f.state}/server.log`,
    Umask: 63, KeepAlive: true, RunAtLoad: true, ThrottleInterval: 5,
  };
  // Every rejection precedes launchctl, release resolution and any service changes.
  const manage = (...flags: string[]) => execFileSync(process.execPath, ["src/update.ts", "manage", f.dest, policy.minimum, "1", ...flags],
    { env: { ...process.env, HOME: f.root }, stdio: "pipe", timeout: 5000 });
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  assert.throws(() => manage("--setup"), /requires --adopt/);
  assert.throws(() => manage("--adopt", f.root), /requires --adopt/);
  assert.throws(() => manage("--adopt"), /Invalid setup/);
  writeFileSync(file, JSON.stringify({ ...config, Program: process.execPath }));
  assert.throws(() => manage("--adopt", f.dir), /Unsupported pi-jobs LaunchAgent/);
  writeFileSync(file, JSON.stringify({ ...config, Extra: true }));
  assert.throws(() => manage("--adopt", f.dir), /Unsupported standalone/);
  assert.equal(existsSync(f.dest), false);
});

test("standalone adoption backs up idle legacy state, preserves settings and changes only the service checkout and CLI", async (t) => {
  const f = standaloneFixture(t);
  await f.adopt();
  const config = JSON.parse(readFileSync(f.plist, "utf8"));
  assert.equal(config.WorkingDirectory, f.dest);
  assert.deepEqual(config.ProgramArguments, [f.owner.node, "src/main.ts"]);
  assert.deepEqual(config.EnvironmentVariables, { PATH: f.owner.path, PI_JOBS_ALLOWED_HOSTS: f.owner.hosts, PI_JOBS_PORT: "8790", PI_JOBS_STATE_DIR: f.state });
  assert.deepEqual(readFileSync(`${f.plist}.last-good`), f.owner.bytes);
  assert.equal(statSync(f.plist).mode & 0o777, 0o600);
  assert.equal(readlinkSync(f.cli), join(f.dest, "bin/pi-jobs"));
  assert.deepEqual(f.starts, ["0.32.0"]);
  assert.equal(readdirSync(join(f.state, "backups")).length, 1);
  assert.equal(existsSync(f.drain), false);
  assert.equal(existsSync(join(f.root, "executed")), false);
  assert.equal(git(f.dir, "rev-parse", "HEAD"), f.before);
});

test("standalone adoption refuses wrong consent, loaded identity, occupied paths, concurrent drain and altered runtime", async (t) => {
  const f = standaloneFixture(t);
  await assert.rejects(f.adopt(""), /explicit approval/);
  await assert.rejects(f.adopt(f.dest), /explicit approval/);
  mkdirSync(f.dest);
  await assert.rejects(f.adopt(), /explicit approval/);
  rmSync(f.dest, { recursive: true });
  const print = f.services.print;
  f.services.print = () => print().replace("src/main.ts", "other.ts");
  await assert.rejects(f.adopt(), /arguments/);
  f.services.print = () => print().replace(f.state, f.root);
  await assert.rejects(f.adopt(), /does not match/);
  f.services.print = print;
  writeFileSync(f.drain, "another owner");
  await assert.rejects(f.adopt(), /EEXIST/);
  assert.equal(readFileSync(f.drain, "utf8"), "another owner");
  rmSync(f.drain);
  writeFileSync(join(f.dir, "src/main.ts"), "tampered");
  await assert.rejects(f.adopt(), /runtime differs/);
  rmSync(f.cli);
  writeFileSync(f.cli, "unrelated");
  await assert.rejects(f.adopt(), /unrelated/);
  assert.equal(readFileSync(f.cli, "utf8"), "unrelated");
  assert.deepEqual(f.starts, []);
  assert.equal(f.services.loaded(), true);
  assert.equal(existsSync(f.drain), false);
});

test("legacy health lacks drain and revision; modern services must acknowledge both", async (t) => {
  const f = standaloneFixture(t);
  const health = { ok: true, apiVersion: 1, version: "0.24.0", settlesInMs: 0 };
  t.mock.method(globalThis, "fetch", async () => Response.json(health));
  await waitForIdle(f.state, "0.24.0", 0, f.before);
  Object.assign(health, { version: "0.32.0", revision: f.before, drained: true });
  await assert.rejects(waitForIdle(f.state, "0.32.0", 0, f.after), /differs/);
  Object.assign(health, { revision: f.after, drained: false });
  await assert.rejects(waitForIdle(f.state, "0.32.0", 0, f.after), /Still busy/);
  Object.assign(health, { drained: true });
  await waitForIdle(f.state, "0.32.0", 0, f.after);
});

test("standalone adoption checks for new chats before and after stopping the old service", async (t) => {
  const f = standaloneFixture(t);
  const insert = () => {
    const db = new DatabaseSync(f.file);
    db.exec("INSERT INTO chat_turns VALUES ('running')");
    db.close();
  };
  insert();
  await assert.rejects(f.adopt(), /New work/);
  const db = new DatabaseSync(f.file);
  db.exec("DELETE FROM chat_turns");
  db.close();
  const stop = f.services.stop;
  f.services.stop = async () => { await stop(); insert(); };
  await assert.rejects(f.adopt(), /restored pi-jobs/);
  assert.deepEqual(f.starts, ["0.24.0"]);
  assert.equal(existsSync(f.dest), false);
  assert.equal(existsSync(f.drain), false);
  assert.equal(existsSync(join(f.state, "backups")), false);
});

for (const failure of ["health", "last-good"]) {
  test(`standalone ${failure} failure rolls back migration, plist, CLI, checkout and service`, async (t) => {
    const f = standaloneFixture(t);
    if (failure === "last-good") mkdirSync(`${f.plist}.last-good`); // fail after changing the CLI
    const start = f.services.start;
    f.services.start = async (version, api, revision) => {
      await start(version, api, revision);
      if (version === f.release.latest) {
        const db = new DatabaseSync(f.file);
        db.exec("PRAGMA journal_mode=WAL; DELETE FROM runs;");
        db.close();
        if (failure === "health") throw new Error("bad health");
      }
    };
    await assert.rejects(f.adopt(), /restored pi-jobs 0.24.0/);
    assert.deepEqual(f.starts, ["0.32.0", "0.24.0"]);
    assert.deepEqual(readFileSync(f.plist), f.owner.bytes);
    assert.equal(readlinkSync(f.cli), join(f.dir, "bin/pi-jobs"));
    assert.equal(existsSync(f.dest), false);
    assert.equal(existsSync(f.drain), false);
    assert.equal(f.services.loaded(), true);
    const db = new DatabaseSync(f.file, { readOnly: true });
    assert.equal(db.prepare("SELECT status FROM runs").get()?.status, "awaiting_approval");
    db.close();
  });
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
