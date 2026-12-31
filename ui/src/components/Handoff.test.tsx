import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { api, ApiError, type HandoffPromptPreview, type HandoffRecord } from "@/lib/api";
import { HandoffBanner, HandoffDialog, JobHandoffs } from "./Handoff";

const samplePreview: HandoffPromptPreview = {
  kind: "item",
  prompt: "# Handoff from pi-jobs: Fix crash\n\nCheck note.txt",
  cwd: "/Users/me/.local/state/pi-jobs/worktrees/job-6/item-51",
  cwdKind: "branch_worktree",
  branch: "pi-jobs/triage/run-51",
  defaultAgent: "pi",
  windowName: "pj-51-triage",
  tmuxSession: "0",
  terminalUrl: "https://host.example/terminal/",
  tmuxAvailable: true,
};

const sampleHandoff: HandoffRecord = {
  id: 7,
  returnedAt: null,
  sessionId: "session-7",
  exitCode: null,
  resumeCommand: "cd /tmp && pi --session session-7",
  jobId: 6,
  itemId: 51,
  runId: 51,
  kind: "item",
  agent: "pi",
  cwd: "/Users/me/.local/state/pi-jobs/worktrees/job-6/item-51",
  branch: "pi-jobs/triage/run-51",
  worktree: "/Users/me/.local/state/pi-jobs/worktrees/job-6/item-51",
  handoffFile: "/Users/me/.pi/handoffs/pi-jobs-item-51-20261211-213000.md",
  tmuxSession: "0",
  tmuxWindowId: "@21",
  tmuxTarget: "0:5",
  currentTarget: "0:5",
  tmuxWindowName: "pj-51-triage",
  note: null,
  requestedBy: "admin",
  createdAt: "2026-12-11T21:30:00.000Z",
  alive: true,
  terminalUrl: "https://host.example/terminal/",
  attachCommand: "tmux select-window -t @21 && tmux attach -t 0",
};

beforeEach(() => {
  vi.restoreAllMocks();
});

function mockAgents() {
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi",
    agents: { pi: { command: "pi -p {prompt}" }, codex: { command: "codex exec {prompt}" } },
    maxConcurrent: 2,
    notifyCommand: null,
    publicUrl: null,
    desktopNotifyCommand: null,
    chatScratchDir: "~/.local/state/pi-jobs/chats",
    agentInfo: [
      { id: "pi", label: "Pi", builtin: true, preset: "pi -p {prompt}", executable: "/opt/homebrew/bin/pi", sessions: true },
      { id: "codex", label: "Codex", builtin: true, preset: "codex exec {prompt}", executable: "/opt/homebrew/bin/codex", sessions: false },
    ],
  });
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });
}

test("HandoffDialog explains approval before launching an editable item handoff", async () => {
  mockAgents();
  vi.spyOn(api, "runHandoffPrompt").mockResolvedValue({
    ...samplePreview, revision: "reviewed-item", items: [{ itemId: 51, title: "Fix crash", reviewReason: null }],
  });
  const handoffSpy = vi.spyOn(api, "handoffRun").mockResolvedValue(sampleHandoff);
  const onHandedOff = vi.fn();

  render(
    <MemoryRouter>
      <HandoffDialog target={{ kind: "item", runId: 51, title: "Fix crash" }} onClose={() => {}} onHandedOff={onHandedOff} />
    </MemoryRouter>,
  );

  const textarea = await screen.findByLabelText("Prompt for agent");
  expect((textarea as HTMLTextAreaElement).value).toContain("Fix crash");
  expect(screen.getByText(/Will attach worktree on item branch/)).toBeTruthy();

  expect(screen.getByRole("dialog", { name: "Continue in Pi" })).toBeTruthy();
  expect(screen.getByText(/recommend a solution and checks/).textContent).toContain("Opening Pi grants no approval");
  expect(screen.getByText(/not a sandbox/)).toBeTruthy();
  expect(screen.getByText(/after verifying an approved release/)).toBeTruthy();
  expect(screen.queryByText(/Return to pi-jobs for final review/)).toBeNull();
  expect(screen.getByText(/Copying the prompt alone does not reserve work/)).toBeTruthy();
  fireEvent.change(textarea, { target: { value: "Edited handoff prompt" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue in Pi" }));

  await waitFor(() => expect(handoffSpy).toHaveBeenCalledWith(51, { prompt: "Edited handoff prompt", agent: samplePreview.defaultAgent, expectedRevision: "reviewed-item" }));
  expect(onHandedOff).toHaveBeenCalledWith(sampleHandoff);
  expect(await screen.findByText(/Opened tmux window/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open Pi session" })).toBeTruthy();
});

test.each(["batch", "release"] as const)("a single %s needs final review even if the briefing is edited", async (reviewReason) => {
  mockAgents();
  vi.spyOn(api, "runHandoffPrompt").mockResolvedValue({
    ...samplePreview, items: [{ itemId: 51, title: "Save fails", reviewReason }],
  });
  const close = vi.fn();
  const launch = vi.spyOn(api, "handoffRun");
  render(<MemoryRouter>
    <HandoffDialog target={{ kind: "item", runId: 72, title: "Item" }} onClose={close} />
  </MemoryRouter>);
  fireEvent.change(await screen.findByLabelText("Prompt for agent"), { target: { value: "Edited briefing" } });
  expect(screen.getByText("Save fails")).toBeTruthy();
  expect(screen.getByText(/Return to pi-jobs for final review/).textContent).toContain(`Pi can’t close this ${reviewReason}`);
  expect(screen.queryByText(/Pi can close/)).toBeNull();
  expect(screen.getByRole("button", { name: "Continue in Pi" })).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  expect(launch).not.toHaveBeenCalled();
});

test("an edited management briefing keeps its original selection across polling and never reserves an item", async () => {
  mockAgents();
  const preview = vi.spyOn(api, "managePrompt").mockResolvedValue({ ...samplePreview, kind: "manage" });
  const start = vi.spyOn(api, "manageHandoff").mockResolvedValue({ ...sampleHandoff, kind: "job", runId: null, itemId: null });
  const renderDialog = (ids: number[]) => <MemoryRouter><HandoffDialog
    target={{ kind: "manage", title: "Jobs", context: { scope: "jobs", jobIds: ids } }} onClose={() => {}} />
  </MemoryRouter>;
  const { rerender } = render(renderDialog([3, 5]));
  fireEvent.change(await screen.findByLabelText("What should Pi look into?"), { target: { value: "Check schedules" } });
  fireEvent.change(screen.getByLabelText("Prompt for agent"), { target: { value: "Only these jobs." } });
  rerender(renderDialog([4]));
  expect(preview).toHaveBeenCalledTimes(1);
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open Pi session" }));
  await waitFor(() => expect(start).toHaveBeenCalledWith({ scope: "jobs", jobIds: [3, 5] },
    { prompt: "Only these jobs.\n\nOwner request:\nCheck schedules" }));
});

test("a selection shares a Pi session but keeps approval and return per item", async () => {
  mockAgents();
  vi.spyOn(api, "triageHandoffPrompt").mockResolvedValue({
    ...samplePreview, kind: "triage", items: [
      { itemId: 51, title: "Missing panel", reviewReason: null },
      { itemId: 52, title: "Sync stalls", reviewReason: "release" },
      { itemId: 54, title: "Duplicate invoice", reviewReason: "batch" },
    ],
  });
  render(
    <MemoryRouter>
      <HandoffDialog target={{ kind: "triage", runIds: [51, 53, 54], note: "", agent: null, title: "3 selected" }}
        onClose={() => {}} onHandedOff={() => {}} />
    </MemoryRouter>,
  );
  const notice = await screen.findByText(/You decide which items to approve/);
  expect(notice.textContent).toContain("not a sandbox");
  expect(screen.getByText(/Return to pi-jobs for final review/)).toBeTruthy();
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
    "#52 Sync stalls · release attempt", "#54 Duplicate invoice · batch", "#51 Missing panel",
  ]);
  expect(screen.getByText(/after verifying an approved release/)).toBeTruthy();
  expect(notice.textContent).toContain("“Proceed” to implement and test");
  expect(notice.textContent).toContain("“Proceed and release”");
  expect(notice.textContent).toContain("without approving each commit");
  expect(screen.getByRole("button", { name: "Open one Pi session" })).toBeTruthy();
});

test("a stale mixed launch keeps edits available to copy and requires a new preview", async () => {
  mockAgents();
  vi.spyOn(api, "triageHandoffPrompt").mockResolvedValue({ ...samplePreview, kind: "triage", revision: "reviewed-set" });
  const launch = vi.spyOn(api, "handoffTriage").mockRejectedValue(new ApiError(409,
    "The work changed since this preview. Close and preview again.", { expectedRevision: "Preview expired" }));
  const close = vi.fn();
  const onHandedOff = vi.fn();
  render(<MemoryRouter>
    <HandoffDialog target={{ kind: "triage", runIds: [51, 53], note: "Compare", agent: null, title: "2 selected" }}
      onClose={close} onHandedOff={onHandedOff} />
  </MemoryRouter>);
  const prompt = await screen.findByLabelText<HTMLTextAreaElement>("Prompt for agent");
  fireEvent.change(prompt, { target: { value: "Edited" } });
  const start = screen.getByRole<HTMLButtonElement>("button", { name: "Open one Pi session" });
  fireEvent.click(start);
  expect((await screen.findByRole("alert")).textContent).toContain("Close and preview again");
  expect(launch).toHaveBeenCalledWith([51, 53], { prompt: "Edited", note: "Compare", agent: "pi", expectedRevision: "reviewed-set" });
  expect(start.disabled).toBe(true);
  expect(prompt.value).toBe("Edited");
  expect(onHandedOff).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});

test("return warns that work must stop first and cancel leaves ownership with Pi", () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const giveBack = vi.spyOn(api, "returnHandoffs");
  render(<HandoffBanner handoffs={[sampleHandoff]} onReturned={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "Return item to Inbox" }));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Save the outcome and stop Pi work"));
  expect(giveBack).not.toHaveBeenCalled();
});

test("HandoffBanner marks an item as handed to Pi session and focuses the tmux window when opened", async () => {
  const focusSpy = vi.spyOn(api, "focusHandoff").mockResolvedValue(sampleHandoff);
  const fakeWindow = { opener: window, location: { href: "" }, close: vi.fn() } as unknown as Window;
  const openSpy = vi.spyOn(window, "open").mockReturnValue(fakeWindow);

  render(
    <MemoryRouter>
      <HandoffBanner handoffs={[sampleHandoff]} />
    </MemoryRouter>,
  );

  expect(screen.getByRole("region", { name: "Held by interactive Pi" })).toBeTruthy();
  expect(screen.getByText(/tmux session 0, window 5/)).toBeTruthy();
  expect(screen.getByText("pj-51-triage")).toBeTruthy();
  expect(screen.getByText("Live")).toBeTruthy();
  fireEvent.click(screen.getByText("Session details"));
  expect(screen.getByText("session-7")).toBeTruthy();
  expect(screen.getByText(/admin · Run #51/)).toBeTruthy();
  expect(screen.queryByText(/pi --session/)).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Open Pi session" }));

  await waitFor(() => expect(focusSpy).toHaveBeenCalledWith(7));
  expect(openSpy).toHaveBeenCalledWith("", "_blank");
  expect(fakeWindow.location.href).toBe("https://host.example/terminal/");
});

test("a shell after Pi exits is not a live session and the conversation can be resumed", () => {
  const exited = { ...sampleHandoff, exitCode: 7 };
  render(<HandoffBanner handoffs={[exited]} />);
  expect(screen.getByText("Pi exited (7)")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Resume in Pi" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open terminal" })).toBeTruthy();
  fireEvent.click(screen.getByText("Session details"));
  expect(screen.getByText(exited.resumeCommand!)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy Pi resume command" })).toBeTruthy();
});

test("job history offers the resume command rather than a stale tmux target", () => {
  render(<JobHandoffs handoffs={[{ ...sampleHandoff, kind: "job", runId: null, itemId: null, alive: false }]} />);
  expect(screen.getByText("Window closed")).toBeTruthy();
  expect(screen.getByText(sampleHandoff.resumeCommand!)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Copy tmux command" })).toBeNull();
});
