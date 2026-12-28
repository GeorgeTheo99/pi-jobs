import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

// No API access needed for client-side rejections. Successful round trips use the real app in handoff.test.ts.
test("team CLI rejects unsafe documents, invalid arguments and non-owner execution contexts", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-jobs-team-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, PATH: process.env.PATH, PI_JOBS_STATE_DIR: root, PI_JOBS_PORT: "18790" };
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => promisify(execFile)(process.execPath,
    [path.resolve("src/cli.ts"), "team", ...args], { env: { ...env, ...extra }, timeout: 10_000 });
  for (const flag of ["PI_JOBS_MANAGER", "PI_JOBS_RUN_ID", "PI_JOBS_CHAT_ID"]) {
    await assert.rejects(run(["export"], { [flag]: "1" }), /personal API token|read-only inside an unattended run|interactive Pi session/);
  }
  await assert.rejects(run(["open", "../outside", "agent", "topic"]), /project-key/);
  await assert.rejects(run(["open", "product", "agent", "x".repeat(121)]), /topic must/);
  await assert.rejects(run(["import", "--file", "x", "--revision"]), /Missing value/);
  const file = path.join(root, "team.yaml");
  for (const source of ["x: &x [a]\ny: *x", "x: 1\nx: 2", "x: !custom hi", "x: 1\n---\ny: 2", "[]", "x".repeat(1024 ** 2 + 1)]) {
    writeFileSync(file, source);
    await assert.rejects(run(["import", "--file", file]), /Invalid JSON or YAML|configuration object|smaller than 1 MiB/);
  }
});
