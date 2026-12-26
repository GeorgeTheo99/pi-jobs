import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store.ts";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");

function sandbox(t: TestContext, extraEnv: NodeJS.ProcessEnv = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, "state");
  const clientFile = path.join(home, ".config", "pi-jobs", "client.json");
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PI_JOBS_")));
  const run = (args: string[], input?: string) =>
    spawnSync(process.execPath, [CLI, ...args], {
      env: { ...cleanEnv, HOME: home, PI_JOBS_STATE_DIR: state, PI_JOBS_PORT: "8799", ...extraEnv },
      input,
      encoding: "utf8",
    });
  const client = () => JSON.parse(readFileSync(clientFile, "utf8")) as { url: string; token: string };
  const tokenNames = () => {
    const store = new Store(path.join(state, "pi-jobs.db"));
    try {
      return store.listTokens().map((t) => t.name);
    } finally {
      store.close();
    }
  };
  return { home, run, client, clientFile, tokenNames };
}

test("Job Manager's local CLI cannot issue tokens or request its own restart", t => {
  const box = sandbox(t, { PI_JOBS_MANAGER: "1" });
  for (const args of [["token", "create", "not-created"], ["update", "--check"], ["connect-local"]]) {
    const result = box.run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /outside Job Manager/);
  }
  assert.deepEqual(box.tokenNames(), []);
});

test("token create prints a token once; list and revoke manage it", (t) => {
  const box = sandbox(t);
  const created = box.run(["token", "create", "admin"]);
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout.trim(), /^pjt_[\w-]{43}$/);
  assert.equal(box.run(["token", "create", "admin"]).status, 1, "names are unique");
  assert.match(box.run(["token", "list"]).stdout, /^admin\tcreated /);
  assert.ok(!box.run(["token", "list"]).stdout.includes(created.stdout.trim()));
  assert.equal(box.run(["token", "revoke", "admin"]).status, 0);
  assert.deepEqual(box.tokenNames(), []);
});

test("token create --set stores a token you choose and never prints it", (t) => {
  const box = sandbox(t);
  const chosen = `pjt_${"my-own-admin-key_".repeat(2)}`;
  const created = box.run(["token", "create", "admin", "--set"], `${chosen}\n`);
  assert.equal(created.status, 0, created.stderr);
  assert.ok(!created.stdout.includes(chosen));
  const store = new Store(path.join(box.home, "state", "pi-jobs.db"));
  t.after(() => store.close());
  assert.equal(store.authenticate(chosen)?.name, "admin");

  const reused = box.run(["token", "create", "other", "--set"], `${chosen}\n`);
  assert.equal(reused.status, 1);
  assert.match(reused.stderr, /already in use/);
  const weak = box.run(["token", "create", "weak", "--set"], "password\n");
  assert.equal(weak.status, 0, weak.stderr);
  assert.equal(store.authenticate("password")?.name, "weak");
  const bad = box.run(["token", "create", "bad", "--set"], `${"x".repeat(201)}\n`);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /1 to 200/);
  assert.deepEqual(box.tokenNames(), ["admin", "weak"]);
});

test("connect-local mints one token and is idempotent", (t) => {
  const box = sandbox(t);
  assert.equal(box.run(["connect-local"]).status, 0);
  const first = box.client();
  assert.equal(first.url, "http://127.0.0.1:8799");
  assert.equal(statSync(box.clientFile).mode & 0o777, 0o600);
  assert.match(box.run(["connect-local"]).stdout, /already use this server/);
  assert.deepEqual(box.client(), first);
  assert.equal(box.tokenNames().length, 1);

  // A revoked token is replaced.
  box.run(["token", "revoke", box.tokenNames()[0]!]);
  box.run(["connect-local"]);
  assert.notEqual(box.client().token, first.token);
  assert.equal(box.tokenNames().length, 1);
});

test("connect-local leaves a remote server's client config alone", (t) => {
  const box = sandbox(t);
  mkdirSync(path.dirname(box.clientFile), { recursive: true });
  writeFileSync(box.clientFile, JSON.stringify({ url: "https://studio.example.ts.net/pi-jobs", token: "pjt_remote" }));
  assert.match(box.run(["connect-local"]).stdout, /already use https:\/\/studio\.example\.ts\.net\/pi-jobs/);
  assert.equal(box.client().token, "pjt_remote");
  assert.deepEqual(box.tokenNames(), []);
});

test("client-config reads the token from stdin and refuses unsafe URLs", (t) => {
  const box = sandbox(t);
  const token = "pjt_abcdefghijklmnopqrstuvwxyz0123";
  assert.equal(box.run(["client-config", "http://studio.example"], token).status, 2);
  assert.equal(box.run(["client-config", "https://studio.example/pi-jobs/"], `${"x".repeat(201)}\n`).status, 1);
  const saved = box.run(["client-config", "https://studio.example/pi-jobs/"], `${token}\n`);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(box.client(), { url: "https://studio.example/pi-jobs", token });
  assert.equal(box.run(["client-config", "http://100.64.0.1/pi-jobs"], token).status, 0, "tailnet HTTP is fine");
  assert.equal(box.run(["bogus"]).status, 2);
});

test("digest works inside a run, prints nothing to watch without evidence, and refuses bad options", (t) => {
  const box = sandbox(t);
  assert.equal(box.run(["token", "create", "admin"]).status, 0);
  const digest = box.run(["digest"]);
  assert.equal(digest.status, 0, digest.stderr);
  assert.deepEqual(JSON.parse(digest.stdout).failures, []);
  assert.deepEqual([box.run(["digest", "--watch"]).status, box.run(["digest", "--watch"]).stdout], [0, ""]);
  for (const args of [["--days", "0"], ["--job", "x"], ["--nope"]]) assert.equal(box.run(["digest", ...args]).status, 1);
});
