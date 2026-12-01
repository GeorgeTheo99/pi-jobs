import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { awakeTimeout } from "../src/awake.ts";

test("an awake timeout counts time awake: a sleep, however long, uses up one slice at most", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Awake, timers fire on time; after a sleep, the one that was pending fires once, overdue (one tick).
  const awake = (ms: number) => {
    for (let passed = 0; passed < ms; passed += 1_000) t.mock.timers.tick(1_000);
  };
  const sleep = (ms: number) => t.mock.timers.tick(ms);
  let due = 0;
  awakeTimeout(() => due++, 60_000);
  awake(30_000);
  sleep(8 * 60 * 60_000);
  assert.equal(due, 0, "a setTimeout of 60 s would have fired on waking");
  awake(24_000);
  assert.equal(due, 0, "30 s awake, a 5 s slice for the sleep, 24 s awake");
  awake(1_000);
  assert.equal(due, 1);

  const cleared = awakeTimeout(() => due++, 60_000);
  awake(30_000);
  cleared.clear();
  awake(120_000);
  assert.equal(due, 1, "cleared before it was due");
});

test("a process frozen past its limit, as a sleeping Mac freezes it, still gets the rest of its time", async () => {
  const awakeModule = fileURLToPath(new URL("../src/awake.ts", import.meta.url));
  const script = `import { awakeTimeout } from ${JSON.stringify(awakeModule)};
    awakeTimeout(() => { console.log("due"); process.exit(0); }, 2000, 100);
    console.log("armed");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  let resumedAt = 0;
  const dueAfterMs = await new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      if (text.includes("armed")) {
        child.kill("SIGSTOP");
        setTimeout(() => {
          resumedAt = Date.now();
          child.kill("SIGCONT");
        }, 2_500);
      }
      if (text.includes("due")) resolve(Date.now() - resumedAt);
    });
  });
  assert.ok(dueAfterMs > 1_000, `due ${dueAfterMs} ms after it resumed; a plain timer is due at once`);
});
