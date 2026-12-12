import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";

const mac = { skip: process.platform !== "darwin" };
const label = "com.local.pi-jobs";
const argumentArray = '<plist version="1.0"><array><string>node</string><string>src/main.ts</string></array></plist>';

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-jobs & installer-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  const agents = join(home, "Library/LaunchAgents");
  const plist = join(agents, `${label}.plist`);
  const backup = `${plist}.last-good`;
  const state = join(home, "custom & state");
  for (const dir of [bin, agents, join(home, "src"), join(home, "ui/dist")]) mkdirSync(dir, { recursive: true });
  for (const file of ["install.sh", "src/install-agent.ts"]) copyFileSync(file, join(home, file));
  for (const file of ["src/main.ts", "ui/dist/index.html", "bin/pi-jobs"]) writeFileSync(join(home, file), "");

  // No system directories on PATH: a missing stub must never reach real launchctl or curl.
  const node = join(bin, "node");
  symlinkSync(process.execPath, node);
  for (const path of ["/usr/bin/dirname", "/usr/bin/uname", "/bin/ln", "/bin/mkdir"]) symlinkSync(path, join(bin, basename(path)));
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  stub("sleep", ":");
  stub("plutil", `
    if [ "$1" = -lint ]; then
      [ "$(dirname "$2")" = "$HOME/Library/LaunchAgents" ] && [ "$(/usr/bin/stat -f %Lp "$2")" = 600 ] || exit 2
      if [ -n "\${CORRUPT:-}" ]; then printf '%s' '${argumentArray}' > "$2"; fi
    fi
    exec /usr/bin/plutil "$@"`);
  stub("launchctl", `
    case "$1" in
      print) test -f loaded ;;
      bootout) echo stop >> calls; test ! -f fail-stop; /bin/rm loaded ;;
      bootstrap)
        echo start >> calls
        if [ -f fail-start ]; then /bin/rm fail-start; exit 5; fi
        /bin/cp "$3" loaded ;;
      *) exit 1 ;;
    esac`);
  stub("curl", `test -f loaded && ! /usr/bin/grep -q unhealthy loaded && printf 200`);
  const run = (env: Record<string, string> = {}) => spawnSync("/bin/sh", ["./install.sh"], {
    cwd: home, timeout: 15000, encoding: "utf8",
    env: { HOME: home, PATH: bin, PI_JOBS_SKIP_BUILD: "1", PI_JOBS_NO_CLIENT: "1", ...env },
  });
  const initial = run({ PI_JOBS_STATE_DIR: state, PI_JOBS_ALLOWED_HOSTS: "example.test,[::1]" });
  assert.equal(initial.status, 0, initial.stderr);
  const parse = () => JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }));
  const calls = () => readFileSync(join(home, "calls"), "utf8");
  const loaded = () => readFileSync(join(home, "loaded"));
  const checkFiles = () => assert.deepEqual(readdirSync(agents).sort(), [basename(plist), basename(backup)]);
  return { home, node, state, plist, backup, run, parse, loaded, calls, checkFiles };
}

test("installer preserves identity, settings and private previous bytes across atomic upgrades", mac, t => {
  const f = fixture(t);
  const before = readFileSync(f.plist);
  const inode = statSync(f.plist).ino;
  const upgraded = f.run();
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.notEqual(statSync(f.plist).ino, inode);
  assert.equal(statSync(f.plist).mode & 0o777, 0o600);
  assert.equal(statSync(f.backup).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(f.backup), before);
  const data = f.parse();
  assert.equal(data.Label, label);
  assert.equal(data.WorkingDirectory, f.home);
  assert.deepEqual(data.ProgramArguments, [f.node, "src/main.ts"]);
  assert.equal(data.EnvironmentVariables.PI_JOBS_STATE_DIR, f.state);
  assert.equal(data.EnvironmentVariables.PI_JOBS_ALLOWED_HOSTS, "example.test,[::1]");
  assert.equal(data.EnvironmentVariables.PI_JOBS_PORT, "8790");
  assert.equal(f.run({ PI_JOBS_ALLOWED_HOSTS: "" }).status, 0);
  assert.equal(f.parse().EnvironmentVariables.PI_JOBS_ALLOWED_HOSTS, "");
  assert.deepEqual(readFileSync(f.backup), before);
  f.checkFiles();
});

test("installer refuses invalid candidates and unrecoverable settings without stopping the service", mac, t => {
  const f = fixture(t);
  const initial = f.loaded();
  const unsupported = f.parse();
  unsupported.EnvironmentVariables.CUSTOM = "keep";
  function refused(env = {}) {
    const before = readFileSync(f.plist);
    const inode = statSync(f.plist).ino;
    assert.equal(f.run(env).status, 1);
    assert.equal(statSync(f.plist).ino, inode);
    assert.deepEqual(readFileSync(f.plist), before);
    assert.deepEqual(readFileSync(f.backup), initial);
    assert.deepEqual(f.loaded(), initial);
    assert.equal(f.calls(), "start\n");
    f.checkFiles();
  }
  refused({ CORRUPT: "1" });
  refused({ PI_JOBS_STATE_DIR: "relative" });
  chmodSync(f.plist, 0o644);
  refused();
  chmodSync(f.plist, 0o600);
  writeFileSync(f.plist, execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input: JSON.stringify(unsupported) }));
  refused();
  writeFileSync(f.plist, argumentArray);
  refused();
  rmSync(f.plist);
  assert.equal(f.run().status, 1);
  assert.equal(existsSync(f.plist), false);
  assert.equal(f.calls(), "start\n");
});

test("failed first bootstrap leaves no plist or service behind", mac, t => {
  const f = fixture(t);
  for (const file of [f.plist, f.backup, join(f.home, "loaded")]) rmSync(file);
  writeFileSync(join(f.home, "fail-start"), "");
  assert.equal(f.run().status, 1);
  assert.deepEqual(readdirSync(join(f.home, "Library/LaunchAgents")), []);
  assert.equal(existsSync(join(f.home, "loaded")), false);
  assert.equal(f.calls(), "start\nstart\n");
});

test("installer restores the plist without retrying a refused bootout", mac, t => {
  const f = fixture(t);
  const original = f.loaded();
  writeFileSync(join(f.home, "fail-stop"), "");
  assert.equal(f.run({ PI_JOBS_ALLOWED_HOSTS: "new.test" }).status, 1);
  assert.deepEqual(readFileSync(f.plist), original);
  assert.deepEqual(f.loaded(), original);
  assert.equal(f.calls(), "start\nstop\n");
  f.checkFiles();
});

test("installer rolls back on bootstrap failure and failed health check", mac, t => {
  const f = fixture(t);
  const original = f.loaded();
  writeFileSync(join(f.home, "fail-start"), "");
  for (const hosts of ["bootstrap.test", "unhealthy.test"]) {
    const result = f.run({ PI_JOBS_ALLOWED_HOSTS: hosts });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /restoring/);
    assert.deepEqual(readFileSync(f.plist), original);
    assert.deepEqual(readFileSync(f.backup), original);
    assert.deepEqual(f.loaded(), original);
    f.checkFiles();
  }
  assert.equal(f.calls(), "start\nstop\nstart\nstart\nstop\nstart\nstop\nstart\n");
});
