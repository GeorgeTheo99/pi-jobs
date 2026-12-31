import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { ManagerTurn } from "../src/manager-rpc.ts";

const launcher = fileURLToPath(new URL("fixtures/pi-manager.mjs", import.meta.url));
function fixture(t: TestContext) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "manager-rpc-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const file = path.join(stateDir, "calls");
  const events: string[] = [];
  const replies: string[] = [];
  let turn: ManagerTurn;
  const make = (review = false, onChange?: (current: ManagerTurn) => void) => {
    turn = new ManagerTurn({ stateDir, serverOrigin: "http://127.0.0.1:1", sessionId: "same-manager", review,
      command: `env FOO=example '${launcher}' --mode json -p {prompt}`,
      env: { PATH: process.env.PATH, PI_JOBS_AUTO_APPROVE: "1", FIXTURE_CALLS: file },
      onChange: () => { events.push(JSON.stringify(turn.live)); onChange?.(turn); },
      onMessage: text => replies.push(text),
    });
    return turn;
  };
  return { make, events, replies, file };
}

test("manager streams only visible text and tool names; reviews cannot change the saved session’s tools", async t => {
  const { make, events, replies, file } = fixture(t);
  assert.deepEqual(await make().run("Inbox"), { error: null, stopped: false });
  assert.match(events.join(""), /Reviewing…\u2028/);
  assert.match(events.join(""), /jobs runs/);
  assert.doesNotMatch(events.join(""), /private reasoning|sensitive command/);
  assert.deepEqual(await make(true).run("Check"), { error: null, stopped: false });
  assert.deepEqual(await make().run("And now?"), { error: null, stopped: false });
  assert.equal(replies[1], "NO_UPDATE");
  assert.match(replies[2]!, /latest build/);
  const calls = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(calls.map(c => c.review), [false, true, false]);
  assert.deepEqual(calls[0], calls[2]);
  assert.equal(calls[0].id, "same-manager");
  assert.equal(calls[1].id, undefined);
});

test("display-only events before settlement preserve the final reply, including background notes", async t => {
  const { make, replies } = fixture(t);
  const turn = make();
  const result = await turn.run("Check the queue");
  assert.deepEqual(result, { error: null, stopped: false });
  assert.match(replies[0]!, /latest build/);
  assert.equal(turn.finalReply, replies[0]);
  assert.equal(turn.live.question, null);
});

test("a live wait exposes the public checklist step and time, not IDs, notes or tool output", async t => {
  const { make, events } = fixture(t);
  const turn = make();
  await turn.run("[wait]");
  const waiting = events.map(text => JSON.parse(text)).find(e => e.waitingSince);
  assert.equal(waiting.step, "Verify delivery");
  assert.doesNotMatch(events.join(""), /private|Earlier/);
  assert.equal(turn.live.waitingSince, undefined);
});

test("Pi questions take a single matching answer and preserve typed replies", async t => {
  const { make, replies } = fixture(t);
  const answered: string[] = [];
  const turn = make(false, current => {
    const question = current.live.question;
    if (!question) return;
    answered.push(question.method);
    queueMicrotask(() => {
      if (question.method === "select") {
        assert.throws(() => current.answer(question.id, { confirmed: true }), /current question/);
        assert.throws(() => current.answer(question.id, { value: "wrong" }), /options/);
        current.answer(question.id, { value: question.options!.at(-1)! });
      } else current.answer(question.id, { value: "Just the release" });
      assert.throws(() => current.answer(question.id, { cancelled: true }), /no longer/);
    });
  });
  assert.deepEqual(await turn.run("[select]"), { error: null, stopped: false });
  assert.deepEqual(answered, ["select", "input"]);
  assert.deepEqual(replies, ["Just the release"]);
});

test("ask_user accepts a custom reply directly without injecting it as a new owner message", async t => {
  const { make, replies } = fixture(t);
  let count = 0;
  const turn = make(false, current => {
    const q = current.live.question;
    if (!q || count) return;
    count++;
    queueMicrotask(() => {
      assert.equal(q.allowCustom, true);
      assert.deepEqual(q.options, ["All"]);
      current.answer(q.id, { value: "Only the client" });
    });
  });
  assert.deepEqual(await turn.run("[custom]"), { error: null, stopped: false });
  assert.deepEqual(replies, ["Only the client"]);
  assert.equal(count, 1);
});

test("legacy argument dumps and incomplete terminal pages cannot become approval buttons", async t => {
  const { make, events, replies } = fixture(t);
  for (const old of ["[old-page]", "[old-request]", "[old-fix]", "[old-reply]"]) {
    const result = await make().run(old);
    assert.match(result.error!, /Nothing was approved/);
  }
  assert.deepEqual(replies, []);
  assert.doesNotMatch(events.join(""), /runIds|Review 1\/3|Confirm pi-jobs/);
});

test("aborts, provider errors and early process exits never look like completed replies", async t => {
  const { make, replies } = fixture(t);
  assert.match((await make().run("[exit]")).error!, /disconnected/);
  assert.match((await make().run("[error]")).error!, /model access/);
  const turn = make(false, current => { if (current.live.question) current.stop(); });
  assert.equal((await turn.run("[confirm]")).stopped, true);
  assert.equal(turn.live.question, null);
  assert.deepEqual(replies, []);
});
