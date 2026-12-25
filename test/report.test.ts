import assert from "node:assert/strict";
import { test } from "node:test";
import { extractFailureReason, onlyTimedOut } from "../src/report.ts";

const footer = `Test Files  1 failed (1)
      Tests  1 failed | 3 passed (4)
   Start at  12:00:00
   \x1b[2mDuration\x1b[22m  5.23s (tests 5.01s)`;
const timeout = `\x1b[41m FAIL \x1b[49m queue.test.ts > drains jobs
\x1b[31mError\x1b[39m: Test timed out in 5000ms.
If this is a long-running test, pass a timeout value as the last argument.`;
const assertion = `\x1b[41m FAIL \x1b[49m queue.test.ts > preserves order
\x1b[31mAssertionError\x1b[39m: expected 2 to be 1
 ❯ queue.test.ts:24:7`;

test("extractFailureReason pairs colored Vitest headings and exceptions above statistics", () => {
  const progress = "× drains jobs 5001ms\n  → Test timed out in 5000ms.";
  assert.equal(extractFailureReason(`${progress}\n${timeout}\n${footer}`), "FAIL queue.test.ts > drains jobs — Error: Test timed out in 5000ms.");
  assert.equal(extractFailureReason(`${assertion}\n${footer}`), "FAIL queue.test.ts > preserves order — AssertionError: expected 2 to be 1");
  assert.equal(extractFailureReason(`× drains jobs\n${footer}`), "× drains jobs");
});

test("extractFailureReason never summarizes mixed failures as a lone timeout", () => {
  for (const failures of [[timeout, assertion], [assertion, timeout]]) {
    const result = extractFailureReason([...failures, footer].join("\n"))!;
    assert.match(result, /^Mixed assertion and timeout failures:/);
    assert.match(result, /preserves order — AssertionError/);
    assert.match(result, /drains jobs — Error: Test timed out/);
  }
});

test("extractFailureReason prefers structured errors, including escaped color codes", () => {
  const error = JSON.stringify({ error: "\x1b[31mSync failed\x1b[0m" });
  assert.equal(extractFailureReason(`${timeout}\n\x1b[32m${error}\x1b[0m`), "Sync failed");
  assert.equal(extractFailureReason('{"failures":[["sync","offline"]]}'), "sync: offline");
});

test("extractFailureReason keeps explicit errors and bounded plain text, not the footer", () => {
  assert.equal(extractFailureReason(`\x1b[31mError\x1b[0m: missing file\ncleanup done\n${footer}`), "Error: missing file");
  assert.equal(extractFailureReason(`build stopped\n${footer}`, 9), "build st…");
  assert.equal(extractFailureReason(footer), null);
});

test("extractFailureReason shows every alert and drops bracketed timestamps", () => {
  assert.equal(extractFailureReason(JSON.stringify({ daily: [], alerts: ["cache reuse down", "1 stale hold"] }, null, 2)), "cache reuse down; 1 stale hold");
  assert.equal(extractFailureReason('{"alerts":[]}'), '{"alerts":[]}');
  const sync = "[2026-12-24 06:31:17] FAIL: Vendor sync — Request failed [1012]: token has expired\n[2026-12-24 06:31:30] ===== Done with 1 failure(s) =====";
  assert.equal(extractFailureReason(sync), "FAIL: Vendor sync — Request failed [1012]: token has expired");
});

test("onlyTimedOut accepts timeouts alone", () => {
  assert.equal(onlyTimedOut(`${timeout}\n${footer}`), true);
  assert.equal(onlyTimedOut("ERROR    asyncio:base.py:18 Unhandled exception\nFAILED tests/test_a.py::T::test_x - TimeoutError\n1 failed, 3 passed"), true);
  for (const mixed of [[timeout, assertion], [assertion, timeout]]) assert.equal(onlyTimedOut(mixed.join("\n")), false);
  assert.equal(onlyTimedOut("FAILED tests/test_a.py::test_x - TimeoutError\nFAILED tests/test_a.py::test_y - AssertionError: no"), false);
  for (const unclear of ["FAILED tests/test_a.py::test_x", "FAIL    0s  test-package.sh\nrequest timed out", "✖ nesting stays bounded (5146ms)\n'test timed out after 5000ms'", "exit 1", ""]) {
    assert.equal(onlyTimedOut(unclear), false, unclear);
  }
  // The check's own time limit: only when no test had failed before it.
  assert.equal(onlyTimedOut("1428 passed\ntransforming...", true), true);
  assert.equal(onlyTimedOut(assertion, true), false);
});
