import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { api, type Job, type Run } from "@/lib/api";
import { Approval } from "./Approval";
import { ItemPage } from "./ItemPage";
import { Composer } from "./Composer";
import { DockContext } from "@/lib/dock";
import { toItem } from "@/lib/items";

const baseRun = (overrides: Partial<Run> = {}): Run => ({
  id: 51,
  jobId: 6,
  trigger: "watch",
  status: "awaiting_approval",
  agent: "pi:claude",
  payload: JSON.stringify({ reference: "MY-7F3E455F", description: "Should be able to see attachments" }),
  attempt: 1,
  retryOf: null,
  notBefore: null,
  followUpOf: null,
  instructions: null,
  mode: "change",
  itemId: 51,
  sessionId: null,
  repliedAt: null,
  closedAt: null,
  branch: null,
  worktree: null,
  baseCommit: null,
  headCommit: null,
  commits: null,
  exitCode: null,
  checkStatus: null,
  pushedTo: null,
  stillToShip: null,
  scheduledFor: null,
  caughtUp: false,
  delayedReason: null,
  awakeMs: null,
  autoReleaseNote: null,
  error: null,
  createdAt: "2026-12-04T20:02:23.000Z",
  startedAt: null,
  finishedAt: null,
  ...overrides,
});

const baseJob: Job = {
  id: 6,
  name: "Support triage (Myai)",
  folder: null,
  kind: "agent",
  repoPath: "/Users/me/local_code/my-ai",
  baseRef: "main",
  prompt: "Handle feedback",
  command: null,
  agent: "pi:claude",
  schedule: "*/15 * * * *",
  webhookToken: null,
  timeoutMinutes: 60,
  checkCommand: "scripts/check-changes.sh",
  pushBranch: false,
  catchUp: true,
  retries: 2,
  watchCommand: "node watch.mjs",
  approveRuns: true,
  proposeBeforeApproval: true,
  releaseInstructions: "Release it",
  verifyCommand: "curl health",
  autoRelease: true,
  enabled: true,
  lastFiredAt: null,
  watchCheckedAt: null,
  watchError: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  effectiveAgent: "pi:claude",
  nextRunAt: null,
  lastRun: null,
  webhookPath: "/api/hooks/6",
};

const root = baseRun();
const item = toItem({ id: 51, jobId: 6, state: "approval", verdict: "unknown", latestWorkId: 51, withChangesId: null,
  runs: [root, baseRun({ id: 52, mode: "propose", status: "succeeded" })], replied: false, canRelease: false });
const thread = { revision: "snapshot", action: "proceed" as const, choices: [] as string[], autoRelease: true, command: null };

test("the original report, Pi handback, decision and next attempt remain together", async () => {
  const description = "Opening paragraph.\n\n" + "A".repeat(3500) + " Final constraint.";
  const proposal = baseRun({ id: 52, mode: "propose", followUpOf: root.id, status: "succeeded", summary: "Keep photos local." });
  const before = { id: 51, jobId: 6, state: "approval" as const, verdict: "unknown" as const, latestWorkId: 51,
    runs: [{ ...root, payload: JSON.stringify({ description }) }, proposal], withChangesId: null, replied: false, canRelease: false,
    reports: [{ id: 1, handoffId: 2, message: "Offline test still needed.", createdAt: root.createdAt }], thread };
  const fetchItem = vi.spyOn(api, "item").mockResolvedValue(before);
  vi.spyOn(api, "job").mockResolvedValue(baseJob);
  vi.spyOn(api, "settings").mockRejectedValue(new Error("no settings"));
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });
  vi.spyOn(api, "log").mockRejectedValue(new Error("no log"));
  const message = vi.spyOn(api, "message").mockResolvedValue(root);
  render(<MemoryRouter initialEntries={["/runs/51"]}><Routes><Route path="/runs/:id" element={<ItemPage />} /></Routes></MemoryRouter>);
  expect(await screen.findByText(/Final constraint/)).toBeTruthy();
  expect(screen.getByText("Keep photos local.")).toBeTruthy();
  expect(screen.getByText("Offline test still needed.")).toBeTruthy();
  expect(screen.queryByText("Chat about it")).toBeNull();
  fetchItem.mockResolvedValue({ ...before, state: "closed", runs: [
    { ...before.runs[0], status: "succeeded", instructions: "Proceed", summary: "Passed offline." }, proposal,
  ], thread: { ...thread, action: null } });
  fireEvent.click(screen.getByRole("button", { name: "Proceed" }));
  expect(await screen.findByText("Passed offline.")).toBeTruthy();
  expect(screen.getByText(/Final constraint/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Proceed" })).toBeNull();
  expect(message).toHaveBeenCalledWith(51, "snapshot", "Proceed", "proceed", undefined);
  vi.restoreAllMocks();
});

test("run history opens a child chat and its parent in place, and new chats use the selected run", async () => {
  const node = document.createElement("aside");
  document.body.appendChild(node);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
  const proposal = baseRun({ id: 52, followUpOf: 51, status: "succeeded", mode: "propose", summary: "Reset stale state." });
  vi.spyOn(api, "item").mockResolvedValue({
    id: 51, jobId: 6, state: "approval", verdict: "unknown", latestWorkId: 51, withChangesId: null,
    runs: [root, proposal], replied: false, canRelease: false, chats: [
      { id: 31, viaChatId: 30, title: "Fix dialog", updatedAt: root.createdAt, actions: [] },
      { id: 30, linkedRunIds: [51], title: "Diagnose failure", updatedAt: root.createdAt, actions: [] },
    ],
  });
  vi.spyOn(api, "job").mockResolvedValue(baseJob);
  vi.spyOn(api, "settings").mockRejectedValue(new Error("no settings"));
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });
  vi.spyOn(api, "log").mockRejectedValue(new Error("no log"));
  const chat = { id: 31, origin: { chatId: 30, runId: 51, jobId: null }, jobId: null, runId: null, title: "Fix dialog",
    agent: "pi" as const, inbox: false, sessionId: null, createdAt: root.createdAt, updatedAt: root.createdAt,
    busy: false, scratchDir: "/scratch", cwd: null, turns: [] };
  vi.spyOn(api, "chat").mockImplementation(async (id) =>
    id === 31 ? chat : { ...chat, id, title: "Diagnose failure", origin: undefined, runId: 51 });
  const create = vi.spyOn(api, "createChat").mockResolvedValue({ ...chat, id: 32, origin: undefined, runId: 52 });
  try {
    render(<DockContext value={{ node, occupy: () => () => {} }}>
      <MemoryRouter initialEntries={["/runs/52"]}><Routes><Route path="/runs/:id" element={<ItemPage />} /></Routes></MemoryRouter>
    </DockContext>);
    expect(await screen.findByRole("heading", { name: /Run #52/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Run #52\s*Proposal for #51/ }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: /Chat #31\s*Fix dialog/ }));
    fireEvent.click(await screen.findByRole("button", { name: "← Chat #30" }));
    expect(await screen.findByRole("heading", { name: "Chat #30" })).toBeTruthy();
    expect(screen.getByText("Reset stale state.")).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "New chat about run #52" }));
    fireEvent.change(screen.getByPlaceholderText("Ask about run #52…"), { target: { value: "Why?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByRole("heading", { name: "Chat #32" })).toBeTruthy();
    expect(create).toHaveBeenCalledWith("Why?", { runId: 52 });
  } finally {
    cleanup();
    node.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

test("a proposed solution shows its release policy and offers the decisions inline", () => {
  const send = vi.fn();
  render(<Approval item={item} thread={{ ...thread, choices: ["Keep it", "Discard it"] }} job={baseJob} disabled={false} send={send} />);
  expect(screen.getByText(/can release automatically/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Proceed" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Keep it · Proceed" }));
  expect(send).toHaveBeenCalledWith("Keep it. Proceed.", "proceed");
});

test("command repairs keep approval separate from replay", () => {
  const send = vi.fn();
  render(<Approval item={{ ...item, latestWork: baseRun({ mode: "command", status: "failed" }) }}
    thread={{ ...thread, command: "publish", autoRelease: false }} job={baseJob} disabled={false} send={send} />);
  expect(screen.getByText(/separate branch/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Proceed" }));
  fireEvent.click(screen.getByRole("button", { name: "Run again" }));
  expect(send.mock.calls).toEqual([["Proceed", "proceed"], ["Run again", "retry"]]);
});

test("Fix job previews the schedule and applies only the reviewed revision, not Run again", async () => {
  vi.spyOn(api, "settings").mockRejectedValue(new Error("no settings"));
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });
  const apply = vi.spyOn(api, "fixJob").mockResolvedValue(baseJob);
  const message = vi.spyOn(api, "message").mockResolvedValue(root);
  const failed = baseRun({ mode: "command", status: "failed" });
  const answer = baseRun({ id: 52, mode: "ask", status: "succeeded" });
  const diagnosis = { ...item, runs: [failed, answer], latestWork: failed, latest: answer, state: "failed" as const };
  const plan = { ...thread, action: "retry" as const, command: "sync", jobFix: {
    before: { schedule: "30 6 * * *", timeoutMinutes: 45, retries: 1 }, changes: { schedule: "30 7 * * *" },
  } };
  const refresh = vi.fn().mockResolvedValue(null);
  render(<MemoryRouter><Composer item={diagnosis} job={baseJob} busy={null} stale={false} thread={plan} onStarted={refresh} /></MemoryRouter>);
  expect(screen.getByText(/Daily 6:30/)).toBeTruthy();
  expect(screen.getByText("Daily 7:30")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Run again" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Fix job" }));
  expect(await screen.findByText(/updated for future runs/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Fix job" })).toBeNull();
  expect(apply).toHaveBeenCalledWith(51, "snapshot");
  expect(message).not.toHaveBeenCalled();
  expect(refresh).toHaveBeenCalled();
  vi.restoreAllMocks();
});

test("a successful retry can still request prevention advice for an earlier failure", () => {
  const send = vi.fn();
  const failed = baseRun({ mode: "command", status: "failed" });
  const retry = baseRun({ id: 53, mode: "command", status: "succeeded" });
  render(<Approval item={{ ...item, state: "closed", latest: retry, latestWork: retry, runs: [failed, retry] }}
    thread={{ ...thread, action: "retry", command: "sync" }} job={baseJob} disabled={false} send={send} />);
  fireEvent.click(screen.getByRole("button", { name: "Suggest job fix" }));
  expect(send).toHaveBeenCalledWith(expect.stringContaining("propose a specific job fix"));
});

test("before a proposal the owner can investigate without approving", () => {
  const send = vi.fn();
  render(<Approval item={item} thread={{ ...thread, action: "start" }} job={baseJob} disabled={false} send={send} />);
  fireEvent.click(screen.getByRole("button", { name: "Propose a solution" }));
  expect(send).toHaveBeenCalledWith("Investigate the submission and recommend a solution.");
});

test("one composer preserves a draft across polling and sends the reviewed revision with a model override", async () => {
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi:claude",
    agents: { pi: { command: "pi -p {prompt}" }, claude: { command: "claude -p {prompt}" } },
    maxConcurrent: 2,
    notifyCommand: null,
    desktopNotifyCommand: null,
    chatScratchDir: "~/.local/state/pi-jobs/chats",
    publicUrl: null,
    agentInfo: [],
  });
  vi.spyOn(api, "piModels").mockResolvedValue({
    models: [
      { alias: "claude", aliases: [], name: "Claude Code bridge", group: "direct", default: false },
      { alias: "agy", aliases: [], name: "gemini-4-neon · Google Antigravity (agy)", group: "direct", default: false },
      { alias: "agy neon", aliases: [], name: "Gemini 4 Neon · Google Antigravity (agy)", group: "direct", default: false },
    ],
    error: null,
  });

  const message = vi.spyOn(api, "message").mockResolvedValue(root);
  const refresh = vi.fn().mockResolvedValue(null);
  const view = (revision: string) => (
    <MemoryRouter>
      <Composer item={item} job={baseJob} busy={null} stale={false} thread={{ ...thread, revision }} onStarted={refresh} />
    </MemoryRouter>
  );
  const { rerender } = render(view("first"));
  const select = await screen.findByRole("combobox", { name: "Model for next message" });
  await screen.findByRole("option", { name: /Pi · agy neon/ });
  fireEvent.change(select, { target: { value: "pi:agy neon" } });
  const box = screen.getByRole("textbox");
  fireEvent.change(box, { target: { value: "Proceed" } });
  rerender(view("changed"));
  expect(screen.getByDisplayValue("Proceed")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(message).not.toHaveBeenCalled();
  fireEvent.change(box, { target: { value: "Proceed." } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(message).toHaveBeenCalledWith(51, "changed", "Proceed.", undefined, "pi:agy neon");
  await screen.findByDisplayValue("");
  expect(refresh).toHaveBeenCalled();
  vi.restoreAllMocks();
});