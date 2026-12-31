import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ManagerAssignment, ManagerFrame, ManagerLive } from "../../../src/manager-types";
import { api } from "@/lib/api";
import { setChatDraft } from "@/lib/chatState";
import { inboxVisit } from "@/lib/inboxVisit";
import { Link, MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { WorkspacePage } from "./WorkspacePage";
import { ManagerPage as Manager } from "./ManagerPage";

function ManagerPage({ initial = "/" }: { initial?: string }) {
  return <MemoryRouter initialEntries={[initial]}>
    <Link to="/">Home</Link>
    <Link to="/factory">Factory</Link>
    <Routes>
      <Route element={<Outlet context={{ data: [] }} />}>
        <Route path="/" element={<Manager />} />
        <Route path="/factory" element={<WorkspacePage />} />
        <Route path="/outcomes" element={<WorkspacePage outcomes />} />
      </Route>
    </Routes>
  </MemoryRouter>;
}

const idle: ManagerFrame = {
  agent: null, defaultAgent: "pi", heartbeat: false, lastReview: null, lastCheck: null, reviewError: null,
  live: null, messages: [], hasEarlier: false,
};
const live: ManagerLive = { id: "turn1", activity: "Working", text: "", review: false, question: null };
const encoder = new TextEncoder();
let stream: ReadableStreamDefaultController<Uint8Array>;
let signal: AbortSignal;

function frame(value: Partial<ManagerFrame> = {}) {
  const bytes = encoder.encode(`: keepalive\n\ndata: ${JSON.stringify({ ...idle, ...value })}\n\n`);
  const split = bytes.findIndex(b => b >= 192) + 1 || 21;
  stream.enqueue(bytes.slice(0, split));
  stream.enqueue(bytes.slice(split));
}

beforeEach(() => {
  vi.spyOn(api, "managerStream").mockImplementation(async s => {
    signal = s;
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi", agents: { pi: { command: "pi -p {prompt}" } }, maxConcurrent: 2,
    publicUrl: null, notifyCommand: null, desktopNotifyCommand: null, chatScratchDir: "/scratch", agentInfo: [],
  });
  vi.spyOn(api, "changeManager").mockResolvedValue({});
  vi.spyOn(api, "tellManager").mockResolvedValue({});
  vi.spyOn(api, "assignManager").mockResolvedValue({ id: 23 });
  vi.spyOn(api, "answerManager").mockResolvedValue({});
  vi.spyOn(api, "stopManager").mockResolvedValue({});
  vi.spyOn(api, "steerManager").mockResolvedValue({});
});

afterEach(() => { setChatDraft("job-manager", ""); vi.restoreAllMocks(); });

test("expand a live wait to inspect the step and open a running or queued run", async () => {
  const runs = vi.spyOn(api, "activeRuns").mockResolvedValue([
    { id: 71, status: "running", jobName: "Payments" }, { id: 72, status: "queued", jobName: "Reports" },
  ]);
  render(<ManagerPage />);
  await act(async () => frame({ live: { ...live, activity: "wait for jobs", step: "Verify delivery", waitingSince: Date.now() } }));
  const button = screen.getByRole("button", { name: /Waiting for background work/ });
  expect(runs).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(screen.getByText("Verify delivery")).toBeTruthy();
  expect((await screen.findByRole("link", { name: "Payments #71 Running" })).getAttribute("href")).toBe("/runs/71");
  expect(screen.getByRole("link", { name: "Reports #72 Queued" }).getAttribute("href")).toBe("/runs/72");
  fireEvent.click(button);
  expect(screen.queryByText("Verify delivery")).toBeNull();
  runs.mockResolvedValue([]);
  fireEvent.click(button);
  expect(await screen.findByText("No active pi-jobs runs")).toBeTruthy();
});

test("a held plan drafts an editable reply without authorizing work or replacing another answer", async () => {
  render(<ManagerPage />);
  const messages: ManagerFrame["messages"] = [{ id: 10, at: 100, role: "review", text: "**Split the routing fix?**",
    suggestions: { planId: 42, choices: ["Fix routing separately", "Keep together"] } }];
  await act(async () => frame({ messages }));
  fireEvent.click(screen.getByRole("button", { name: "Fix routing separately" }));
  const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
  expect(editor.value).toBe("For plan #42, my preference is: Fix routing separately");
  expect(document.activeElement).toBe(editor);
  expect(screen.queryByText("Keep together")).toBeNull();
  expect(api.tellManager).not.toHaveBeenCalled();
  fireEvent.change(editor, { target: { value: editor.value + " without new permissions" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(api.tellManager).toHaveBeenCalledWith(expect.stringContaining("without new permissions"), undefined));
  await act(async () => frame({ messages, live: { ...live, question: { id: "q", method: "confirm", title: "Start work?" } } }));
  expect(screen.queryByText("Keep together")).toBeNull();
  expect(api.answerManager).not.toHaveBeenCalled();
});

test("Factory reuses the conversation; only final assistant proposals open as drafts", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([{ id: 1, name: "Triage", repoPath: "/demo" }] as Awaited<ReturnType<typeof api.jobs>>);
  vi.spyOn(api, "factory").mockResolvedValue({ plans: [], evidence: [], truncated: false });
  const run = { id: 7, jobId: 1, mode: "change", status: "awaiting_approval", payload: null };
  vi.spyOn(api, "items").mockResolvedValue([{ id: 7, latestWorkId: 7, state: "approval", runs: [run] }] as Awaited<ReturnType<typeof api.items>>);
  const proposal = "Inspect the cause first.\n\n```pi-jobs-flow\n" +
    JSON.stringify({ jobId: 1, updatedAt: "revision", flow: { steps: [{ id: "inspect", label: "Inspect" }] } }) + "\n```";
  render(<ManagerPage />);
  await act(async () => frame({ messages: [
    { id: 1, at: 10, role: "user", text: proposal }, { id: 2, at: 20, role: "assistant", text: proposal },
  ] }));
  expect(screen.getAllByText("Review in job")).toHaveLength(1);
  expect(screen.getByText("Review in job").getAttribute("href")).toBe("/jobs/1?view=flow");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this note" } });
  fireEvent.click(screen.getByText("Factory"));
  await screen.findByRole("group", { name: "Factory stages" });
  fireEvent.click(screen.getByRole("link", { name: "Home" }));
  await act(async () => frame());
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this note");
  fireEvent.click(screen.getByText("Factory"));
  fireEvent.click(await screen.findByText("Ask Main Chat"));
  await act(async () => frame());
  const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
  expect(editor.value).toContain("Keep this note\n\nReview the Factory stage");
  expect(editor.value).toContain("run IDs 7");
  expect(document.activeElement).toBe(editor);
  expect(api.tellManager).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
});

test.each([[true, false], [false, false], [false, true]])("share exactly one agent note (wide: %s, assignments: %s)", async (wide, assignments) => {
  const channels = [
    { key: "review", name: "Reviewer", latest: 1, unread: 1, waiting: false },
    { key: "editor", name: "Editor", latest: 4, unread: 1, waiting: true, question: "Keep this headline?" },
  ];
  vi.spyOn(api, "mail").mockResolvedValue({ hasEarlier: false, messages: [
    { ...channels[0], id: 1, text: "Run #14 · Links · succeeded\nTwo links fixed", at: 1, role: "report", read: false },
    { ...channels[1], id: 4, text: "New headline ready", at: 2, role: "notification", read: false },
  ] });
  vi.spyOn(api, "readMail").mockResolvedValue({});
  vi.spyOn(api, "discussMail").mockResolvedValue({});
  setChatDraft("job-manager", "What would you change?");
  render(<MemoryRouter><Routes>
    <Route element={<Outlet context={{ channels, work: wide ? {} : null }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  await act(async () => frame({ name: "Avery", assignments: assignments ? [] : undefined,
    messages: [{ id: 1, at: 1, role: "review", text: "I checked the order." }] }));
  expect(screen.queryByText("Inbox review")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Agent messages/ }));
  expect(await screen.findByText("Two links fixed")).toBeTruthy();
  expect(screen.getByText("New headline ready")).toBeTruthy();
  expect(screen.getByRole("link", { name: /Keep this headline/ }).getAttribute("href")).toBe("/channels/editor");
  expect(screen.getByRole("link", { name: "Reply to Editor" }).getAttribute("href")).toBe("/channels/editor");
  expect(api.readMail).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mark message from Editor read" })));
  expect(api.readMail).toHaveBeenCalledWith([{ key: "editor", id: 4 }]);
  fireEvent.click(screen.getAllByRole("button", { name: "Ask Avery" })[0]);
  expect(api.discussMail).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue("What would you change?")).toBeTruthy();
  expect(screen.getByText("Share Reviewer’s message with Avery")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
  if (assignments) {
    expect(api.assignManager).toHaveBeenCalledWith({ message: "What would you change?", requestId: expect.any(String), from: { key: "review", id: 1 } });
    expect(api.discussMail).not.toHaveBeenCalled();
  } else expect(api.discussMail).toHaveBeenCalledWith("What would you change?", { key: "review", id: 1 });
  expect(api.tellManager).not.toHaveBeenCalled();
  expect(api.answerManager).not.toHaveBeenCalled();
});

test("a legacy client waiting for approval never takes over the assignment composer", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ assignments: [], live: { ...live, question: { id: "old", method: "confirm", title: "Start now?" } } }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "yes" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
  expect(api.assignManager).toHaveBeenCalledWith(expect.objectContaining({ message: "yes" }));
  expect(api.answerManager).not.toHaveBeenCalled();
  expect(screen.getByText("Start now?")).toBeTruthy();
});

test("a persistent work decision does not take over the composer or require a live turn", async () => {
  const decide = vi.spyOn(api, "decideAssignment").mockResolvedValue({ ok: true });
  render(<ManagerPage />);
  await act(async () => frame({ assignments: [{ id: 19, createdAt: 1, updatedAt: 2, status: "completed", title: "Check payments",
    decision: { jobName: "Payments", jobId: 4, push: true, runId: 31, repo: "/shop", agent: "pi", revision: "exact", instructions: "Check rounding" },
  }] }));
  expect(screen.getByText("May push the working branch. No automatic release.")).toBeTruthy();
  expect(screen.getByText("Check rounding")).toBeTruthy();
  expect(screen.getByRole("textbox")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start follow-up" })));
  expect(decide).toHaveBeenCalledWith(19, "exact", true);
  expect(api.tellManager).not.toHaveBeenCalled();
});

test("an updated home name keeps the draft, messages and launcher in the same conversation", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ messages: [{ id: 1, role: "assistant", text: "Ready", at: 10 }] }));
  expect(screen.getByRole("heading", { name: "Main Chat" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Message Main Chat"), { target: { value: "Draft" } });
  await act(async () => frame({ name: "Avery" }));
  expect(screen.getByRole("heading", { name: "Avery" })).toBeTruthy();
  expect(screen.getByLabelText("Message Avery")).toBe(screen.getByDisplayValue("Draft"));
  expect(screen.getByLabelText("Pi launcher for Avery")).toBeTruthy();
  expect(screen.getByRole("log").textContent).toContain("Avery");
  expect(screen.getByText("Ready")).toBeTruthy();
  expect(api.managerStream).toHaveBeenCalledTimes(1);
});

test("an old Outcomes bookmark opens without the conversation or any message", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  vi.spyOn(api, "items").mockResolvedValue([]);
  vi.spyOn(api, "outcomes").mockResolvedValue([]);
  render(<ManagerPage initial="/?view=factory&stage=Goals" />);
  await screen.findByRole("heading", { name: "Outcomes" });
  expect(api.managerStream).not.toHaveBeenCalled();
  expect(api.tellManager).not.toHaveBeenCalled();
});

test("the work summary links to decisions, open outcomes and active work without sending a message", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([{ id: 4, name: "Shop" }] as Awaited<ReturnType<typeof api.jobs>>);
  const rows = [["failed", "Restore check"], ["running", "Check receipts"]].map(([state, title], i) => ({
    id: i + 1, state, latestWorkId: i + 1, runs: [{ id: i + 1, jobId: 4, mode: "change", payload: JSON.stringify({ title }) }],
  }));
  vi.spyOn(api, "outcomes").mockResolvedValue([
    { id: 6, goal: "Reliable receipts", status: "open" }, { id: 7, goal: "Retired goal", status: "stopped" },
  ] as Awaited<ReturnType<typeof api.outcomes>>);
  render(<MemoryRouter><Routes>
    <Route element={<Outlet context={{ data: [], work: { data: rows } }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  await act(async () => frame());
  expect((await screen.findByRole("link", { name: /Restore check/ })).getAttribute("href")).toBe("/runs/1");
  expect(screen.getByRole("link", { name: /Check receipts/ }).getAttribute("href")).toBe("/runs/2");
  expect(screen.getByRole("link", { name: "Reliable receipts" }).getAttribute("href")).toBe("/outcomes?id=6");
  expect(screen.queryByText("Retired goal")).toBeNull();
  expect(api.tellManager).not.toHaveBeenCalled();
});

test("Discuss keeps a decision open through multiple questions and preserves the normal reply and chat drafts", async () => {
  const decisions = [{ messageId: 11, title: "Keep the archive?", detail: "It preserves reports.", source: "Main Chat", to: "/?reply=11" }];
  const thread = { agent: "Main Chat", revision: "exact-decision",
    turns: [] as Awaited<ReturnType<typeof api.decisionDiscussion>>["turns"] };
  vi.spyOn(api, "decisionDiscussion").mockImplementation(async () => structuredClone(thread));
  const ask = vi.spyOn(api, "discussDecision").mockImplementation(async (_, body) => {
    const id = thread.turns.length + 1;
    thread.turns.push({ id, question: body.question, answer: id === 1 ? "It takes one day." : "About two dollars.", at: 1, status: "completed" });
    return { id };
  });
  vi.spyOn(api, "managerQuestion").mockResolvedValue({ id: 11, at: 10, text: decisions[0].title, dismissed: false });
  vi.spyOn(api, "dismissQuestion").mockResolvedValue({});
  const visit = inboxVisit();
  visit.saveReply(11, "An unsent decision");
  setChatDraft("job-manager", "An unrelated assignment");
  render(<MemoryRouter initialEntries={["/?view=needs-you"]}><Routes>
    <Route element={<Outlet context={{ visit, data: [], decisions }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  await act(async () => frame({ assignments: [] }));
  fireEvent.click(screen.getByRole("link", { name: "Discuss: Keep the archive?" }));
  const field = await screen.findByRole("textbox", { name: "Ask Main Chat" });
  expect(ask).not.toHaveBeenCalled();
  expect(screen.getByText(/won’t answer this request/)).toBeTruthy();
  fireEvent.change(field, { target: { value: "How long would this take?" } });
  fireEvent.click(screen.getByRole("button", { name: "Ask" }));
  await screen.findByText("It takes one day.");
  expect(ask).toHaveBeenCalledWith("question:11", { question: "How long would this take?", revision: "exact-decision", requestId: expect.any(String) });
  fireEvent.change(field, { target: { value: "How much?" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await screen.findByText("About two dollars.");
  expect(ask).toHaveBeenCalledTimes(2);
  fireEvent.change(field, { target: { value: "And next month?" } });
  fireEvent.click(screen.getByRole("link", { name: "← Needs you" }));
  expect(screen.getByRole("button", { name: "Needs you (1)" })).toBeTruthy();
  fireEvent.click(screen.getByRole("link", { name: /Discuss: Keep/ }));
  expect(await screen.findByDisplayValue("And next month?")).toBeTruthy();
  expect(screen.getByText("It takes one day.")).toBeTruthy();
  expect(screen.getByText("About two dollars.")).toBeTruthy();
  fireEvent.click(screen.getByRole("link", { name: "Reply →" }));
  expect(await screen.findByDisplayValue("An unsent decision")).toBeTruthy();
  expect(api.assignManager).not.toHaveBeenCalled();
  expect(api.answerManager).not.toHaveBeenCalled();
  expect(api.dismissQuestion).not.toHaveBeenCalled();
  setChatDraft("discuss:question:11:exact-decision", "");
});

test("a lost discussion receipt reuses the request ID and Stop targets only the side thread", async () => {
  const decisions = [{ messageId: 4, title: "Keep this build?", source: "Main Chat", to: "/?reply=4" }];
  const thread = { agent: "Main Chat", revision: "same-build", turns: [] as Awaited<ReturnType<typeof api.decisionDiscussion>>["turns"] };
  vi.spyOn(api, "decisionDiscussion").mockImplementation(async () => structuredClone(thread));
  const ask = vi.spyOn(api, "discussDecision").mockRejectedValueOnce(new Error("Not connected")).mockImplementationOnce(async (_, body) => {
    thread.turns.push({ id: 83, question: body.question, answer: null, at: 2, status: "running" });
    return { id: 83 };
  });
  const stop = vi.spyOn(api, "stopDiscussion").mockImplementation(async () => { thread.turns[0].status = "stopped"; return {}; });
  render(<MemoryRouter initialEntries={["/?view=needs-you&discuss=question:4"]}><Routes>
    <Route element={<Outlet context={{ data: [], decisions }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  await act(async () => frame({ assignments: [] }));
  fireEvent.change(await screen.findByRole("textbox", { name: "Ask Main Chat" }), { target: { value: "What happens?" } });
  fireEvent.click(screen.getByRole("button", { name: "Ask" }));
  expect(await screen.findByText("Not connected")).toBeTruthy();
  fireEvent.click(screen.getByRole("link", { name: "← Needs you" }));
  fireEvent.click(screen.getByRole("link", { name: /Discuss: Keep this build/ }));
  await screen.findByDisplayValue("What happens?");
  fireEvent.click(screen.getByRole("button", { name: "Ask" }));
  fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
  await screen.findByText("Stopped.");
  expect(ask.mock.calls[0]).toEqual(ask.mock.calls[1]);
  expect(stop).toHaveBeenCalledWith("question:4", 83);
  expect(api.stopManager).not.toHaveBeenCalled();
  expect(api.assignManager).not.toHaveBeenCalled();
});

test("the home summary includes outstanding replies even with no waiting items", async () => {
  const decisions = [{ messageId: 20, title: "Should I include mobile?", source: "Main Chat", to: "/?reply=20" }];
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  vi.spyOn(api, "outcomes").mockResolvedValue([]);
  render(<MemoryRouter><Routes>
    <Route element={<Outlet context={{ data: [], decisions, ownerTotal: 1, work: { data: [] } }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  await act(async () => frame({ messages: [{ id: 20, at: 50, text: decisions[0].title, role: "assistant" }] }));
  const summary = within(await screen.findByRole("complementary", { name: "Work summary" }));
  expect(summary.getByRole("link", { name: /Should I include mobile/ }).getAttribute("href")).toBe("/?reply=20");
  expect(screen.getByRole("link", { name: "Reply" }).getAttribute("href")).toBe("/?reply=20");
  expect(summary.queryByText(/No .*decisions waiting/)).toBeNull();
  expect(api.assignManager).not.toHaveBeenCalled();
});

test("Needs you separates blockers from ten routine updates, links the exact action and preserves drafts", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  vi.spyOn(api, "outcomes").mockResolvedValue([]);
  const decisions = [{ messageId: 11, title: "Should we keep the receipts?", detail: "I recommend keeping them for refunds.", source: "Main Chat", to: "/?reply=11" }];
  const plans = { 33: { messageId: 12, title: "Which map should open first?", detail: "I recommend the state map.", choices: ["State map", "Street map"] } };
  const work = { data: [
    { id: 32, state: "approval", latestWorkId: 32, runs: [
      { id: 32, jobId: 1, mode: "change", status: "awaiting_approval", payload: null },
      { id: 33, jobId: 1, mode: "propose", status: "succeeded", payload: null },
    ] },
    { id: 47, state: "review", canRelease: true, latestWorkId: 47, runs: [{ id: 47, jobId: 2, mode: "change", status: "succeeded",
      payload: "Improved invoice history", autoReleaseNote: "Needs your release decision: Outside the allowed files." }] },
    { id: 61, state: "running", latestWorkId: 61, runs: [{ id: 61, jobId: 3, mode: "change", status: "running", payload: null }] },
  ] };
  render(<MemoryRouter><Routes>
    <Route element={<Outlet context={{ data: [], decisions, plans, work }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  const messages: ManagerFrame["messages"] = [
    ...Array.from({ length: 10 }, (_, i) => ({ id: i + 1, role: "review" as const, at: 1, text: `Routine update ${i + 1}` })),
    { id: 11, at: 2, role: "review", text: decisions[0].title },
    { id: 12, at: 3, role: "review", text: plans[33].title, suggestions: { planId: 33, choices: plans[33].choices } },
    { id: 13, at: 4, role: "review", text: "**Should we release the [changes for Billing](/runs/47) or hold them?**" },
  ];
  await act(async () => frame({ messages, heartbeat: true, autonomous: true, fullAuto: true }));
  const log = within(screen.getByRole("log", { name: "Messages" }));
  expect(log.getAllByText("Update")).toHaveLength(10);
  expect(log.getAllByText("Needs you")).toHaveLength(3);
  const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: "An unrelated draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Needs you (3)" }));
  const list = within(screen.getByRole("region", { name: "Needs you" }));
  expect(list.getAllByRole("listitem")).toHaveLength(3);
  expect(list.queryByText(/Routine update/)).toBeNull();
  expect(list.getByText(decisions[0].detail)).toBeTruthy();
  expect(list.getByRole("link", { name: /Reply: Should we keep/ }).getAttribute("href")).toBe("/?reply=11");
  expect(list.getByRole("link", { name: /Review plan:/ }).getAttribute("href")).toBe("/runs/33");
  expect(list.getByRole("link", { name: /Discuss: Which map/ }).getAttribute("href")).toBe("/?view=needs-you&discuss=plan:33");
  expect(list.getByRole("link", { name: /Discuss: Release/ }).getAttribute("href")).toBe("/?view=needs-you&discuss=run:47");
  expect(list.getByRole("link", { name: /Review release:/ }).getAttribute("href")).toBe("/runs/47#release");
  expect(list.queryByRole("button", { name: "State map" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Conversation" }));
  expect(editor.value).toBe("An unrelated draft");
  fireEvent.change(editor, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Needs you (3)" }));
  fireEvent.click(screen.getByRole("button", { name: "State map" }));
  expect(editor.value).toBe("For plan #33, my preference is: State map");
  expect(api.assignManager).not.toHaveBeenCalled();
  expect(api.answerManager).not.toHaveBeenCalled();
});

test("a contextual run mention never hides a release, and stale attempts never reappear as blockers", async () => {
  const decisions = [{ messageId: 10, reminderId: 16, title: "Which region?", to: "/?reply=10", runIds: [30, 51] }];
  const work = { data: [
    { id: 30, state: "review", canRelease: true, latestWorkId: 30, runs: [{ id: 30, mode: "change", payload: "Map",
      autoReleaseNote: "Needs your release decision: Check the release" }] },
    { id: 40, state: "failed", latestWorkId: 40, runs: [{ id: 40, mode: "change", status: "failed" }, { id: 41, mode: "propose", status: "succeeded" }] },
    { id: 50, state: "review", latestWorkId: 51, runs: [{ id: 50, mode: "change" }, { id: 51, mode: "change" }] },
  ] };
  render(<MemoryRouter initialEntries={["/?view=needs-you"]}><Routes>
    <Route element={<Outlet context={{ data: [], work, decisions, plans: { 41: { title: "Old approval?" } } }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  await act(async () => frame({ fullAuto: true, autonomous: true, heartbeat: true,
    background: [{ key: "item:50", runId: 50, title: "Earlier attempt", next: "Old question?", nextAt: 1, blocked: true, attempts: 1 }],
    messages: [{ id: 16, role: "review", at: 50, text: "Which region?" }] }));
  const list = within(screen.getByRole("region", { name: "Needs you" }));
  expect(list.getAllByRole("listitem")).toHaveLength(2);
  expect(list.getByRole("link", { name: /Reply: Which region/ }).getAttribute("href")).toBe("/?reply=10");
  expect(list.getByRole("link", { name: /Review release/ }).getAttribute("href")).toBe("/runs/30#release");
  expect(list.queryByText(/Old/)).toBeNull();
});

test("Needs you follows live assignment and channel decisions, not unread messages or old plans", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  vi.spyOn(api, "outcomes").mockResolvedValue([]);
  const decisions = [{ title: "Approve the new scope?", to: "/?assignment=9", assignmentId: 9, source: "Main Chat" },
    { title: "Which image?", to: "/channels/design", source: "Design" }];
  const work = { data: [{ id: 32, state: "closed", latestWorkId: 32, runs: [{ id: 32, jobId: 1, mode: "change", status: "succeeded", payload: null }] }] };
  render(<MemoryRouter initialEntries={["/?view=needs-you"]}><Routes>
    <Route element={<Outlet context={{ data: [], work, decisions, plans: { 32: { title: "Old plan?" } },
      channels: [{ key: "billing", name: "Billing", unread: 10 }] }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  const assigned: ManagerAssignment = { id: 9, status: "waiting", createdAt: 1, updatedAt: 2, title: "Review checkout",
    live: { ...live, question: { id: "confirm", title: decisions[0].title, method: "confirm" } } };
  await act(async () => frame({ assignments: [assigned] }));
  const list = within(screen.getByRole("region", { name: "Needs you" }));
  expect(list.getAllByRole("listitem")).toHaveLength(2);
  expect(list.getByRole("link", { name: /Review: Approve/ }).getAttribute("href")).toBe("/?assignment=9");
  expect(list.getByRole("link", { name: /Reply: Which image/ }).getAttribute("href")).toBe("/channels/design");
  expect(list.getByRole("link", { name: /Discuss: Which image/ }).getAttribute("href")).toBe("/?view=needs-you&discuss=channel:design");
  expect(list.getByRole("link", { name: /Discuss: Approve/ }).getAttribute("href")).toBe("/?view=needs-you&discuss=assignment:9");
  await act(async () => frame({ assignments: [{ ...assigned, live: undefined, status: "completed" }] }));
  expect(list.getAllByRole("listitem")).toHaveLength(1);
  expect(list.queryByText("Old plan?")).toBeNull();
  expect(api.answerManager).not.toHaveBeenCalled();
});

test("background checks show the next step, not a running worker or a second copy of a pending decision", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  vi.spyOn(api, "outcomes").mockResolvedValue([]);
  const decisions = [{ messageId: 32, title: "Which currency should customers see?", detail: "Use local currency to avoid conversion fees.", source: "Main Chat", to: "/?reply=32" }];
  render(<MemoryRouter><Routes>
    <Route element={<Outlet context={{ data: [], decisions, ownerTotal: 1, work: { data: [] } }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  await act(async () => frame({ heartbeat: true, autonomous: true, fullAuto: true, background: [
    { key: "item:21", runId: 22, title: "Sync failed", next: "Check the next import", nextAt: Date.now() + 900_000, attempts: 1 },
    { key: "question:32", messageId: 32, title: decisions[0].title, next: "Waiting", nextAt: Date.now(), attempts: 1 },
  ] }));
  const summary = within(await screen.findByRole("complementary", { name: "Work summary" }));
  expect(summary.getByText(/Next check in 15 minutes/)).toBeTruthy();
  expect(summary.getByText(/Use local currency/)).toBeTruthy();
  expect(summary.queryByText("Being handled")).toBeNull();
  fireEvent.click(summary.getByText(/Background tasks · 1/));
  expect(summary.getByRole("link", { name: /Check the next import/ }).getAttribute("href")).toBe("/runs/22");
  expect(summary.getAllByText(decisions[0].title)).toHaveLength(1);
  expect(api.assignManager).not.toHaveBeenCalled();
});

test("an obsolete retry link shows the real attempt, not a second request for permission", async () => {
  vi.spyOn(api, "managerQuestion").mockResolvedValue({ at: 5, text: "Should I retry the import?", id: 123, dismissed: false, handledByRun: 46 });
  render(<MemoryRouter initialEntries={["/?reply=123"]}><Routes>
    <Route element={<Outlet context={{ visit: inboxVisit() }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  expect((await screen.findByRole("link", { name: "Check the result" })).getAttribute("href")).toBe("/runs/46");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.assignManager).not.toHaveBeenCalled();
});

test("a saved question replies only to that message; dismissing, undoing and retrying never answer a live dialog", async () => {
  const opened = { messageId: 123, title: "Should I enable releases?", to: "/?reply=123" };
  const record: Awaited<ReturnType<typeof api.managerQuestion>> = { at: 5, text: opened.title, id: 123, dismissed: false };
  const source = vi.spyOn(api, "managerQuestion").mockImplementation(async () => ({ ...record }));
  const dismiss = vi.spyOn(api, "dismissQuestion").mockImplementation(async (_, value) => { record.dismissed = value; });
  const visit = inboxVisit();
  render(<MemoryRouter initialEntries={[opened.to]}><Routes>
    <Route element={<Outlet context={{ visit, decisions: [opened] }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  await screen.findByText(opened.title);
  expect(source).toHaveBeenCalledWith(123);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss without replying" }));
  fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
  const box = await screen.findByRole("textbox");
  expect(dismiss.mock.calls).toEqual([[123, true], [123, false]]);
  expect(api.assignManager).not.toHaveBeenCalled();
  fireEvent.change(box, { target: { value: "Not until Friday" } });
  vi.mocked(api.assignManager).mockRejectedValueOnce(new Error("No connection")).mockImplementationOnce(async () => {
    record.response = { id: 23, status: "queued" };
    return { id: 23 };
  });
  fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  expect(await screen.findByText("No connection")).toBeTruthy();
  expect(screen.getByDisplayValue("Not until Friday")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
  expect((await screen.findByRole("link", { name: "Follow the response" })).getAttribute("href")).toBe("/?assignment=23");
  const sent = vi.mocked(api.assignManager).mock.calls;
  expect(sent[0][0]).toEqual({ message: "Not until Friday", replyTo: 123, requestId: expect.any(String) });
  expect(sent[0]).toEqual(sent[1]);
  expect(visit.reply(123)).toBe("");
  expect(api.answerManager).not.toHaveBeenCalled();
  expect(api.steerManager).not.toHaveBeenCalled();
});

test("a failed reply directs the owner to its receipt, never a resend button", async () => {
  vi.spyOn(api, "managerQuestion").mockResolvedValue({ id: 234, text: "Should we proceed?", at: 1, dismissed: false,
    response: { id: 71, status: "interrupted" } });
  render(<MemoryRouter initialEntries={["/?reply=234"]}><Routes>
    <Route element={<Outlet context={{ visit: inboxVisit() }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>);
  expect((await screen.findByRole("link", { name: /Check what ran/ })).getAttribute("href")).toBe("/?assignment=71");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(api.assignManager).not.toHaveBeenCalled();
});

test("a proposed outcome opens an editable draft with the named items, never an automatic write", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([{ id: 1, name: "Shop", repoPath: "/shop" }] as Awaited<ReturnType<typeof api.jobs>>);
  vi.spyOn(api, "items").mockResolvedValue([{ id: 7, latestWorkId: 7, state: "approval", runs: [
    { id: 7, jobId: 1, mode: "change", status: "awaiting_approval", payload: JSON.stringify({ title: "Receipts" }) },
  ] }] as Awaited<ReturnType<typeof api.items>>);
  vi.spyOn(api, "factory").mockResolvedValue({ plans: [], evidence: [], truncated: false });
  vi.spyOn(api, "outcomes").mockResolvedValue([]);
  const create = vi.spyOn(api, "createOutcome");
  const proposal = "Track delivery.\n\n```pi-jobs-outcome\n" + JSON.stringify({
    goal: "Restore email receipts", success: "One receipt per order", itemIds: [7],
  }) + "\n```";
  render(<ManagerPage />);
  await act(async () => frame({ messages: [
    { id: 1, role: "user", at: 10, text: proposal }, { id: 2, role: "review", at: 11, text: proposal },
    { id: 3, role: "assistant", at: 12, text: proposal },
  ] }));
  fireEvent.click(screen.getByRole("link", { name: "Review outcome" }));
  expect(await screen.findByDisplayValue("Restore email receipts")).toBeTruthy();
  expect(screen.getByDisplayValue("One receipt per order")).toBeTruthy();
  expect(screen.getByRole("checkbox", { name: /Receipts/, checked: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(create).not.toHaveBeenCalled();
  expect(api.tellManager).not.toHaveBeenCalled();
});

test("opening the page costs no turn; the owner can enable reviews, type or use a starter", async () => {
  const { unmount } = render(<ManagerPage />);
  await act(async () => frame());
  expect(api.tellManager).not.toHaveBeenCalled();
  expect(api.changeManager).not.toHaveBeenCalled();
  const reviews = screen.getByRole("button", { name: "Check-ins: On demand" });
  expect(reviews.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: "Start check-ins" })).toBeNull();
  fireEvent.click(reviews);
  expect(reviews.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText(/check in even when the app is closed/i)).toBeTruthy();
  expect(screen.getByText("Every 5 minutes")).toBeTruthy();
  expect(screen.getByText("On key changes or hourly")).toBeTruthy();
  expect(screen.getByText(/Reviews use model tokens/).textContent).toContain("24 calls on a quiet day");
  expect(api.changeManager).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByText("Start check-ins")));
  expect(api.changeManager).toHaveBeenCalledWith({ heartbeat: true });
  await act(async () => frame({ heartbeat: true, lastCheck: Date.now() + 5000, lastReview: Date.now() + 5000 }));
  expect(screen.getByRole("button", { name: "Check-ins: Automatic" })).toBe(reviews);
  await act(async () => fireEvent.click(screen.getByRole("checkbox", { name: /Start work and recover failures/ })));
  expect(api.changeManager).toHaveBeenCalledWith({ autonomous: true });
  await act(async () => frame({ heartbeat: true, autonomous: true, fixReleaseJobs: ["Gallery"], lastCheck: Date.now(), lastReview: Date.now() }));
  expect(screen.getByText(/UI fixes can deploy to your local servers for Gallery/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Check-ins: Autonomous" })).toBe(reviews);
  expect(screen.getAllByText("just now", { selector: "time" })).toHaveLength(2);
  await act(async () => fireEvent.click(screen.getByText("Pause check-ins")));
  expect(api.changeManager).toHaveBeenCalledWith({ heartbeat: false });
  await act(async () => frame());
  fireEvent.keyDown(document, { key: "Escape" });
  expect(document.activeElement).toBe(reviews);
  expect(reviews.getAttribute("aria-expanded")).toBe("false");
  await act(async () => fireEvent.click(screen.getByText("Find related failures")));
  expect(api.tellManager).toHaveBeenCalledWith("Find related failures", undefined);
  unmount();
  expect(signal.aborted).toBe(true);
});

test("agent follow-up is per sender and a read receipt isn't a reply", async () => {
  render(<ManagerPage />);
  const contact = { key: "sam", name: "Sam", enabled: true, pending: 1, read: 0, answered: false };
  const show = (patch = {}) => act(async () => frame({ heartbeat: true, autonomous: true, followUp: [{ ...contact, ...patch }] }));
  await show();
  fireEvent.click(screen.getByRole("button", { name: "Check-ins: Autonomous" }));
  expect(screen.getByText("Sent, awaiting reply")).toBeTruthy();
  await show({ read: 1 });
  expect(screen.getByText("Read, awaiting reply")).toBeTruthy();
  await show({ pending: 0, answered: true });
  expect(screen.getByText("Reply received")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole("checkbox", { name: /Sam/ })));
  expect(api.changeManager).toHaveBeenCalledWith({ followUp: { key: "sam", enabled: false } });
});

test("a background review leaves chat and the starter questions available", async () => {
  render(<ManagerPage />);
  await act(async () => frame());
  const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: "Keep this draft" } });
  await act(async () => frame({ heartbeat: true, live: { ...live, review: true } }));
  expect(screen.getByRole("button", { name: "Check-ins: In progress" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "What needs my attention?" })));
  expect(api.tellManager).toHaveBeenCalledWith("What needs my attention?", undefined);
  expect(editor.value).toBe("Keep this draft");
});

test("failed heartbeat changes stay on demand, can be retried, and do not block the draft", async () => {
  vi.mocked(api.changeManager).mockRejectedValueOnce(new Error("Could not update reviews"));
  render(<ManagerPage />);
  await act(async () => frame());
  const reviews = screen.getByRole("button", { name: "Check-ins: On demand" });
  fireEvent.click(reviews);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start check-ins" })));
  expect(screen.getByRole("alert").textContent).toBe("Could not update reviews");
  expect(screen.getByRole("button", { name: "Check-ins: On demand" })).toBe(reviews);
  const editor = screen.getByRole("textbox");
  fireEvent.pointerDown(editor);
  expect(reviews.getAttribute("aria-expanded")).toBe("false");
  fireEvent.change(editor, { target: { value: "Continue" } });
  fireEvent.click(reviews);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start check-ins" })));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.changeManager).toHaveBeenCalledTimes(2);
  fireEvent.focus(editor);
  expect(reviews.getAttribute("aria-expanded")).toBe("false");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
  expect(api.tellManager).toHaveBeenCalledWith("Continue", undefined);
});

const first: ManagerAssignment = { id: 1, title: "Check delivery", createdAt: 1, updatedAt: 1, status: "waiting",
  live: { ...live, question: { id: "q", method: "confirm", title: "Publish now?", message: "Changes production." } } };
const second: ManagerAssignment = { ...first, id: 2, title: "Choose a job",
  live: { ...live, id: "turn2", question: { id: "q", method: "select", title: "Which job?", options: ["Reports"], allowCustom: true } } };

test("parallel questions with matching IDs keep independent answers, errors and a separate Main Chat composer", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ name: "Main Chat", assignments: [first, second] }));
  const main = screen.getByLabelText("Message Main Chat") as HTMLTextAreaElement;
  const custom = screen.getByLabelText("Answer: Which job?") as HTMLTextAreaElement;
  fireEvent.change(main, { target: { value: "Yes" } });
  fireEvent.change(custom, { target: { value: "Mobile" } });
  vi.mocked(api.answerManager).mockRejectedValueOnce(new Error("Already answered"));
  await act(async () => fireEvent.keyDown(custom, { key: "Enter" }));
  expect(api.answerManager).toHaveBeenCalledWith("turn2", "q", { value: "Mobile" });
  expect(within(screen.getByRole("region", { name: second.title })).getByRole("alert").textContent).toContain("Already answered");
  expect(custom.value).toBe("Mobile");
  expect(main.value).toBe("Yes");
  let finish!: () => void;
  vi.mocked(api.answerManager).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "Decline" }));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "q", { confirmed: false });
  expect((screen.getByText("Decline") as HTMLButtonElement).disabled).toBe(true);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
  expect(api.assignManager).toHaveBeenCalledWith({ message: "Yes", requestId: expect.any(String) });
  expect(api.answerManager).toHaveBeenCalledTimes(2);
  expect(api.tellManager).not.toHaveBeenCalled();
  expect(api.steerManager).not.toHaveBeenCalled();
  expect(main.value).toBe("");
  expect(custom.value).toBe("Mobile");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Dismiss" })));
  expect(api.answerManager).toHaveBeenLastCalledWith("turn2", "q", { cancelled: true });
  await act(async () => finish());
  await act(async () => frame({ name: "Main Chat", assignments: [first, { ...second, live: { ...second.live!, id: "replacement" } }] }));
  expect((screen.getByLabelText("Answer: Which job?") as HTMLTextAreaElement).value).toBe("");
  await act(async () => fireEvent.click(screen.getByText("Reports")));
  expect(api.answerManager).toHaveBeenLastCalledWith("replacement", "q", { value: "Reports" });
});

test("send while working never steers, retries a failed submission with its original request ID and stops only the selected turn", async () => {
  render(<ManagerPage />);
  const assignments: ManagerAssignment[] = [{ ...first, status: "running", live: { ...live, activity: "Wait for jobs" } }, second];
  await act(async () => frame({ name: "Main Chat", assignments }));
  const main = screen.getByLabelText("Message Main Chat") as HTMLTextAreaElement;
  fireEvent.change(main, { target: { value: "  Check invoices  " } });
  vi.mocked(api.assignManager).mockRejectedValueOnce(new Error("Lost connection"));
  await act(async () => fireEvent.keyDown(main, { key: "Enter" }));
  expect(screen.getByRole("alert").textContent).toContain("Lost connection");
  expect(main.value).toBe("  Check invoices  ");
  expect(screen.queryByText("Steer")).toBeNull();
  const request = vi.mocked(api.assignManager).mock.calls[0][0];
  expect(request).toEqual({ message: "Check invoices", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  await act(async () => fireEvent.click(screen.getByText("Send")));
  expect(api.assignManager).toHaveBeenLastCalledWith(request);
  expect(main.value).toBe("");
  fireEvent.change(main, { target: { value: "Check invoices" } });
  await act(async () => fireEvent.click(screen.getByText("Send")));
  expect(vi.mocked(api.assignManager).mock.calls[2][0].requestId).not.toBe(request.requestId);
  expect(api.steerManager).not.toHaveBeenCalled();
  expect(api.stopManager).not.toHaveBeenCalled();
  const work = within(screen.getByRole("region", { name: first.title }));
  expect(work.getByText("Wait for jobs")).toBeTruthy();
  await act(async () => fireEvent.click(work.getByText("Stop")));
  expect(api.stopManager).toHaveBeenCalledWith("turn1");
  expect(api.answerManager).not.toHaveBeenCalled();
});

test("jump to interleaved replies and explicitly follow up without touching another assignment or the main draft", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ name: "Main Chat", assignments: [{ ...first, status: "completed", live: undefined }, second], messages: [
    { id: 1, at: 1, assignmentId: first.id, role: "user", text: first.title },
    { id: 2, at: 2, assignmentId: second.id, role: "user", text: second.title },
    { id: 3, at: 3, assignmentId: first.id, role: "assistant", text: "Delivered" },
  ] }));
  const main = screen.getByLabelText("Message Main Chat") as HTMLTextAreaElement;
  fireEvent.change(main, { target: { value: "New request" } });
  fireEvent.click(screen.getByRole("button", { name: /Assignments.*1 active/ }));
  fireEvent.click(screen.getByRole("link", { name: /Check delivery/ }));
  const thread = screen.getByRole("region", { name: first.title });
  expect(document.activeElement).toBe(thread);
  expect(within(thread).getByText("Delivered")).toBeTruthy();
  expect(within(thread).queryByText(second.title)).toBeNull();
  expect(screen.getAllByText(first.title)).toHaveLength(1);
  fireEvent.click(within(thread).getByText("Follow up"));
  fireEvent.change(screen.getByLabelText(`Follow up on ${first.title}`), { target: { value: "Check again" } });
  await act(async () => fireEvent.click(screen.getByText("Send follow-up")));
  expect(api.assignManager).toHaveBeenCalledWith({ message: "Check again", requestId: expect.any(String), followUpOf: first.id });
  expect(api.answerManager).not.toHaveBeenCalled();
  expect(main.value).toBe("New request");
});

test("a scoped editor keeps multiline text and uses the current question, without taking focus from the main draft", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ assignments: [] }));
  const main = screen.getByRole("textbox");
  main.focus();
  await act(async () => frame({ assignments: [{ ...first, live: { ...live,
    question: { id: "edit", method: "editor", title: "Edit instructions", prefill: "Start here" } } }] }));
  expect(document.activeElement).toBe(main);
  const box = screen.getByDisplayValue("Start here");
  fireEvent.keyDown(box, { key: "Enter" });
  expect(api.answerManager).not.toHaveBeenCalled();
  fireEvent.change(box, { target: { value: "Start here\nNo release" } });
  await act(async () => fireEvent.click(screen.getByText("Answer")));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "edit", { value: "Start here\nNo release" });
  expect(api.assignManager).not.toHaveBeenCalled();
});

test("a legacy foreground turn can be stopped without hijacking new messages", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ assignments: [], live }));
  const main = screen.getByRole("textbox");
  fireEvent.change(main, { target: { value: "Change scope" } });
  await act(async () => fireEvent.click(screen.getByText("Send")));
  expect(api.steerManager).not.toHaveBeenCalled();
  expect(api.assignManager).toHaveBeenCalledWith(expect.objectContaining({ message: "Change scope" }));
  expect(screen.getByText("Stop")).toBeTruthy();
});

test("Enter steers without stopping, pending messages clear on delivery, and stale drafts survive", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ live }));
  const box = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "Just mobile" } });
  fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
  expect(api.steerManager).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Steer" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
  await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
  expect(api.steerManager).toHaveBeenCalledWith(live.id, "Just mobile", undefined);
  expect(api.tellManager).not.toHaveBeenCalled();
  expect(api.stopManager).not.toHaveBeenCalled();
  expect(box.value).toBe("");
  await act(async () => frame({ live: { ...live, queued: [5] }, messages: [{ role: "user", id: 5, at: 100, text: "Just mobile" }] }));
  expect(screen.getByText("Queued")).toBeTruthy();
  await act(async () => frame({ live }));
  expect(screen.queryByText("Queued")).toBeNull();
  vi.mocked(api.steerManager).mockRejectedValueOnce(new Error("That turn ended."));
  fireEvent.change(box, { target: { value: "One more thing" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Steer" })));
  expect(screen.getByText("That turn ended.")).toBeTruthy();
  expect(box.value).toBe("One more thing");
  await act(async () => frame());
  expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  expect(box.value).toBe("One more thing");
});

test("streamed progress, stable history, stop, and the live Pi confirmation all belong to one turn", async () => {
  render(<ManagerPage />);
  const messages = [{ id: 4, role: "user" as const, text: "Review the release", at: 100 }];
  await act(async () => frame({ messages, live: { ...live, text: "Checking 🛠️ the **release**" } }));
  expect(screen.getByText("release").tagName).toBe("STRONG");
  expect(screen.getByText(/Checking 🛠️/)).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByText("Stop")));
  expect(api.stopManager).toHaveBeenCalledWith("turn1");
  await act(async () => frame({ messages, live: { ...live, question: {
    id: "ok", method: "confirm", title: "Publish this revision?", message: "Changes the production server.",
  } } }));
  expect(screen.getAllByText("Review the release")).toHaveLength(1);
  expect(screen.getByText("Changes the production server.")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByText("Decline")));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "ok", { confirmed: false });
  await act(async () => frame({ messages: [{ id: 5, role: "review", text: "See [run #12](/runs/12)", at: 200 }] }));
  expect(screen.queryByText("Confirm")).toBeNull();
  expect(screen.getByRole("link", { name: "run #12" }).getAttribute("href")).toBe("runs/12");
});

test("the batch card lists seven linked items and consequences, without parsing instructions as markup", async () => {
  render(<ManagerPage />);
  const title = "Start one run for 7 items?";
  const items = Array.from({ length: 7 }, (_, i) => `• Fix ${i + 1} — item #${2 * i + 1}, awaiting approval. [Run #${2 * i + 2}](/runs/${2 * i + 2})`);
  const message = ["Combine the work on a separate branch and run the job’s checks.",
    "If the work succeeds, pi-jobs will push the branch. Release requires a separate decision.", "",
    "Support triage (Garden) (job #4)", ...items, "", "Instructions:", "Use both patches. [Run #88](/runs/88) <b>no release</b>"].join("\n");
  await act(async () => frame({ live: { ...live, question: { id: "seven", method: "confirm", title, message } } }));
  expect(screen.getByText(/Release requires a separate decision/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Job #4" }).getAttribute("href")).toBe("jobs/4");
  expect(screen.getAllByRole("listitem")).toHaveLength(7);
  expect(screen.getByRole("link", { name: "Run #14" }).getAttribute("href")).toBe("runs/14");
  expect(screen.getByText("Fix 1")).toBeTruthy();
  expect(screen.getByText(/<b>no release<\/b>/).closest("details")?.open).toBe(false);
  expect(screen.queryByRole("link", { name: "Run #88", hidden: true })).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Decline" })));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "seven", { confirmed: false });
  await act(async () => frame({ messages: [{ id: 5, role: "decision", text: title + "\n\n" + message, at: 100 }] }));
  expect(screen.queryByRole("button", { name: "Start combined run" })).toBeNull();
  expect(screen.getAllByRole("listitem")).toHaveLength(7);
});

test("long approvals open at the decision, with the run links and full instructions in one question", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ live }));
  const conversation = screen.getByRole("region", { name: "Conversation" });
  Object.defineProperty(conversation, "scrollHeight", { value: 1800 });
  Object.defineProperty(conversation, "clientHeight", { value: 400 });
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(600);
  const instructions = "Test both changes. ".repeat(80) + "No deployment.";
  await act(async () => frame({ live: { ...live, question: {
    id: "batch", method: "confirm", title: "Start one run for 2 items?",
    message: "Downloads [Run #7](/runs/7)\nFormatting [Run #8](/runs/8)\n\nInstructions:\n" + instructions,
  } } }));
  expect(conversation.scrollTop).toBeLessThanOrEqual(600);
  expect(conversation.scrollTop + conversation.clientHeight).toBeGreaterThan(600);
  const decision = screen.getByRole("region", { name: "Start one run for 2 items?" });
  expect(decision.textContent).toContain(instructions);
  expect(screen.getByRole("link", { name: "Run #8" }).getAttribute("href")).toBe("runs/8");
  expect(api.answerManager).not.toHaveBeenCalled();
  const details = screen.getByText("View instructions").closest("details")!;
  expect(details.open).toBe(false);
  fireEvent.click(screen.getByText("View instructions"));
  expect(details.open).toBe(true);
  expect(details.textContent).toContain("No deployment.");
  expect(api.answerManager).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start combined run" })));
  expect(api.answerManager).toHaveBeenCalledTimes(1);
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "batch", { confirmed: true });
});

test("clicking a Pi option or typing a custom answer sends only the response to that dialog", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ live: { ...live, question: { id: "choice", method: "select", title: "Choose a job", options: ["Backend", "Other"] } } }));
  await act(async () => fireEvent.click(screen.getByText("Other")));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "choice", { value: "Other" });
  await act(async () => frame({ live: { ...live, question: { id: "custom", method: "input", title: "Which job?" } } }));
  const box = screen.getByLabelText("Reply to Main Chat");
  fireEvent.change(box, { target: { value: "Only the client" } });
  await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "custom", { value: "Only the client" });
  expect(api.tellManager).not.toHaveBeenCalled();
});

test("a draft survives navigating away and starter questions don't erase it", async () => {
  const first = render(<ManagerPage />);
  await act(async () => frame());
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Investigate the slow run" } });
  await act(async () => fireEvent.click(screen.getByText("Find related failures")));
  first.unmount();
  render(<ManagerPage />);
  await act(async () => frame());
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Investigate the slow run");
});

test("typed confirmations only answer the specific pending question for an unqualified yes or no", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ live: { ...live, question: { id: "decision", method: "confirm", title: "Run this check?" } } }));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "Yes, but only on staging" } });
  expect(screen.getByText("Send instead")).toBeTruthy();
  fireEvent.change(input, { target: { value: "Proceed." } });
  await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "decision", { confirmed: true });
  expect(api.tellManager).not.toHaveBeenCalled();
});

test("a changed instruction never approves a question, never overwrites the draft, and remains editable if rejected", async () => {
  render(<ManagerPage />);
  await act(async () => frame());
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Save this" } });
  await act(async () => frame({ live: { ...live, question: { id: "confirm", method: "confirm", title: "Proceed?" } } }));
  const input = screen.getByRole("textbox") as HTMLTextAreaElement;
  expect(input.value).toBe("");
  fireEvent.change(input, { target: { value: "Show the diff instead" } });
  vi.mocked(api.tellManager).mockRejectedValueOnce(new Error("Already answered"));
  fireEvent.click(screen.getByText("Send instead"));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Already answered"));
  expect(input.value).toBe("Show the diff instead");
  expect(api.tellManager).toHaveBeenCalledWith(input.value, { turn: "turn1", id: "confirm" });
  expect(api.answerManager).not.toHaveBeenCalled();
  await act(async () => frame());
  expect(input.value).toBe("Save this");
});

test("follow-up and reply cards collapse branch metadata and worker prompts by default", async () => {
  render(<ManagerPage />);
  const title = "Start a follow-up for run #660?";
  const message = [
    "Support triage (Ktima) (job #27)",
    "• Batch #657 · 2 items — item #657, failed. [Run #660](/runs/660)",
    "The working branch stays local. Release requires a separate decision.",
    "Branch: pi-jobs/support-triage-ktima/run-660 at f3f4d327dfc8020b658022a7ece3d737a4a63bc2",
    "Check: failed",
    "",
    "Instructions:",
    "Verification only on the existing combined item.",
  ].join("\n");
  await act(async () => frame({ live: { ...live, question: { id: "followup", method: "confirm", title, message } } }));
  const details = screen.getByText("View instructions").closest("details")!;
  expect(details.open).toBe(false);
  expect(details.textContent).toContain("f3f4d327dfc8020b658022a7ece3d737a4a63bc2");
  expect(details.textContent).toContain("Verification only on the existing combined item.");

  const replyTitle = "Reply to this item?";
  const replyMessage = [
    "Support triage (Myai) (job #6) · item #674 · [Run #674](/runs/674)",
    "Sends this reply to the item’s agent.",
    "",
    "Reply:",
    "Please revise the proposal to search timeouts only.",
  ].join("\n");
  await act(async () => frame({ live: { ...live, question: { id: "reply", method: "confirm", title: replyTitle, message: replyMessage } } }));
  const replyDetails = screen.getByText("View reply").closest("details")!;
  expect(replyDetails.open).toBe(false);
  expect(replyDetails.textContent).toContain("Please revise the proposal to search timeouts only.");
});

test("narrow viewports show a Factory Pulse bar that expands folded per-job failures and unwrapped product names", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  try {
    vi.spyOn(api, "jobs").mockResolvedValue([
      { id: 27, name: "Support triage (Ktima)" },
      { id: 31, name: "Ktima Scout daily performance" },
    ] as Awaited<ReturnType<typeof api.jobs>>);
    vi.spyOn(api, "outcomes").mockResolvedValue([]);
    const rows = [
      { id: 1, state: "running", latestWorkId: 1, runs: [{ id: 1, jobId: 27, mode: "change", status: "running", live: { headline: "Running verification" }, payload: null }] },
      { id: 2, state: "failed", latestWorkId: 2, runs: [{ id: 2, jobId: 31, mode: "command", status: "failed", error: "Timeout", payload: null }] },
      { id: 3, state: "failed", latestWorkId: 3, runs: [{ id: 3, jobId: 31, mode: "command", status: "failed", error: "Timeout", payload: null }] },
    ];
    render(<MemoryRouter><Routes>
      <Route element={<Outlet context={{ data: [], work: { data: rows }, ownerTotal: 2, runningTotal: 1 }} />}><Route path="/" element={<Manager />} /></Route>
    </Routes></MemoryRouter>);
    await act(async () => frame());
    const pulse = screen.getByRole("button", { name: /1 in progress.*2 waiting/ });
    expect(pulse.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(pulse);
    expect(pulse.getAttribute("aria-expanded")).toBe("true");
    const summary = await screen.findByRole("complementary", { name: "Work summary" });
    expect(summary.textContent).toContain("Ktima");
    expect(summary.textContent).not.toContain("Support triage (Ktima)");
    expect(summary.textContent).toContain("2 failures");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("the compact work bar keeps a blocked choice visible without expanding the panel", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  try {
    const decisions = [{ messageId: 33, title: "Which invoice layout should we use?", to: "/?reply=33", source: "Main Chat" }];
    render(<MemoryRouter><Routes>
      <Route element={<Outlet context={{ data: [], decisions, ownerTotal: 1, work: { data: [] } }} />}><Route path="/" element={<Manager />} /></Route>
    </Routes></MemoryRouter>);
    await act(async () => frame());
    expect(screen.getByRole("link", { name: decisions[0].title }).getAttribute("href")).toBe("/?reply=33");
    expect(screen.queryByRole("complementary")).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});

test("ManagerHeader exposes the full-auto Inbox-zero & verified release toggle under autonomous mode", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ heartbeat: true, autonomous: true }));
  const trigger = screen.getByRole("button", { name: "Check-ins: Autonomous" });
  fireEvent.click(trigger);
  const toggle = screen.getByRole("checkbox", { name: /Triage Inbox to zero and auto-release/ });
  expect((toggle as HTMLInputElement).checked).toBe(false);
  await act(async () => fireEvent.click(toggle));
  expect(api.changeManager).toHaveBeenCalledWith({ fullAuto: true });
  await act(async () => frame({ heartbeat: true, autonomous: true, fullAuto: true }));
  expect(screen.getByRole("button", { name: "Check-ins: Full auto" })).toBe(trigger);
  expect(screen.getByText(/Verified changes release automatically/)).toBeTruthy();
});

test("Main Chat renders assignment threads and automated check-ins as an unboxed stream", async () => {
  render(<ManagerPage />);
  await act(async () => frame({
    name: "Main Chat",
    assignments: [{ id: 1, title: "yes lets proceed", createdAt: 1, updatedAt: 2, status: "completed", runs: [{ id: 681, itemId: 674, status: "succeeded" }] }],
    messages: [
      { id: 1, at: 1, role: "review", text: "Started the Ktima search fix." },
      { id: 2, at: 2, assignmentId: 1, role: "user", text: "yes lets proceed" },
      { id: 3, at: 3, assignmentId: 1, role: "assistant", text: "Shipping the verified release now." },
    ],
  }));
  const checkInArticle = screen.getByText("Started the Ktima search fix.").closest("article")!;
  const assignmentSection = screen.getByRole("region", { name: "yes lets proceed" });
  expect(checkInArticle.className).not.toContain("border");
  expect(assignmentSection.className).not.toContain("border");
  expect(screen.getByText("Update")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Run #681 · succeeded" })).toBeTruthy();
});
