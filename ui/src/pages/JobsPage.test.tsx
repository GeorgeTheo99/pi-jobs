import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { api, type Job } from "@/lib/api";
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
  expect(screen.getByText("Runs a shell command in app.")).toBeTruthy();
  expect(screen.queryByText("Results")).toBeNull();
});

function renderJobs(initialEntry = "/jobs") {
  const router = createMemoryRouter(
    [
      { path: "/jobs", element: <JobsPage /> },
      { path: "/jobs/new", element: <div>New job view</div> },
      { path: "/jobs/:id", element: <div>Job detail view</div> },
      { path: "/chats", element: <div>Chats view</div> },
    ],
    { initialEntries: [initialEntry] },
  );
  return { router, ...render(<RouterProvider router={router} />) };
}

beforeEach(() => {
  if (typeof localStorage?.clear === "function") localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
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
