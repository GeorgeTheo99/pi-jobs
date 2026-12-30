import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { api, ApiError, type ChatWithTurns, type Job, type Run } from "@/lib/api";
import type { TeamView } from "../../../shared/team";
import { DockContext } from "@/lib/dock";
import { toItem } from "@/lib/items";
import { JobOverview, JobPage, JobTaskHistory } from "./JobPage";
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

test("job summaries explain who can approve work and when an agent approval cannot release", () => {
  const profile = { profile: "ellis", profileName: "Ellis", product: null, productName: null, launcher: "pi", scope: "demo", version: 2,
    permissions: { messages: "none" as const, approve: true, release: false } };
  const job = makeJob({ kind: "agent", profile, approveRuns: true, checkCommand: "npm test",
    autoRelease: true, verifyCommand: "check", releaseInstructions: "Publish" });
  const { rerender } = render(<JobOverview job={job} />);
  expect(screen.getByText(/approval from you or Ellis/)).toBeTruthy();
  expect(screen.getByText(/Work approved by Ellis waits for your release decision/)).toBeTruthy();
  rerender(<JobOverview job={{ ...job, autoRelease: false, profile: { ...profile,
    permissions: { ...profile.permissions, approve: false, release: true } } }} />);
  expect(screen.getByText(/New items wait for your approval/)).toBeTruthy();
  expect(screen.getByText(/You or Ellis can release checked changes/)).toBeTruthy();
});

function renderJobs(initialEntry = "/jobs") {
  const dockNode = document.createElement("div");
  document.body.appendChild(dockNode);
  const router = createMemoryRouter(
    [
      { path: "/jobs", element: <JobsPage /> },
      { path: "/jobs/new", element: <div>New job view</div> },
      { path: "/jobs/:id", element: <div>Job detail view</div> },
      { path: "/runs/:id", element: <div>Run detail view</div> },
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
  fireEvent.click(screen.getByRole("button", { name: "Actions for Daily check" }));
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
  const rows = jobs.map((job, index) => ({ index, id: job.id, name: job.name, status: "update" as const,
    changes: { folder: { before: job.folder, after: "Backups" } } }));
  const organizeSpy = vi.spyOn(api, "bulkJobs").mockResolvedValueOnce({ rows, revision: "move-v1" })
    .mockResolvedValueOnce({ rows, revision: "move-v1", applied: true });
  const renameSpy = vi.spyOn(api, "renameFolder").mockResolvedValue({ changed: 1, jobs: [{ ...jobs[0]!, folder: "Storage" }] });

  renderJobs();
  await screen.findByText("DB backup");

  // Selection and Move work without entering Organize.
  fireEvent.click(screen.getByRole("button", { name: "Select all" }));
  fireEvent.click(screen.getByRole("button", { name: "Move" }));
  fireEvent.change(screen.getByLabelText("Destination folder"), { target: { value: "Backups" } });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const request = { action: "edit", jobIds: [1, 2], changes: { folder: "Backups" } };
  fireEvent.click(await screen.findByRole("button", { name: "Move 2 jobs" }));
  expect(organizeSpy.mock.calls).toEqual([[request, undefined], [request, "move-v1"]]);
  await screen.findByText("Moved 2 jobs.");

  // Rename folder Ops -> Storage.
  fireEvent.click(screen.getByRole("button", { name: "Rename folder Ops" }));
  fireEvent.change(screen.getByLabelText("Rename folder Ops"), { target: { value: "Storage" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  await waitFor(() => expect(renameSpy).toHaveBeenCalledWith("Ops", "Storage", [1]));
});

test("selection survives a filter without hiding the scope, and opens only the chosen jobs in Pi", async () => {
  const jobs = [
    makeJob({ id: 1, name: "Backup", folder: "Work" }),
    makeJob({ id: 2, name: "Cleanup", folder: "Work", command: "scripts/cleanup.sh" }),
    makeJob({ id: 3, name: "Archived", folder: "Work", archived: true, enabled: false }),
  ];
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);
  const preview = vi.spyOn(api, "managePrompt").mockRejectedValue(new Error("Preview unavailable"));
  const open = vi.spyOn(api, "manageHandoff");
  renderJobs();
  fireEvent.click(await screen.findByLabelText("Select Work folder"));
  expect(screen.getByText("2 selected")).toBeTruthy();
  expect(screen.queryByLabelText("Select Archived")).toBeNull();
  const input = screen.getByRole("searchbox");
  fireEvent.change(input, { target: { value: "Backup" } });
  fireEvent.click(screen.getByRole("button", { name: "Exclude 1 hidden" }));
  fireEvent.click(screen.getByRole("button", { name: "Open in Pi" }));
  expect(await screen.findByText("Preview unavailable")).toBeTruthy();
  expect(preview).toHaveBeenCalledWith({ scope: "jobs", jobIds: [1] });
  expect(open).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: "Escape" });
  expect((screen.getByLabelText("Select Backup") as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
  fireEvent.change(input, { target: { value: "Nothing" } });
  expect(screen.queryByRole("button", { name: "Open in Pi" })).toBeNull();
});

test("import previews a pasted YAML list, refuses stale apply, and retains the source", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  const rows = [{ name: "Alpha", id: null, index: 0, status: "create" as const,
    changes: { enabled: { before: null, after: false } }, warning: "New jobs start paused." }];
  const bulk = vi.spyOn(api, "bulkJobs").mockResolvedValueOnce({ revision: "initial", rows })
    .mockRejectedValueOnce(new Error("Preview again.")).mockResolvedValueOnce({ revision: "replacement", rows })
    .mockResolvedValueOnce({ revision: "replacement", rows, applied: true });
  renderJobs();
  await screen.findByText("No jobs yet");
  fireEvent.click(screen.getByRole("button", { name: "Import" }));
  const yaml = "jobs:\n  - name: Alpha";
  fireEvent.change(screen.getByLabelText("Job definitions"), { target: { value: yaml } });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  fireEvent.click(await screen.findByRole("button", { name: "Import 1 job" }));
  expect(await screen.findByText("Preview again.")).toBeTruthy();
  expect((screen.getByLabelText("Job definitions") as HTMLTextAreaElement).value).toBe(yaml);
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  fireEvent.click(await screen.findByRole("button", { name: "Import 1 job" }));
  expect(await screen.findByText("Imported 1 job.")).toBeTruthy();
  expect(bulk.mock.calls.map(([, revision]) => revision)).toEqual([undefined, "initial", undefined, "replacement"]);
  expect(bulk.mock.calls[3]?.[0]).toEqual({ action: "import", jobs: [{ name: "Alpha" }], updateExisting: false });
});

test("delete requires a review, acknowledgment and a separate confirmation", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([makeJob({ id: 9 })]);
  const rows = [{ name: "DB backup", id: 9, index: 0, status: "delete" as const, changes: {} }];
  const bulk = vi.spyOn(api, "bulkJobs").mockResolvedValueOnce({ revision: "delete-preview", rows })
    .mockResolvedValueOnce({ revision: "delete-preview", rows, applied: true });
  renderJobs();
  fireEvent.click(await screen.findByLabelText("Select DB backup"));
  fireEvent.change(screen.getByLabelText("More selected job actions"), { target: { value: "delete" } });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const button = await screen.findByRole("button", { name: "Delete 1 job" });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  fireEvent.submit(button.closest("form")!);
  expect(bulk.mock.calls).toHaveLength(1);
  fireEvent.click(screen.getByLabelText(/Permanently delete these jobs/));
  fireEvent.click(button);
  await screen.findByText("Deleted 1 job.");
  expect(bulk).toHaveBeenLastCalledWith({ action: "delete", jobIds: [9] }, "delete-preview");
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
    await screen.findByText("Folder chat #42");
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
    fireEvent.click(screen.getByRole("button", { name: "Folder chat" }));
    await screen.findByText("Organize jobs with AI");
    expect(screen.getByText(/Organize my unfiled jobs into folders/)).toBeTruthy();
  } finally {
    unmount();
  }
});

test("P0: fast typing, paste, caret preservation, reload, back/forward, and clear work reliably in Jobs search", async () => {
  const jobs = [
    makeJob({ id: 1, name: "Postgres backup", folder: "Backups" }),
    makeJob({ id: 2, name: "R2 backup", folder: "Backups" }),
    makeJob({ id: 3, name: "Notes backup", folder: "Backups" }),
    makeJob({ id: 4, name: "Photos backup", folder: "Backups" }),
    makeJob({ id: 5, name: "Support triage", folder: "Support", kind: "agent", command: null, prompt: "Triage" }),
  ];
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);

  const { router, unmount } = renderJobs("/jobs");
  try {
    await screen.findByText("Postgres backup");
    const input = screen.getByRole("searchbox", { name: "Filter jobs" }) as HTMLInputElement;
    input.focus();

    // Rapid key-by-key typing ("b", "ba", "bac", "back", "backu", "backup") without waiting for router transitions.
    let typed = "";
    for (const ch of "backup") {
      typed += ch;
      fireEvent.change(input, { target: { value: typed } });
    }
    expect(input.value).toBe("backup");
    expect(screen.getByText("Showing 4 of 5 jobs")).toBeTruthy();

    // Wait for debounced URL sync, then verify mid-string caret editing is preserved.
    await waitFor(() => expect(router.state.location.search).toBe("?q=backup"));
    expect(input.value).toBe("backup");
    input.setSelectionRange(1, 1);
    fireEvent.change(input, { target: { value: "bXackup", selectionStart: 2, selectionEnd: 2 } });
    expect(input.value).toBe("bXackup");
    await waitFor(() => expect(router.state.location.search).toBe("?q=bXackup"));

    // Paste replacement ("backup").
    fireEvent.change(input, { target: { value: "backup" } });
    expect(input.value).toBe("backup");
    expect(screen.getByText("Showing 4 of 5 jobs")).toBeTruthy();

    // Clear button clears immediately and keeps focus on the search input.
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(screen.getByText("Support triage")).toBeTruthy();
    await waitFor(() => expect(router.state.location.search).toBe(""));

    // External navigation (simulating browser Back/Forward to a filtered URL) syncs input.
    await act(async () => {
      await router.navigate("/jobs?q=triage");
    });
    expect(input.value).toBe("triage");
    expect(screen.getByText("Showing 1 of 5 jobs")).toBeTruthy();

    // Escape clears search.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    await waitFor(() => expect(router.state.location.search).toBe(""));
  } finally {
    unmount();
  }

  // Reloading directly at /jobs?q=backup initializes the search box and filters immediately.
  const reloaded = renderJobs("/jobs?q=backup");
  try {
    await screen.findByText("Postgres backup");
    expect((screen.getByRole("searchbox", { name: "Filter jobs" }) as HTMLInputElement).value).toBe("backup");
    expect(screen.getByText("Showing 4 of 5 jobs")).toBeTruthy();
  } finally {
    reloaded.unmount();
  }
});

test("P1: Jobs rows show Enabled/Paused text, label controls, separate payload navigation, and explain impact before running or pausing", async () => {
  const jobs = [
    makeJob({ id: 1, name: "DB backup", folder: "Ops", enabled: true }),
    makeJob({ id: 2, name: "Webhook triage", folder: "Ops", kind: "agent", baseRef: "main", prompt: "Fix {{payload}}", enabled: false }),
  ];
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);
  const runSpy = vi.spyOn(api, "runJob").mockResolvedValue({ id: 99 } as Run);
  const patchSpy = vi.spyOn(api, "patchJob").mockResolvedValue({ ...jobs[0]!, enabled: false });

  const { unmount } = renderJobs();
  try {
    await screen.findByText("DB backup");

    // Visible text labels for state and row/group controls.
    expect(screen.getByText("Enabled", { selector: "span" })).toBeTruthy();
    expect(screen.getAllByText("Paused").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("link", { name: "New job in Ops" }).textContent).toContain("New job");
    expect(screen.getByRole("button", { name: "Rename folder Ops" }).textContent).toContain("Rename");
    expect(screen.getByRole("button", { name: "Remove folder Ops" }).textContent).toContain("Remove");
    fireEvent.click(screen.getByRole("button", { name: "Actions for DB backup" }));
    expect(screen.getByRole("button", { name: "Move DB backup to folder" }).textContent).toContain("Folder");

    // Payload jobs expose a navigation link rather than an immediate state-changing Run button.
    fireEvent.click(screen.getByRole("button", { name: "Actions for Webhook triage" }));
    const openToRun = screen.getByRole("link", { name: /Open to run/ });
    expect(openToRun.getAttribute("href")).toBe("/jobs/2");

    // Run now shows impact confirmation first; Cancel does not trigger API.
    fireEvent.click(screen.getByRole("button", { name: "Actions for DB backup" }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    expect(screen.getByText(/Executes its shell command directly/)).toBeTruthy();
    expect(runSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/Executes its shell command directly/)).toBeNull();

    // Pause switch explains impact before pausing.
    fireEvent.click(screen.getByRole("switch", { name: "Pause DB backup" }));
    expect(screen.getByText(/Future schedules, webhooks, and watch checks will be ignored/)).toBeTruthy();
    expect(patchSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Pause job" }));
    await waitFor(() => expect(patchSpy).toHaveBeenCalledWith(1, { enabled: false }));
  } finally {
    unmount();
  }
});

test("safe isolated worktree agent jobs run in one click without a second confirmation shift", async () => {
  const safeAgent = makeJob({
    id: 5,
    name: "Daily review",
    kind: "agent",
    baseRef: "main",
    prompt: "Check recent commits",
    autoRelease: false,
    approveRuns: false,
    enabled: true,
  });
  vi.spyOn(api, "jobs").mockResolvedValue([safeAgent]);
  const runSpy = vi.spyOn(api, "runJob").mockResolvedValue({ id: 105 } as Run);
  const { unmount } = renderJobs();
  try {
    await screen.findByText("Daily review");
    fireEvent.click(screen.getByRole("button", { name: "Actions for Daily review" }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(runSpy).toHaveBeenCalledWith(5));
    await screen.findByText("Run detail view");
  } finally {
    unmount();
  }
});

const repoAgent = { key: "studio", name: "Studio", repoPath: "/repos/studio", launcher: "pi:atlas", products: [], remit: "Build" };
const team: TeamView = {
  revision: "r1",
  config: { schemaVersion: 1, products: [], jobs: [], profiles: [repoAgent,
    { key: "editor", name: "Editor", launcher: "pi", products: [], remit: "Edit across repositories" },
    { ...repoAgent, key: "lead", name: "Lead", repoPath: "/repos/lead", permissions: { messages: "owner", approve: true, release: false } },
  ] },
};

function mockEditor() {
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi",
    maxConcurrent: 2,
    notifyCommand: null,
    desktopNotifyCommand: null,
    publicUrl: null,
    chatScratchDir: "/tmp/chats",
    agents: { pi: { command: "pi -p {prompt}" } },
    agentInfo: [],
  });
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [{ alias: "other", name: "Other", aliases: [], group: "local", default: false }], error: null });
  return vi.spyOn(api, "team").mockResolvedValue(team);
}

function newJob(search = "") {
  const create = vi.spyOn(api, "createJob").mockResolvedValue(makeJob({ kind: "agent" }));
  const router = createMemoryRouter([
    { path: "/jobs/new", element: <JobPage /> }, { path: "/jobs/:id", element: <p>Created</p> },
  ], { initialEntries: [`/jobs/new${search}`] });
  render(<RouterProvider router={router} />);
  return create;
}

const changeOwner = (value: string) => fireEvent.change(screen.getByLabelText("Responsible agent"), { target: { value } });
const changeRepo = (value: string) => fireEvent.change(screen.getByLabelText("Repository"), { target: { value } });
const createButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Create job" });

test("Add responsibility locks the repository and uses the profile launcher unless overridden", async () => {
  mockEditor();
  const preflight = vi.spyOn(api, "preflightDraft").mockResolvedValue({ ok: true, warnings: [], steps: [] });
  const create = newJob("?profile=studio&folder=Build");
  expect((await screen.findByDisplayValue<HTMLTextAreaElement>(repoAgent.repoPath)).readOnly).toBe(true);
  expect(document.activeElement).toBe(screen.getByLabelText("Name"));
  expect(screen.getByRole("link", { name: /Studio/ }).getAttribute("href")).toBe("/team#agent-studio");
  expect(screen.queryByRole("link", { name: /Jobs/ })).toBeNull();
  const select = screen.getByLabelText<HTMLSelectElement>("Responsible agent");
  expect(select.value).toBe("studio");
  expect(select.selectedOptions[0].textContent).toBe("Studio");
  expect(select.textContent).not.toContain("/repos/");
  fireEvent.click(screen.getByText("Preflight"));
  await screen.findByText(/Preflight passed/);
  expect(preflight.mock.calls[0][0]).toMatchObject({ agent: "pi:atlas", repoPath: repoAgent.repoPath });
  expect(preflight.mock.calls[0][0]).not.toHaveProperty("responsibility");
  fireEvent.click(screen.getByText("Advanced"));
  fireEvent.change(screen.getByLabelText("Pi model"), { target: { value: "other" } });
  expect(screen.queryByText(/Preflight passed/)).toBeNull();
  fireEvent.click(createButton());
  await screen.findByText("Created");
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ folder: "Build", agent: "pi:other", repoPath: repoAgent.repoPath,
    responsibility: { profile: "studio", revision: "r1" } }));
});

test("late preflight results and errors cannot replace checks for a different agent, repository or launcher", async () => {
  mockEditor();
  const passed = { ok: true, warnings: [], steps: [] };
  let finish!: (value: typeof passed) => void;
  let fail!: (error: ApiError) => void;
  const check = vi.spyOn(api, "preflightDraft")
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue({ ...passed, ok: false });
  newJob("?profile=studio");
  await screen.findByDisplayValue(repoAgent.repoPath);
  fireEvent.click(screen.getByText("Preflight"));
  changeOwner("editor");
  expect(screen.getByRole("link", { name: /Studio/ }).getAttribute("href")).toBe("/team#agent-studio");
  await act(async () => finish(passed));
  expect(screen.queryByText(/Preflight passed/)).toBeNull();

  fireEvent.click(screen.getByText("Preflight"));
  changeRepo("/repos/other");
  await act(async () => fail(new ApiError(400, "Stale error", { repoPath: "Stale path" })));
  expect(screen.queryByText(/Stale/)).toBeNull();

  fireEvent.click(screen.getByText("Preflight"));
  fireEvent.click(screen.getByText("Advanced"));
  fireEvent.change(screen.getByLabelText("Pi model"), { target: { value: "other" } });
  fireEvent.click(screen.getByText("Preflight"));
  await screen.findByText(/Preflight found issues/);
  expect(check.mock.lastCall?.[0]).toMatchObject({ agent: "pi:other", repoPath: "/repos/other" });
  await act(async () => finish(passed));
  expect(screen.queryByText(/Preflight passed/)).toBeNull();
  expect(screen.getByText(/Preflight found issues/)).toBeTruthy();
});

test("only exact repository matches default to an agent, and explicit opt-out survives path changes", async () => {
  mockEditor();
  const create = newJob();
  await screen.findByRole("option", { name: /Studio/ });
  const select = screen.getByLabelText<HTMLSelectElement>("Responsible agent");
  expect(screen.getByRole("link", { name: /Jobs/ }).getAttribute("href")).toBe("/jobs");
  expect(select.selectedOptions[0].textContent).toBe("Match by repository");
  changeRepo("/another/studio");
  expect(screen.getByText(/No match.*unassigned/)).toBeTruthy();
  changeRepo(repoAgent.repoPath);
  expect(select.selectedOptions[0].textContent).toBe("Match by repository");
  expect(screen.getByRole("combobox", { name: "Responsible agent", description: "Matched Studio." })).toBe(select);
  changeRepo("/repos/studio-copy");
  expect(screen.getByText(/No match.*unassigned/)).toBeTruthy();
  changeRepo(repoAgent.repoPath);
  changeOwner("");
  changeRepo("/repos/lead");
  expect(select.value).toBe("");
  fireEvent.click(createButton());
  await screen.findByText("Created");
  expect(create.mock.calls[0][0]).not.toHaveProperty("responsibility");
});

test.each(["", "?profile=studio"])("a stale assignment preserves the original checkout and requires a new choice (%s)", async search => {
  const load = mockEditor();
  const create = newJob(search);
  await screen.findByRole("option", { name: "Studio" });
  if (!search) changeRepo(repoAgent.repoPath);
  create.mockRejectedValueOnce(new ApiError(409, "Agents changed"));
  const profiles = team.config.profiles.map(p => p.key === "studio" ? { ...p, repoPath: "/repos/moved" } : p);
  load.mockResolvedValue({ ...team, config: { ...team.config, profiles }, revision: "r2" });
  fireEvent.click(createButton());
  await screen.findByText(/Choose an available agent/);
  expect(createButton().disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Check the responsible agent" }));
  expect(document.activeElement).toBe(screen.getByLabelText("Responsible agent"));
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({ agent: null, responsibility: { profile: "studio", revision: "r1" } });
  changeOwner("editor");
  fireEvent.click(createButton());
  await screen.findByText("Created");
  expect(create.mock.calls[1][0]).toMatchObject({ repoPath: repoAgent.repoPath, responsibility: { profile: "editor", revision: "r2" } });
});

test("an unavailable profile link can return to Agents or explicitly resume repository matching", async () => {
  mockEditor();
  const create = newJob("?profile=removed");
  await screen.findByText(/Choose an available agent/);
  expect(screen.getByRole("link", { name: /Agents/ }).getAttribute("href")).toBe("/team");
  changeRepo(repoAgent.repoPath);
  expect(createButton().disabled).toBe(true);
  const match = screen.getByRole<HTMLOptionElement>("option", { name: "Match by repository" });
  expect(match.disabled).toBe(false);
  changeOwner(match.value);
  expect(screen.getByText(/Matched Studio/)).toBeTruthy();
  fireEvent.click(createButton());
  await screen.findByText("Created");
  expect(create.mock.calls[0][0]).toMatchObject({ repoPath: repoAgent.repoPath, responsibility: { profile: "studio", revision: "r1" } });
});

test("missing and delegated agents require an explicit choice before creating a paused unassigned job", async () => {
  mockEditor();
  const create = newJob("?profile=removed");
  await screen.findByText(/Choose an available agent/);
  changeRepo(repoAgent.repoPath);
  expect(createButton().disabled).toBe(true);
  changeOwner("lead");
  expect(createButton().disabled).toBe(true);
  expect(screen.getByLabelText<HTMLTextAreaElement>("Repository").readOnly).toBe(true);
  fireEvent.click(screen.getByText("Leave unassigned and start paused"));
  expect(screen.getByLabelText<HTMLInputElement>("Start paused").checked).toBe(true);
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(createButton());
  await screen.findByText("Created");
  expect(create.mock.calls[0][0]).toMatchObject({ repoPath: "/repos/lead", enabled: false });
  expect(create.mock.calls[0][0]).not.toHaveProperty("responsibility");
});

test.each([true, false])("command creation ignores the profile and paused setting (team available: %s)", async available => {
  const load = mockEditor();
  if (!available) load.mockRejectedValue(new Error("Offline"));
  const create = newJob("?profile=studio");
  if (available) await screen.findByDisplayValue(repoAgent.repoPath);
  else {
    await screen.findByText(/Couldn’t load agents/);
    expect(createButton().disabled).toBe(true);
  }
  fireEvent.click(screen.getByLabelText("Start paused"));
  fireEvent.click(screen.getByRole("radio", { name: "Command" }));
  expect(screen.queryByLabelText("Responsible agent")).toBeNull();
  fireEvent.click(createButton());
  await screen.findByText("Created");
  expect(create.mock.calls[0][0]).toMatchObject({ agent: null, kind: "command", enabled: true });
  expect(create.mock.calls[0][0]).not.toHaveProperty("responsibility");
});

test("the list and detail link the owner separately from the launcher; editing cannot reassign", async () => {
  const job = makeJob({ kind: "agent", schedule: null, agent: "pi:other", effectiveAgent: "pi:other", repoPath: repoAgent.repoPath,
    profile: { profile: "studio", profileName: "Studio", product: null, productName: null, scope: "demo", version: 1, launcher: repoAgent.launcher, repoPath: repoAgent.repoPath } });
  const load = mockEditor();
  vi.mocked(api.jobs).mockResolvedValue([job]);
  vi.spyOn(api, "job").mockResolvedValue(job);
  vi.spyOn(api, "items").mockResolvedValue([]);
  vi.spyOn(api, "workspace").mockRejectedValue(new Error("Unavailable"));
  const patch = vi.spyOn(api, "patchJob").mockResolvedValue(job);
  const list = renderJobs();
  const owner = await screen.findByRole("link", { name: "Studio" });
  expect(owner.getAttribute("href")).toBe("/team#agent-studio");
  expect(owner.parentElement?.textContent).toContain("Pi · other");
  list.unmount();
  const router = createMemoryRouter([{ path: "/jobs/:id", element: <JobPage /> }], { initialEntries: ["/jobs/1?profile=editor"] });
  render(<RouterProvider router={router} />);
  expect((await screen.findByRole("link", { name: "Studio" })).getAttribute("href")).toBe("/team#agent-studio");
  fireEvent.click(screen.getByText("Edit job"));
  expect(screen.queryByLabelText("Responsible agent")).toBeNull();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Repository").readOnly).toBe(true);
  fireEvent.click(screen.getByText("Save changes"));
  await screen.findByText("Changes saved.");
  expect(load).not.toHaveBeenCalled();
  expect(patch.mock.calls[0][1]).toMatchObject({ expectedUpdatedAt: job.updatedAt, agent: "pi:other" });
  expect(patch.mock.calls[0][1]).not.toHaveProperty("responsibility");
});

test("P1 & P2: New job clarifies trigger gate, timezone, approval modes, Preflight effects, and Task history leads with time/outcome/duration", async () => {
  mockEditor();
  vi.spyOn(api, "schedulePreview").mockResolvedValue({
    valid: true,
    error: null,
    next: ["2026-12-21T11:00:00.000Z", "2026-12-22T11:00:00.000Z"],
    timeZone: "America/New_York",
  });

  const router = createMemoryRouter([{ path: "/jobs/new", element: <JobPage /> }], { initialEntries: ["/jobs/new"] });
  const { unmount } = render(<RouterProvider router={router} />);
  try {
    await screen.findByRole("heading", { name: "New job" });
    // Trigger gate no longer says ambiguous "Run immediately".
    expect(screen.queryByRole("radio", { name: "Run immediately" })).toBeNull();
    expect(screen.getByRole("radio", { name: "Start when triggered" })).toBeTruthy();
    expect(screen.getByText(/Creating or saving this job does not start a run right away/)).toBeTruthy();

    // Switching approval mode explains the mode.
    fireEvent.click(screen.getByRole("radio", { name: "Approve first" }));
    expect(screen.getByText(/Holds each triggered run in the Inbox as Needs approval/)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Propose, then approve" }));
    expect(screen.getByText(/Runs a read-only investigation first/)).toBeTruthy();

    // Schedule presets preserved and preview clarifies server timezone and first-run timing.
    fireEvent.click(screen.getByRole("button", { name: "Daily 6:00" }));
    await screen.findByText(/First run fires/);
    expect(screen.getByText(/Evaluated in server timezone \(America\/New_York\)/)).toBeTruthy();
    expect(screen.getByText(/saving does not run immediately/i)).toBeTruthy();

    // Preflight effects explained clearly.
    expect(screen.getByText(/Preflight checks repo access, base branch, agent binary, and syntax without saving the job or starting a run/)).toBeTruthy();
  } finally {
    unmount();
  }

  // Task history leads with time, outcome, and duration (including slept elapsed) without repeating the job title.
  const job = makeJob({ id: 7, name: "Nightly backup" });
  const run1: Run = {
    id: 50,
    jobId: 7,
    trigger: "schedule",
    status: "succeeded",
    agent: "pi",
    payload: null,
    attempt: 1,
    retryOf: null,
    notBefore: null,
    followUpOf: null,
    instructions: null,
    mode: "command",
    itemId: 50,
    sessionId: null,
    repliedAt: null,
    closedAt: null,
    branch: null,
    worktree: null,
    baseCommit: null,
    headCommit: null,
    commits: 0,
    exitCode: 0,
    checkStatus: null,
    pushedTo: null,
    stillToShip: null,
    error: null,
    summaryHeadline: "Backed up 14 tables",
    createdAt: "2026-12-20T03:00:00.000Z",
    startedAt: "2026-12-20T03:00:00.000Z",
    finishedAt: "2026-12-20T13:02:00.000Z",
    awakeMs: 42_000,
  };
  const taskRouter = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <JobTaskHistory
            job={job}
            items={[
              toItem({
                id: 50,
                jobId: 7,
                state: "closed",
                verdict: "unknown",
                runs: [run1],
                latestWorkId: 50,
                withChangesId: null,
                replied: false,
                canRelease: false,
              }),
            ]}
          />
        ),
      },
    ],
    { initialEntries: ["/"] },
  );
  const history = render(<RouterProvider router={taskRouter} />);
  try {
    expect(screen.getByText("Backed up 14 tables")).toBeTruthy();
    expect(screen.getByText("42s awake (10h 2m elapsed)")).toBeTruthy();
    expect(screen.queryByText("Nightly backup")).toBeNull();
  } finally {
    history.unmount();
  }
});
