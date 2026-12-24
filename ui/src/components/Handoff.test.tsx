import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { api, type HandoffPromptPreview, type HandoffRecord } from "@/lib/api";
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
  vi.spyOn(api, "runHandoffPrompt").mockResolvedValue(samplePreview);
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
  expect(screen.getByText(/Copying the prompt alone does not reserve work/)).toBeTruthy();
  fireEvent.change(textarea, { target: { value: "Edited handoff prompt" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue in Pi" }));

  await waitFor(() => expect(handoffSpy).toHaveBeenCalledWith(51, { prompt: "Edited handoff prompt" }));
  expect(onHandedOff).toHaveBeenCalledWith(sampleHandoff);
  expect(await screen.findByText(/Opened tmux window/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open Pi session" })).toBeTruthy();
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
  vi.spyOn(api, "triageHandoffPrompt").mockResolvedValue({ ...samplePreview, kind: "triage" });
  render(
    <MemoryRouter>
      <HandoffDialog target={{ kind: "triage", runIds: [51, 53], note: "", agent: null, title: "2 selected" }}
        onClose={() => {}} onHandedOff={() => {}} />
    </MemoryRouter>,
  );
  const notice = await screen.findByText(/You decide which items to approve/);
  expect(notice.textContent).toContain("not a sandbox");
  expect(notice.textContent).toContain("close each fixed item with a note");
  expect(notice.textContent).toContain("“Proceed” to implement and test");
  expect(notice.textContent).toContain("“Proceed and release”");
  expect(notice.textContent).toContain("without approving each commit");
  expect(screen.getByRole("button", { name: "Open one Pi session" })).toBeTruthy();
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
