import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { api, type ChatWithTurns, type Job } from "@/lib/api";
import { DockContext } from "@/lib/dock";
import { JobOverview } from "./JobPage";
import { JobsPage } from "./JobsPage";

const makeJob = (overrides: Partial<Job>): Job => ({
  id: 1,
  name: "DB backup",
  folder: null,
  kind: "command",
  repoPath: "/Users/me/local_code/app",
  baseRef: "",
  prompt: "",
  command: "scripts/backup.sh",
  agent: null,
  schedule: "0 3 * * *",
  webhookToken: null,
  timeoutMinutes: 30,
  checkCommand: null,
  pushBranch: false,
  catchUp: true,
  retries: 2,
  watchCommand: null,
  approveRuns: false,
  proposeBeforeApproval: false,
  releaseInstructions: null,
  verifyCommand: null,
  autoRelease: false,
  enabled: true,
  lastFiredAt: null,
  watchCheckedAt: null,
  watchError: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  effectiveAgent: "command",
  nextRunAt: null,
  lastRun: null,
  webhookPath: "/api/hooks/1",
  ...overrides,
});

test("saved job behavior is readable without editing or exposing a webhook token", () => {
  const job = makeJob({
    kind: "agent", description: "Find duplicates.", prompt: "Inspect reports", effectiveAgent: "pi",
    watchCommand: "check-feed", webhookToken: "not-for-display", approveRuns: true, proposeBeforeApproval: true,
    checkCommand: "npm test", releaseInstructions: "Ship it", autoRelease: false,
  });
  const { container, rerender } = render(<JobOverview job={job} />);
  expect(screen.getByText("Find duplicates.")).toBeTruthy();
  expect(screen.getByText(/checks for new items.*webhook/i)).toBeTruthy();
  expect(screen.getByText(/prepares a proposal/)).toBeTruthy();
  expect(screen.getByText(/Requires your approval to release/)).toBeTruthy();
  expect(container.textContent).not.toContain("not-for-display");
  fireEvent.click(screen.getByText("View instructions and configuration"));
  expect(screen.getByText("Inspect reports")).toBeTruthy();
  rerender(<JobOverview job={makeJob({ schedule: null })} />);
  expect(screen.getByText("Runs only when started manually.")).toBeTruthy();
  rerender(<JobOverview job={makeJob({ feedback: true, schedule: null })} />);
  expect(screen.getByText("Receives reports from the Feedback button.")).toBeTruthy();
  expect(screen.getByText("Runs a shell command in app.")).toBeTruthy();
  expect(screen.queryByText("Results")).toBeNull();
});

function renderJobs(initialEntry = "/jobs") {
  const dockNode = document.createElement("div");
  document.body.appendChild(dockNode);
  const router = createMemoryRouter(
    [
      { path: "/jobs", element: <JobsPage /> },
      { path: "/jobs/new", element: <div>New job view</div> },
      { path: "/jobs/:id", element: <div>Job detail view</div> },
      { path: "/chats", element: <div>Chats view</div> },
      { path: "/chats/:id", element: <div>Chat detail view</div> },
    ],
    { initialEntries: [initialEntry] },
  );
  const rendered = render(
    <DockContext value={{ node: dockNode, occupy: () => () => {} }}>
      <RouterProvider router={router} />
    </DockContext>,
  );
  return {
    router,
    dockNode,
    ...rendered,
    unmount: () => {
      rendered.unmount();
      dockNode.remove();
    },
  };
}

beforeEach(() => {
  if (typeof localStorage?.clear === "function") localStorage.clear();
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("groups jobs into collapsible folders, filters by folder tab, and moves a single job", async () => {
  const jobs = [
    makeJob({ id: 1, name: "DB backup", folder: "Backups" }),
    makeJob({ id: 2, name: "Support triage", folder: "Support", kind: "agent", baseRef: "main", prompt: "Triage" }),
    makeJob({ id: 3, name: "Daily check", folder: null }),
  ];
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);
  const patchSpy = vi.spyOn(api, "patchJob").mockResolvedValue({ ...jobs[2]!, folder: "Backups" });

  renderJobs();
  await screen.findByText("DB backup");

  // Folder tabs and sections appear.
  expect(screen.getByRole("tab", { name: /Backups/ })).toBeTruthy();
  expect(screen.getByRole("tab", { name: /Support/ })).toBeTruthy();
  expect(screen.getByRole("tab", { name: /Unfiled/ })).toBeTruthy();

  // Filter to Backups tab.
  fireEvent.click(screen.getByRole("tab", { name: /Backups/ }));
  expect(screen.getByText("DB backup")).toBeTruthy();
  expect(screen.queryByText("Support triage")).toBeNull();
  expect(screen.queryByText("Daily check")).toBeNull();

  // Back to All and move "Daily check" into Backups via its inline move drawer.
  fireEvent.click(screen.getByRole("tab", { name: /^All/ }));
  fireEvent.click(screen.getByRole("button", { name: "Move Daily check to folder" }));
  const movePanel = screen.getByLabelText("New folder for Daily check").closest("div")!;
  fireEvent.click(movePanel.querySelector("button")!); // First folder pill: "Backups"

  await waitFor(() => expect(patchSpy).toHaveBeenCalledWith(3, { folder: "Backups" }));
});

test("supports bulk organizing multiple jobs and renaming a folder", async () => {
  const jobs = [
    makeJob({ id: 1, name: "DB backup", folder: "Ops" }),
    makeJob({ id: 2, name: "R2 backup", folder: null }),
  ];
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);
  const organizeSpy = vi.spyOn(api, "organizeJobs").mockResolvedValue({ changed: 2, jobs: jobs.map((j) => ({ ...j, folder: "Backups" })) });
  const renameSpy = vi.spyOn(api, "renameFolder").mockResolvedValue({ changed: 1, jobs: [{ ...jobs[0]!, folder: "Storage" }] });

  renderJobs();
  await screen.findByText("DB backup");

  // Enter Organize mode, select all, and move to Backups.
  fireEvent.click(screen.getByRole("button", { name: "Organize" }));
  fireEvent.click(screen.getByRole("button", { name: "Select all" }));
  fireEvent.change(screen.getByLabelText("Destination folder"), { target: { value: "Backups" } });
  fireEvent.click(screen.getByRole("button", { name: "Move to folder" }));

  await waitFor(() =>
    expect(organizeSpy).toHaveBeenCalledWith([
      { jobId: 1, folder: "Backups" },
      { jobId: 2, folder: "Backups" },
    ]),
  );

  // Rename folder Ops -> Storage.
  fireEvent.click(screen.getByRole("button", { name: "Rename folder Ops" }));
  fireEvent.change(screen.getByLabelText("Rename folder Ops"), { target: { value: "Storage" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  await waitFor(() => expect(renameSpy).toHaveBeenCalledWith("Ops", "Storage"));
});

test("filters jobs by search, status, and kind, and orders jobs and folders", async () => {
  const jobs = [
    makeJob({
      id: 1,
      name: "Alpha backup",
      folder: "Backups",
      kind: "command",
      enabled: true,
      nextRunAt: "2026-12-11T16:00:00.000Z",
    }),
    makeJob({
      id: 2,
      name: "Zulu triage",
      description: "Finds duplicate reports.",
      folder: "Support",
      kind: "agent",
      baseRef: "main",
      prompt: "Triage",
      watchError: "watch failed",
      nextRunAt: "2026-12-11T13:00:00.000Z",
    }),
    makeJob({
      id: 3,
      name: "Mac release",
      folder: "Releases",
      kind: "command",
      enabled: false,
    }),
  ];
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);

  renderJobs();
  await screen.findByText("Alpha backup");

  expect(screen.getByText("Finds duplicate reports.")).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter jobs" }), { target: { value: "duplicate" } });
  expect(screen.queryByText("Alpha backup")).toBeNull();
  expect(screen.getByText("Zulu triage")).toBeTruthy();
  // Search filter
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter jobs" }), { target: { value: "triage" } });
  expect(screen.getByText("Zulu triage")).toBeTruthy();
  expect(screen.queryByText("Alpha backup")).toBeNull();
  expect(screen.getByText("Showing 1 of 3 jobs")).toBeTruthy();

  // Clear filters restores everything
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByText("Alpha backup")).toBeTruthy();
  expect(screen.getByText("Mac release")).toBeTruthy();

  // Status filter: Paused
  fireEvent.change(screen.getByRole("combobox", { name: "Filter by status" }), { target: { value: "paused" } });
  expect(screen.getByText("Mac release")).toBeTruthy();
  expect(screen.queryByText("Alpha backup")).toBeNull();

  // Status + Kind combination yielding empty match state
  fireEvent.change(screen.getByRole("combobox", { name: "Filter by kind" }), { target: { value: "agent" } });
  expect(screen.getByText("No jobs match your filters")).toBeTruthy();
  fireEvent.click(screen.getAllByRole("button", { name: "Clear filters" })[0]!);

  // Ordering: Attention first floats Support (failing watch) ahead of Backups
  fireEvent.change(screen.getByRole("combobox", { name: "Order jobs" }), { target: { value: "attention" } });
  const sections = screen.getAllByRole("region");
  expect(sections.map((el) => el.getAttribute("aria-label"))).toEqual(["Support", "Backups", "Releases"]);
});

test("AI organize launches a read-only chat from Organize mode, adapts to selection, and refreshes on Apply", async () => {
  const jobs = [
    makeJob({ id: 1, name: "DB backup", folder: "Backups" }),
    makeJob({ id: 2, name: "Weekly report", folder: null }),
    makeJob({ id: 3, name: "Legacy deploy", folder: null, enabled: false }),
  ];
  const organizedJobs = [
    jobs[0]!,
    { ...jobs[1]!, folder: "Reports" },
    { ...jobs[2]!, folder: "Archive" },
  ];
  let currentJobs = jobs;
  const jobsSpy = vi.spyOn(api, "jobs").mockImplementation(async () => currentJobs);
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi",
    maxConcurrent: 2,
    notifyCommand: null,
    desktopNotifyCommand: "",
    publicUrl: null,
    chatScratchDir: "/tmp/chats",
    agents: { pi: { command: "pi -p {prompt}" }, claude: { command: "claude -p {prompt}" } },
    agentInfo: [],
  });
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });

  const proposedChat: ChatWithTurns = {
    id: 42,
    title: "Organize my jobs",
    jobId: null,
    runId: null,
    runIds: [],
    inbox: false,
    mode: "manage",
    cwd: null,
    allowedDirs: [],
    agent: "claude",
    scratchDir: "/tmp/chats/chat-42",
    sessionId: null,
    createdAt: "2026-12-15T12:00:00.000Z",
    updatedAt: "2026-12-15T12:00:00.000Z",
    busy: false,
    turns: [
      {
        id: 101,
        chatId: 42,
        message: "Organize only these 1 selected job",
        reply: "Moved Weekly report into Reports.",
        actions: [
          {
            type: "organize_jobs",
            title: 'Move 1 job to folder "Reports"',
            summary: "File Weekly report under Reports.",
            changes: [{ field: "moves", before: null, after: "#2 Weekly report: (unfiled) → Reports" }],
            risky: false,
            args: { moves: [{ jobId: 2, folder: "Reports" }] },
            basis: "abc",
            status: "proposed",
            result: null,
            error: null,
          },
        ],
        status: "succeeded",
        error: null,
        exitCode: 0,
        createdAt: "2026-12-15T12:00:00.000Z",
        startedAt: "2026-12-15T12:00:00.000Z",
        finishedAt: "2026-12-15T12:00:02.000Z",
      },
    ],
  };

  const createChatSpy = vi.spyOn(api, "createChat").mockResolvedValue(proposedChat);
  vi.spyOn(api, "chat").mockResolvedValue(proposedChat);
  const decideSpy = vi.spyOn(api, "decideAction").mockImplementation(async () => {
    currentJobs = organizedJobs;
    return { action: { ...proposedChat.turns[0]!.actions[0]!, status: "applied", result: "Organized 1 job" } };
  });

  const { unmount } = renderJobs();
  try {
    await screen.findByText("DB backup");

    // Enter Organize mode: AI organize controls appear alongside bulk move.
    fireEvent.click(screen.getByRole("button", { name: "Organize" }));
    expect(screen.getByRole("button", { name: "All (3)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unfiled (2)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Archive paused" })).toBeTruthy();

    // Selecting a job switches AI scope to Selected (1).
    fireEvent.click(screen.getByLabelText("Select Weekly report"));
    const selectedScope = screen.getByRole("button", { name: "Selected (1)" });
    expect(selectedScope.getAttribute("aria-pressed")).toBe("true");

    // Pick a preset, choose agent override, and submit Suggest folders.
    fireEvent.click(screen.getByRole("button", { name: "By repo" }));
    await waitFor(() => expect(screen.getByRole("option", { name: "Claude Code" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("AI organize agent"), { target: { value: "claude" } });
    fireEvent.click(screen.getByRole("button", { name: "Suggest folders" }));

    await waitFor(() =>
      expect(createChatSpy).toHaveBeenCalledWith(
        expect.stringContaining("#2 Weekly report"),
        expect.objectContaining({ intent: "triage", agent: "claude" }),
      ),
    );
    expect(createChatSpy.mock.calls[0]![0]).toContain("Group jobs by repository or project.");

    // Docked AI organize side panel opens with the proposed organize_jobs card.
    await screen.findByText("AI organize · Chat #42");
    expect(screen.getByText('Move 1 job to folder "Reports"')).toBeTruthy();

    // Applying the card refreshes the Jobs list right beside the panel.
    const callsBeforeApply = jobsSpy.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(decideSpy).toHaveBeenCalledWith(42, 101, 0, "apply"));
    await waitFor(() => expect(jobsSpy.mock.calls.length).toBeGreaterThan(callsBeforeApply));
    await screen.findByRole("tab", { name: /Reports/ });
  } finally {
    unmount();
  }
});

test("header AI organize button opens the docked panel with starter suggestions", async () => {
  const jobs = [
    makeJob({ id: 1, name: "DB backup", folder: "Backups" }),
    makeJob({ id: 2, name: "Daily sync", folder: null }),
  ];
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi",
    maxConcurrent: 2,
    notifyCommand: null,
    desktopNotifyCommand: "",
    publicUrl: null,
    chatScratchDir: "/tmp/chats",
    agents: { pi: { command: "pi -p {prompt}" } },
    agentInfo: [],
  });
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });

  const { unmount } = renderJobs();
  try {
    await screen.findByText("DB backup");
    fireEvent.click(screen.getByRole("button", { name: "AI organize" }));
    await screen.findByText("Organize jobs with AI");
    expect(screen.getByText(/Organize my unfiled jobs into folders/)).toBeTruthy();
  } finally {
    unmount();
  }
});
