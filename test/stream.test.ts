import assert from "node:assert/strict";
import test from "node:test";
import { withLiveStream } from "../src/agents.ts";
import { LiveTracker, StreamParser, extractThinkingLabel, formatToolCall } from "../src/stream.ts";

test("withLiveStream injects streaming JSON flags for Pi and Claude print commands only", () => {
  assert.deepEqual(withLiveStream(["pi", "-p", "hello"]), {
    argv: ["pi", "--mode", "json", "-p", "hello"],
    protocol: "pi-json",
  });
  assert.deepEqual(withLiveStream(["pi", "agy", "neon", "--session-id", "s1", "-p", "hello"]), {
    argv: ["pi", "agy", "neon", "--session-id", "s1", "--mode", "json", "-p", "hello"],
    protocol: "pi-json",
  });
  assert.deepEqual(withLiveStream(["env", "A=1", "/opt/bin/pi-work", "-p", "hello"]), {
    argv: ["env", "A=1", "/opt/bin/pi-work", "--mode", "json", "-p", "hello"],
    protocol: "pi-json",
  });
  // Respects explicit --mode flag.
  assert.deepEqual(withLiveStream(["pi", "--mode", "text", "-p", "hello"]), {
    argv: ["pi", "--mode", "text", "-p", "hello"],
    protocol: "text",
  });
  assert.deepEqual(withLiveStream(["pi", "--mode=json", "-p", "hello"]), {
    argv: ["pi", "--mode=json", "-p", "hello"],
    protocol: "pi-json",
  });
  // Non-print custom Pi wrapper stays plain text.
  assert.deepEqual(withLiveStream(["pi", "edit", "hello"]), {
    argv: ["pi", "edit", "hello"],
    protocol: "text",
  });
  // Claude Code print mode gets stream-json + verbose.
  assert.deepEqual(withLiveStream(["claude", "-p", "hello", "--permission-mode", "bypassPermissions"]), {
    argv: ["claude", "-p", "hello", "--permission-mode", "bypassPermissions", "--output-format", "stream-json", "--verbose"],
    protocol: "claude-json",
  });
  assert.deepEqual(withLiveStream(["claude", "-p", "hello", "--output-format", "json"]), {
    argv: ["claude", "-p", "hello", "--output-format", "json"],
    protocol: "text",
  });
  // Codex and other commands stay plain text.
  assert.deepEqual(withLiveStream(["codex", "exec", "hello"]), {
    argv: ["codex", "exec", "hello"],
    protocol: "text",
  });
});

test("formatToolCall formats common tools cleanly and shortens workspace paths", () => {
  assert.equal(formatToolCall("bash", { command: "npm test\necho done" }), "Running: npm test");
  assert.equal(formatToolCall("read", { path: "/tmp/wt/src/runner.ts" }, "/tmp/wt"), "Reading src/runner.ts");
  assert.equal(formatToolCall("edit", { file_path: "/tmp/wt/ui/src/App.tsx" }, "/tmp/wt"), "Editing ui/src/App.tsx");
  assert.equal(formatToolCall("grep", { pattern: "LiveStatus", path: "/tmp/wt/src" }, "/tmp/wt"), 'Searching "LiveStatus" in src');
  assert.equal(formatToolCall("custom_tool", { description: "Query database" }), "custom_tool: Query database");
});

test("extractThinkingLabel prefers bold headings and falls back to the latest readable sentence", () => {
  assert.equal(
    extractThinkingLabel("**Checking the codebase**\nLet me read runner.ts.\n**Updating the UI**\nNow I will edit Conversation.tsx."),
    "Updating the UI",
  );
  assert.equal(
    extractThinkingLabel("Let me inspect the failing test output first. Then I can patch it."),
    "Let me inspect the failing test output first.",
  );
});

test("StreamParser parses Pi JSON events, tracks tools and thinking, and extracts clean final text", () => {
  const tracker = new LiveTracker("agent", "Starting agent…");
  const notes: string[] = [];
  const plain: string[] = [];
  const parser = new StreamParser({
    protocol: "pi-json",
    tracker,
    cwd: "/repo",
    onNote: (m) => notes.push(m),
    onPlainText: (t) => plain.push(t),
  });

  const send = (obj: unknown) => parser.pushStdout(`${JSON.stringify(obj)}\n`);
  send({ type: "session", id: "s1" });
  send({ type: "turn_start" });
  send({ type: "message_start", message: { role: "assistant", content: [] } });
  send({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } });
  send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "**Checking git status**" } });
  assert.equal(tracker.snapshot().headline, "Checking git status");

  send({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Checking the repo first." }] } });
  send({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "/repo/src/app.ts" } });
  let snap = tracker.snapshot();
  assert.equal(snap.headline, "Reading src/app.ts");
  assert.equal(snap.toolCount, 1);
  assert.equal(snap.entries.at(-1)?.status, "running");

  send({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", isError: true, result: { content: [{ type: "text", text: "ENOENT: missing" }] } });
  snap = tracker.snapshot();
  assert.equal(snap.entries.at(-1)?.status, "error");
  assert.equal(snap.entries.at(-1)?.detail, "ENOENT: missing");

  send({ type: "message_start", message: { role: "assistant", content: [] } });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "All fixed.\n\n" } });
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Verdict: fixed" } });
  assert.equal(tracker.snapshot().preview, "All fixed.\n\nVerdict: fixed");

  send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All fixed.\n\nVerdict: fixed" }] } });
  const final = parser.finish();
  assert.equal(final.structured, true);
  assert.equal(final.finalText, "All fixed.\n\nVerdict: fixed");
  assert.equal(final.errorMessage, null);
  assert.equal(plain.length, 0);
  assert.ok(notes.some((n) => n === "→ Reading src/app.ts"));
  assert.ok(notes.some((n) => n.startsWith("✗ read failed:")));
});

test("StreamParser reports error stopReason from Pi JSON even when CLI exits 0", () => {
  const tracker = new LiveTracker("agent", "Starting agent…");
  const parser = new StreamParser({ protocol: "pi-json", tracker });
  parser.pushStdout(
    `${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "API rate limit exceeded", content: [] } })}\n`,
  );
  const final = parser.finish();
  assert.equal(final.structured, true);
  assert.equal(final.errorMessage, "API rate limit exceeded");
});

test("StreamParser parses Claude Code stream-json events", () => {
  const tracker = new LiveTracker("agent", "Starting agent…");
  const notes: string[] = [];
  const parser = new StreamParser({ protocol: "claude-json", tracker, cwd: "/repo", onNote: (m) => notes.push(m) });
  const send = (obj: unknown) => parser.pushStdout(`${JSON.stringify(obj)}\n`);
  send({ type: "system", subtype: "init", model: "claude-opus" });
  send({
    type: "assistant",
    message: {
      content: [
        { type: "thinking", thinking: "**Reading config**\nChecking settings." },
        { type: "tool_use", id: "tu1", name: "Bash", input: { command: "git diff" } },
      ],
    },
  });
  assert.equal(tracker.snapshot().headline, "Running: git diff");
  assert.equal(tracker.snapshot().toolCount, 1);
  send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", is_error: false }] } });
  send({ type: "result", subtype: "success", is_error: false, result: "Done.\n\nVerdict: implemented" });
  const final = parser.finish();
  assert.equal(final.structured, true);
  assert.equal(final.finalText, "Done.\n\nVerdict: implemented");
  assert.equal(final.errorMessage, null);
  assert.deepEqual(notes, ["→ Running: git diff"]);
});

test("StreamParser falls back cleanly to plain text when a Pi command emits non-JSON output", () => {
  const tracker = new LiveTracker("agent", "Starting agent…");
  const plain: string[] = [];
  const parser = new StreamParser({ protocol: "pi-json", tracker, onPlainText: (t) => plain.push(t) });
  parser.pushStdout("Fixed everything\nVerdict: fixed\n");
  const final = parser.finish();
  assert.equal(final.structured, false);
  assert.equal(plain.join(""), "Fixed everything\nVerdict: fixed\n");
  assert.equal(tracker.snapshot().headline, "Verdict: fixed");
});

test("LiveTracker hides in-progress pi-jobs-actions JSON fences in management chat preview", () => {
  const tracker = new LiveTracker("agent", "Thinking…", { hideActionsFence: true });
  tracker.setMarkdownPreview("I can pause that job.\n\n```pi-jobs-actions\n[{\"type\": \"pause\"");
  const snap = tracker.snapshot();
  assert.equal(snap.preview, "I can pause that job.");
  assert.equal(snap.headline, "Preparing proposed changes…");
});
