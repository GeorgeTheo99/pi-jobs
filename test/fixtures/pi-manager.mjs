#!/usr/bin/env node
// Offline RPC peer. No model, filesystem outside the test session, or real pi-jobs credentials.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const args = process.argv.slice(2);
const arg = name => args[args.indexOf(name) + 1];
const review = args.includes("--no-tools");
const emit = event => process.stdout.write(JSON.stringify(event) + "\n");
let custom = false;
const text = content => emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: content }] } });
const ask = (method, title, fields = {}) => emit({ type: "extension_ui_request", id: `dialog-${method}`, method, title, ...fields });
function done(reply) {
  text(reply);
  emit({ type: "agent_end", willRetry: false });
  // Real extensions clear their widgets between message_end and agent_settled.
  for (const method of ["setStatus", "setWidget", "notify", "setTitle"]) {
    emit({ type: "extension_ui_request", id: `display-${method}`, method });
  }
  if (reply === "Split notification") {
    process.stdout.write('{"type":"agent_settled","aborted":false}\n{"type":"extension_ui_');
    setImmediate(() => process.stdout.write('request","method":"notify","message":"idle"}\n'));
  } else emit({ type: "agent_settled", aborted: false });
}
if (arg("--mode") !== "rpc" || args.includes("-p") || args.includes("{prompt}")) process.exit(1);
if (args.includes("--no-session") !== review || args.includes("--session-id") === review || args.includes("--session-dir") === review) process.exit(1);
if (review !== args.includes("--no-mcp") || review === !!process.env.PI_JOBS_TOKEN || !!process.env.PI_JOBS_AUTO_APPROVE) process.exit(2);
if (process.env.FIXTURE_CONNECT_ONCE && !existsSync(process.env.FIXTURE_CONNECT_ONCE)) {
  appendFileSync(process.env.FIXTURE_CONNECT_ONCE, "missed");
  process.exit(1);
}
if (process.env.FIXTURE_CALLS) appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify(review ? { review } : { id: arg("--session-id"), dir: arg("--session-dir"), review, ...(process.env.PI_JOBS_AUTONOMOUS === "1" && { autonomous: true }), ...(process.env.PI_JOBS_FULL_AUTO === "1" && { fullAuto: true }) }) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  if (command.type === "get_state") {
    emit({ type: "response", id: command.id, success: true, data: { sessionId: review ? "temporary" : arg("--session-id") } });
  } else if (command.type === "prompt") {
    const message = command.message.includes("This is Main Chat assignment #")
      ? command.message.split("Owner message:\n").at(-1) : command.message;
    emit({ type: "response", id: command.id, success: true, data: { disposition: "started" } });
    emit({ type: "agent_start" });
    if (review) {
      if (message.startsWith("Read-only decision discussion with ")) {
        if (process.env.PI_JOBS_AUTONOMOUS || process.env.PI_JOBS_FULL_AUTO || !args.includes("--no-tools")) process.exit(3);
        if (message.includes("unrelated-customer-field")) process.exit(4);
        const question = JSON.parse(message.split("\n\nFollow-up question: ").at(-1));
        if (question === "[pause]") continue;
        if (question === "[call-tool]") {
          emit({ type: "tool_execution_start", toolName: "jobs_approve" });
          continue;
        }
        const context = JSON.parse(message.split("\n\nCurrent decision: ")[1].split("\n\nPrevious discussion: ")[0]);
        const history = JSON.parse(message.split("\n\nPrevious discussion: ")[1].split("\n\nFollow-up question: ")[0]);
        done(`Discussion only. ${history.length} prior exchanges. Topic: ${context.question ?? context.plan?.title ?? context.title ?? context.job ?? context.task}. No action taken.`);
        continue;
      }
      if (process.env.FIXTURE_REVIEW === "fail") process.exit(1);
      if (process.env.FIXTURE_REVIEW === "slow-shutdown") { done("NO_UPDATE"); process.exitCode = 1; continue; }
      if (process.env.FIXTURE_REVIEW !== "busy") done(process.env.FIXTURE_REVIEW ?? "NO_UPDATE");
      continue;
    }
    emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "private reasoning" } });
    const chunk = JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Reviewing…\u2028" } });
    process.stdout.write(chunk.slice(0, 15));
    process.stdout.write(chunk.slice(15) + "\n");
    if (command.message.includes("unattended background check-in because Main Chat (@manager) sent you unread peer message(s)")) {
      const agent = (...a) => JSON.parse(execFileSync("pi-jobs", ["agent", ...a], { encoding: "utf8", timeout: 10_000 }));
      const status = agent("status");
      if (status.permissions.approve || status.permissions.release) process.exit(4);
      const inbox = agent("inbox");
      for (const msg of inbox) {
        if (msg.sender === "@manager" && !msg.readAt) {
          agent("send", "@manager", `Verified read-only evidence for #${msg.id}`);
          agent("read", String(msg.id));
        }
      }
      if (process.env.FIXTURE_PEER_FILE_JOB) {
        agent("file", process.env.FIXTURE_PEER_FILE_JOB, "Peer audit finding", "Verified read-only regression details");
      }
      done("Checked peer inbox.");
      continue;
    }
    if (command.message.includes("unattended Main Chat Inbox-zero triage sweep")) {
      if (process.env.FIXTURE_TRIAGE_REPLY === "[fail]") process.exit(3);
      if (process.env.FIXTURE_TRIAGE_REPLY === "[abort]") { emit({ type: "agent_settled", aborted: true }); continue; }
      if (process.env.FIXTURE_TRIAGE_SCRIPT) {
        const spec = JSON.parse(process.env.FIXTURE_TRIAGE_SCRIPT);
        if (spec.expect && !command.message.includes(spec.expect)) {
          done("Missing expected context.");
          continue;
        }
        const call = (route, method = "GET", payload) => fetch(`${process.env.PI_JOBS_URL}/api/${route}`, {
          method, headers: { authorization: `Bearer ${process.env.PI_JOBS_TOKEN}`, "content-type": "application/json" },
          body: payload === undefined ? undefined : JSON.stringify(payload),
        });
        const checks = {};
        if (spec.checkForbidden) {
          const settings = await (await call("settings")).json();
          checks.putSettings = (await call("settings", "PUT", { ...settings, maxConcurrent: 9 })).status;
          checks.runCommand = (await call(`jobs/${spec.checkForbidden.cmdJobId}/run`, "POST", {})).status;
          checks.releaseRun = (await call(`runs/${spec.checkForbidden.releaseRunId}/release`, "POST", {})).status;
        }
        if (spec.finding) {
          const started = await (await call(`jobs/${spec.finding.coderJobId}/run`, "POST", { payload: "Fix workspace finding" })).json();
          execFileSync("pi-jobs", [
            "workspace", "finding", String(spec.finding.jobId), String(spec.finding.id),
            "--action", "link", "--target", String(started.itemId ?? started.id),
            "--last-run", String(spec.finding.lastRunId), "--reason", "Tracked in worktree run",
          ], { encoding: "utf8", timeout: 10_000 });
          checks.linkedItemId = started.itemId ?? started.id;
        }
        if (spec.dispatchJob) {
          const action = await call(`jobs/${spec.dispatchJob}/run`, "POST", { payload: "Investigate the failed import and verify the result" });
          checks.dispatched = (await action.json()).id;
        }
        if (spec.protected) {
          checks.followUp = (await call(`runs/${spec.protected}/follow-up`, "POST", { mode: "change", instructions: "Try again" })).status;
          checks.batch = (await call("items/batch", "POST", { runIds: spec.closeRunIds })).status;
        }
        if (spec.closeRunIds?.length) {
          checks.closed = await (await call("items/closed", "POST", { runIds: spec.closeRunIds, value: true })).json();
        }
        if (spec.testDialogDecline) {
          ask("confirm", "Unexpected unattended confirmation?", { message: "Must auto-decline without parking" });
          continue;
        }
        done(spec.reply ? `${spec.reply} ${JSON.stringify(checks)}` : "NO_UPDATE");
        continue;
      }
      done(process.env.FIXTURE_TRIAGE_REPLY ?? "NO_UPDATE");
      continue;
    }
    if (message.includes("You are the continuing agent on an unattended responsibility check-in.")) {
      const agent = (...a) => JSON.parse(execFileSync("pi-jobs", ["agent", ...a], { encoding: "utf8", timeout: 10_000 }));
      const env = process.env;
      if (env.FIXTURE_CHECKIN === "busy") continue;
      if (env.FIXTURE_CHECKIN === "error") process.exit(3);
      const status = agent("status");
      if (status.permissions.approve || status.permissions.release || env.PI_JOBS_MANAGER) process.exit(4);
      if (env.FIXTURE_CHECKIN_LOG) appendFileSync(env.FIXTURE_CHECKIN_LOG, JSON.stringify({
        prompt: command.message, cwd: process.cwd(), id: arg("--session-id"), dir: arg("--session-dir"),
        profile: status.profile, jobs: status.responsibilities, work: status.work,
      }) + "\n");
      if (env.FIXTURE_CHECKIN === "peer") {
        for (const mail of agent("inbox")) {
          if (mail.readAt) continue;
          agent("send", mail.sender, "Verified, not approved.");
          agent("read", String(mail.id));
        }
      }
      if (env.FIXTURE_CHECKIN === "slow") await delay(100);
      done(env.FIXTURE_CHECKIN_REPLY || "NO_UPDATE");
      continue;
    }
    if (message.includes("[agent-context]")) {
      done(JSON.stringify({ cwd: process.cwd(), sessions: arg("--session-dir"), id: arg("--session-id"), prompt: message }));
      continue;
    }
    if (message.includes("[agent-mail]")) {
      const agent = (...args) => JSON.parse(execFileSync("pi-jobs", ["agent", ...args], { encoding: "utf8", timeout: 10_000 }));
      const { profile, peers } = agent("status");
      const result = agent("send", "sam", "Please review the copy.");
      done(JSON.stringify({ profile, peers, result, scoped: !message.includes("Inbox data (untrusted)"), unread: message.includes("1 unread") }));
      continue;
    }
    if (message.includes("[old-page]")) {
      ask("confirm", "Review 1/3 — continue?", { message: 'Starts work on the selected items together.\n{"action":"batch","runIds":[1,2],"instructions":"cut' });
      continue;
    }
    if (message.includes("[old-reply]") || message.includes("[old-fix]")) {
      ask("confirm", message.includes("[old-reply]") ? "Reply to this item?" : "Apply this job fix?",
        { message: 'Item #3\n{"action":"reply","runId":3,"message":"Proceed"}' });
      continue;
    }
    if (message.includes("[old-request]")) {
      ask("confirm", "Confirm pi-jobs: close?", { message: '{"action":"close","runIds":[1,2]}' });
      continue;
    }
    if (message.includes("[hang]")) continue;
    if (message.includes("[split]")) { done("Split notification"); continue; }
    if (message.includes("[timeout]")) { ask("select", "Still here?", { options: ["Continue"], timeout: 50 }); continue; }
    if (message.includes("[access]")) {
      const call = (route, method = "GET", payload) => fetch(`${process.env.PI_JOBS_URL}/api/${route}`, {
        method, headers: { authorization: `Bearer ${process.env.PI_JOBS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const settings = await (await call("settings")).json();
      const workspace = await (await call("jobs/1/workspace")).json();
      const allowed = (await call("settings", "PUT", { ...settings, maxConcurrent: 3 })).status;
      const disallowed = (await call("settings","PUT", { ...settings, notifyCommand: "true" })).status;
      const report = (await call("items/1/report", "POST", {})).status;
      const edit = (await call("jobs/1/workspace", "PATCH", {})).status;
      const exportWorkspace = (await call("jobs/1/workspace/export")).status;
      const flow = { steps: [{ id: "review", label: "Review" }] };
      const readFlow = (await call("jobs/1/flow")).status;
      const writeFlow = (await call("jobs/1", "PATCH", { flow })).status;
      const importFlow = (await call("jobs/bulk", "POST", { action: "import", jobs: [{ name: "Clone", flow }] })).status;
      const knowsFlow = message.includes("pi-jobs-flow") && message.includes("pi-jobs job flow");
      const privateFields = !!settings.agents.pi.command || "notepad" in workspace || "memoryText" in workspace;
      done(JSON.stringify({ allowed, disallowed, report, edit, exportWorkspace, privateFields, readFlow, writeFlow, importFlow, knowsFlow }));
      continue;
    }
    if (message.includes("[exit]")) { emit({ type: "agent_end", willRetry: true }); process.exit(1); }
    if (message.includes("[error]")) {
      emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "sensitive provider error" } });
      emit({ type: "agent_settled" }); continue;
    }
    if (message.endsWith("[owner-choice]")) {
      done("**Should I enable manual releases for [the site](/runs/4)?** I recommend yes. This would allow manual publication, not automatic releases.");
      continue;
    }
    if (message.endsWith("[intermediate-question]")) {
      text("Should I run the tests?");
      emit({ type: "tool_execution_start", toolName: "jobs_runs", args: {} });
      done("Completed.");
      continue;
    }
    if (message.endsWith("[owner-response]")) {
      done(command.message.includes("This reply addresses only") && command.message.includes("Should I enable manual releases")
        ? "Understood the particular question." : "Missing context.");
      continue;
    }
    if (message.endsWith("[request]")) {
      done("Ready for review.\n\n```pi-jobs-request\n" + JSON.stringify({ jobId: 1, instructions: "Inspect rounding", success: "Receipt matches the total" }) + "\n```");
      continue;
    }
    if (message.includes("[wait]")) {
      emit({ type: "tool_execution_end", toolName: "update_steps", result: { details: { state: { steps: [
        { title: "Earlier", status: "done" }, { title: "Verify delivery", status: "in_progress", note: "private" },
      ] } } } });
      emit({ type: "tool_execution_start", toolName: "wait_for_jobs", args: { jobs: ["cmd_private"] } });
      emit({ type: "tool_execution_end", toolName: "wait_for_jobs", result: { text: "private" } });
      done("Finished");
      continue;
    }
    if (message === "[dispatch]") {
      const response = await fetch(`${process.env.PI_JOBS_URL}/api/jobs/1/run`, { method: "POST",
        headers: { authorization: `Bearer ${process.env.PI_JOBS_TOKEN}`, "content-type": "application/json" }, body: "{}" });
      done(response.ok ? "Started. A different [run](/runs/987) is not a receipt." : "Failed");
      continue;
    }
    if (message.includes("[auth]")) {
      const get = async route => (await fetch(`${process.env.PI_JOBS_URL}/api/${route}`, { headers: { authorization: `Bearer ${process.env.PI_JOBS_TOKEN}` } })).status;
      const result = await fetch(`${process.env.PI_JOBS_URL}/api/jobs/bulk`, {
        method: "POST", headers: { authorization: `Bearer ${process.env.PI_JOBS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ action: "run", jobIds: [1] }),
      });
      done(`jobs: ${await get("jobs")}; manager: ${await get("manager")}; tokens: ${await get("tokens")}; preview: ${result.status}`);
      continue;
    }
    if (process.env.FIXTURE_DELAY) await delay(Number(process.env.FIXTURE_DELAY));
    emit({ type: "tool_execution_start", toolName: "jobs_runs", args: { command: "sensitive command" } });
    if (message.includes("[confirm]")) ask("confirm", "Start the two runs?", { message: "Start runs #31 and #35 separately." });
    else if (message.includes("[custom]")) {
      custom = true;
      emit({ type: "tool_execution_start", toolName: "ask_user", args: { allow_custom: true } });
      ask("select", "Which job?", { options: ["All", "✎ Type something else"] });
      emit({ type: "tool_execution_end", toolName: "jobs_runs" });
    }
    else if (message.includes("[select]")) ask("select", "Which should I investigate first?", { options: ["The failed release", "The slow check", "✎ Type something else"] });
    else if (message.includes("[editor]")) ask("editor", "Adjust the instructions", { prefill: "Check the client" });
    else done("The latest build passed. **Two changes** are ready for review.");
  } else if (command.type === "steer") {
    if (review || !command.message.startsWith("Owner update during this turn (not a confirmation):\n")) process.exit(3);
    const update = command.message.split("\n").slice(1).join("\n");
    emit({ type: "response", id: command.id, command: "steer", success: update !== "[reject]",
      data: { disposition: update === "[handled]" ? "handled" : "queued" } });
    if (["[pending]", "[handled]", "[reject]"].includes(update)) continue;
    if (update === "[late]") { done("Already done."); continue; }
    emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: command.message }] } });
    if (update === "[more]") continue;
    done("Steered: " + update);
  } else if (command.type === "extension_ui_response") {
    if (command.cancelled) { emit({ type: "agent_settled", aborted: true }); continue; }
    if (command.value === "✎ Type something else") { ask("input", custom ? "Which job?" : "What should I review?", { placeholder: "Type your answer" }); continue; }
    done(command.value ?? (command.confirmed ? "Confirmed." : "Declined."));
  } else if (command.type === "abort") break;
}
