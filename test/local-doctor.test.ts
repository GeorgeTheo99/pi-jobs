import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { localDoctor } from "../src/local-doctor.ts";

async function fixture(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), "local-doctor-"));
  const plist = path.join(home, "Library/LaunchAgents/com.local.pi-jobs.plist");
  mkdirSync(path.dirname(plist), { recursive: true });
  const repo = path.join(home, "installed module");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "src/main.ts"), "");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("-c", "user.name=test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "test", "--allow-empty");
  git("-c", "tag.gpgsign=false", "tag", "v1");
  const installed = git("rev-parse", "HEAD");
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === "/api/health" && !req.headers.authorization) res.end('{"ok":true}');
    else if (req.url === "/api/doctor?revision=1" && req.headers.authorization === "Bearer fixture") res.end(JSON.stringify({ revision: installed }));
    else res.writeHead(503).end();
  });
  t.after(() => {
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = String((server.address() as AddressInfo).port);
  const url = `http://127.0.0.1:${port}`;
  const state = path.join(home, "state");
  mkdirSync(state, { mode: 0o700 });
  const config = {
    Label: "com.local.pi-jobs", ProgramArguments: [process.execPath, "src/main.ts"], WorkingDirectory: repo,
    EnvironmentVariables: { PI_JOBS_PORT: port, PI_JOBS_STATE_DIR: state },
  };
  writeFileSync(plist, JSON.stringify(config), { mode: 0o600 });
  const manifest = path.join(home, "manifest.yaml");
  writeFileSync(manifest, "modules:\n  pi-jobs:\n    repo: fixture\n    ref: v1\n  other:\n    ref: v2\n");
  const launchctl = path.join(home, "launchctl");
  writeFileSync(launchctl, `#!/bin/sh
[ "$1" = print ] || exit 1
printf '%s\\n' 'state = running
path = ${plist}
program = ${process.execPath}
arguments = {
  ${process.execPath}
  src/main.ts
}
working directory = ${repo}
PI_JOBS_PORT => ${port}
PI_JOBS_STATE_DIR => ${state}'
`, { mode: 0o700 });
  // macOS exercises real plutil. Other platforms pass the JSON fixtures through unchanged.
  if (process.platform !== "darwin") writeFileSync(path.join(home, "plutil"), "#!/bin/sh\nexec /bin/cat\n", { mode: 0o700 });
  const run = (status: number, extra: NodeJS.ProcessEnv = {}) => new Promise<Awaited<ReturnType<typeof localDoctor>>>((resolve, reject) => {
    execFile(process.execPath, ["src/cli.ts", "doctor", "--local", "--json"], {
      timeout: 15000, env: { HOME: home, PATH: `${home}:${process.env.PATH}`, PI_JOBS_PORT: port, PI_JOBS_MANIFEST: manifest, ...extra },
    }, (err, stdout, stderr) => {
      try {
        assert.equal(err?.code ?? 0, status, stderr + stdout);
        resolve(JSON.parse(stdout));
      } catch (e) { reject(e); }
    });
  });
  return { run, url, server, requests, plist, config, installed, launchctl, manifest };
}

test("a running server cannot mask an argument-array plist; no client or API required", async (t) => {
  const { run, plist, server, config, requests } = await fixture(t);
  const bytes = JSON.stringify(config.ProgramArguments);
  writeFileSync(plist, bytes);
  const report = await run(1);
  assert.equal(report.ok, false);
  assert.match(report.checks.find(c => c.name === "plist")!.message, /startup failure/i);
  assert.equal(report.checks.find(c => c.name === "direct")?.ok, true);
  assert.deepEqual(requests, ["/api/health"]);
  assert.equal(readFileSync(plist, "utf8"), bytes);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const offline = await run(1);
  assert.deepEqual(offline.checks.filter(c => !c.ok).map(c => c.name), ["plist", "direct"]);
  assert.equal(readFileSync(plist, "utf8"), bytes);
});

test("local doctor separates proxy health and only queries the matching local client's startup revision", async (t) => {
  const { run, url, installed, requests } = await fixture(t);
  const noClient = await run(0);
  assert.equal(noClient.revisions.running, "unknown");
  const local = await run(0, { PI_JOBS_URL: url, PI_JOBS_TOKEN: "fixture" });
  assert.deepEqual(local.revisions, { pin: "v1", expected: installed, installed, running: installed });
  const proxy = await run(1, { PI_JOBS_URL: `${url}/other`, PI_JOBS_TOKEN: "fixture", PI_JOBS_LOCAL_PROXY_URL: `${url}/proxy` });
  assert.equal(proxy.revisions.running, "unknown");
  assert.deepEqual(proxy.checks.filter(c => !c.ok).map(c => c.name), ["proxy"]);
  assert.equal(requests.filter(r => r.startsWith("/api/doctor")).length, 1);
  assert.ok(requests.includes("/proxy/api/health"));
});

test("local doctor checks the installed stable tag, not the older bootstrap commit", async (t) => {
  const { run, config, manifest, installed } = await fixture(t);
  writeFileSync(manifest, "modules:\n  pi-jobs:\n    ref: stable\n    minimum_version: 0.32.0\n    api_version: 1\n");
  const repo = config.WorkingDirectory;
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ version: "0.40.0" }));
  execFileSync("git", ["-C", repo, "-c", "tag.gpgsign=false", "tag", "v0.40.0"]);
  const report = await run(0);
  assert.equal(report.revisions.pin, "v0.40.0");
  assert.equal(report.revisions.expected, installed);
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ version: "0.40.1" }));
  assert.equal((await run(1)).checks.find(c => c.name === "pin")?.ok, false);
});

test("local doctor detects loaded service, startup and package drift", async (t) => {
  const { run, config, plist, launchctl, manifest } = await fixture(t);
  writeFileSync(manifest, `modules:\n  pi-jobs:\n    ref: ${"a".repeat(40)}\n`);
  config.ProgramArguments[0] = "/missing/node";
  writeFileSync(plist, JSON.stringify(config));
  chmodSync(plist, 0o644);
  const report = await run(1);
  assert.deepEqual(report.checks.filter(c => !c.ok).map(c => c.name), ["permissions", "executable", "loadedConfig", "pin"]);
  writeFileSync(launchctl, "#!/bin/sh\nexit 1\n");
  assert.equal((await run(1)).checks.find(c => c.name === "launchctl")?.ok, false);
});
