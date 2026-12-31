import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { api, CHANGED_EVENT, type ItemData, type Job, type ReleasePreview, type Run, type RunChanges } from "@/lib/api";
import { DockContext } from "@/lib/dock";
import { ItemPage } from "./ItemPage";

const sampleRun: Run = {
  id: 42,
  jobId: 7,
  trigger: "watch",
  status: "succeeded",
  agent: "pi",
  payload: JSON.stringify({ title: "Fix crash on export" }),
  attempt: 1,
  retryOf: null,
  notBefore: null,
  followUpOf: null,
  instructions: null,
  mode: "change",
  itemId: 42,
  sessionId: null,
  repliedAt: null,
  closedAt: null,
  branch: "pi-jobs/triage/run-42",
  worktree: null,
  baseCommit: "1111111111111111111111111111111111111111",
  headCommit: "2222222222222222222222222222222222222222",
  commits: 2,
  exitCode: 0,
  checkStatus: "passed",
  pushedTo: null,
  stillToShip: null,
  error: null,
  summary: [
    "Fixed export crash.",
    "",
    "See [export.ts](file:///Users/me/repo/src/export.ts#L12-L20) and [check.sh](file:///Users/me/repo/scripts/check.sh#L3).",
  ].join("\n"),
  summaryHeadline: "Fixed export crash.",
  verdict: "fixed",
  createdAt: "2026-12-20T10:00:00.000Z",
  startedAt: "2026-12-20T10:00:01.000Z",
  finishedAt: "2026-12-20T10:02:00.000Z",
};

const sampleJob: Job = {
  id: 7,
  name: "Support triage",
  folder: "Support",
  kind: "agent",
  repoPath: "/Users/me/repo",
  baseRef: "main",
  prompt: "Fix {{payload}}",
  command: null,
  agent: null,
  schedule: "*/15 * * * *",
  webhookToken: null,
  timeoutMinutes: 30,
  checkCommand: "npm test",
  pushBranch: false,
  catchUp: true,
  retries: 2,
  watchCommand: null,
  approveRuns: false,
  proposeBeforeApproval: false,
  releaseInstructions: "Merge to main and deploy.",
  verifyCommand: "scripts/verify-release.sh",
  autoRelease: false,
  enabled: true,
  lastFiredAt: null,
  watchCheckedAt: null,
  watchError: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  effectiveAgent: "pi",
  nextRunAt: null,
  lastRun: sampleRun,
  webhookPath: "/api/hooks/7",
};

const sampleItem: ItemData = {
  id: 42,
  jobId: 7,
  state: "review",
  verdict: "fixed",
  runs: [sampleRun],
  latestWorkId: 42,
  withChangesId: 42,
  replied: false,
  canRelease: true,
  thread: { revision: "rev-1", action: null, choices: [], autoRelease: false, command: null },
};

const sampleChanges: RunChanges = {
  from: "1111111111111111111111111111111111111111",
  to: "2222222222222222222222222222222222222222",
  files: [
    { path: "src/export.ts", oldPath: null, status: "M", additions: 14, deletions: 3 },
    { path: "scripts/check.sh", oldPath: null, status: "M", additions: 2, deletions: 0 },
  ],
  patch: [
    "diff --git a/src/export.ts b/src/export.ts",
    "@@ -10,3 +10,5 @@",
    "-throw new Error('boom');",
    "+return safeExport();",
    "diff --git a/scripts/check.sh b/scripts/check.sh",
    "@@ -1,2 +1,4 @@",
    "+echo checking",
  ].join("\n"),
  truncated: false,
};

const samplePreview: ReleasePreview = {
  head: "2222222222222222222222222222222222222222",
  headLabel: "run #42",
  base: "origin/main",
  ahead: 2,
  behind: 0,
  conflicts: false,
  files: 2,
  additions: 16,
  deletions: 3,
  checkCommand: "npm test",
  checkStatus: "passed",
  touchedHooks: ["scripts/check.sh"],
  agent: "pi",
  instructions: "Merge to main and deploy.",
  verifyCommand: "scripts/verify-release.sh",
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("#release waits for the job, then scrolls and focuses once even across refreshes", async () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  let finishJob!: (job: Job) => void;
  vi.spyOn(api, "job").mockReturnValue(new Promise<Job>(resolve => { finishJob = resolve; }));
  const fetchItem = vi.spyOn(api, "item").mockImplementation(async () => ({ ...sampleItem, thread: undefined }));
  vi.spyOn(api, "outcomes").mockResolvedValue([]);
  vi.spyOn(api, "changes").mockResolvedValue(sampleChanges);
  vi.spyOn(api, "releasePreview").mockResolvedValue(samplePreview);

  const router = createMemoryRouter([{ path: "/runs/:id", element: <ItemPage /> }], { initialEntries: ["/runs/42#release"] });
  render(<RouterProvider router={router} />, { reactStrictMode: true });
  const report = await screen.findByRole("tab", { name: /Report & Thread/, selected: true });
  vi.advanceTimersToNextFrame();
  expect(document.getElementById("release")).toBeNull();

  await act(async () => finishJob(sampleJob));
  const release = screen.getByRole("region", { name: "Release" });
  release.scrollIntoView = vi.fn();
  vi.advanceTimersToNextFrame();
  expect(document.activeElement).toBe(release);
  expect(release.scrollIntoView).toHaveBeenCalledWith({ block: "start" });

  report.focus();
  fetchItem.mockClear();
  await act(async () => { window.dispatchEvent(new Event(CHANGED_EVENT)); });
  expect(fetchItem).toHaveBeenCalledWith(42);
  vi.advanceTimersToNextFrame();
  expect(document.activeElement).toBe(report);
  expect(release.scrollIntoView).toHaveBeenCalledTimes(1);
});

test("places changed files before Approve & release, provides summary jumps, distinguishes checks, and jumps from file:// links", async () => {
  vi.spyOn(api, "item").mockResolvedValue(sampleItem);
  vi.spyOn(api, "outcomes").mockResolvedValue([{
    id: 7, goal: "Preserve exports", success: "Every export opens.", itemIds: [42], revision: "one", status: "open",
    items: [{ itemId: 42, jobId: 1, jobName: null, headline: null, runId: 42, batchId: null, status: "succeeded" }], history: [],
  }]);
  vi.spyOn(api, "job").mockResolvedValue(sampleJob);
  vi.spyOn(api, "changes").mockResolvedValue(sampleChanges);
  vi.spyOn(api, "releasePreview").mockResolvedValue(samplePreview);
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
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });

  const dockNode = document.createElement("div");
  document.body.appendChild(dockNode);
  const router = createMemoryRouter([{ path: "/runs/:id", element: <ItemPage /> }], { initialEntries: ["/runs/42"] });
  const { container, unmount } = render(
    <DockContext value={{ node: dockNode, occupy: () => () => {} }}>
      <RouterProvider router={router} />
    </DockContext>,
  );

  try {
    // Compact Review summary renders with executed check, file counts, release scope, and check/hook warning.
    const summary = await screen.findByRole("region", { name: "Review summary" });
    expect(summary.textContent).toContain("Passed (run by pi-jobs)");
    expect((await screen.findByRole("link", { name: "Preserve exports" })).getAttribute("href")).toBe("/outcomes?id=7");
    expect(screen.getByText("Success criteria: Every export opens.")).toBeTruthy();
    await waitFor(() => {
      expect(summary.textContent).toContain("2 files");
      expect(summary.textContent).toContain("Manual release onto origin/main");
      expect(summary.textContent).toContain("Touches check/hook files (scripts/check.sh)");
    });

    // Three clean PR-style review tabs start on Report & Thread with Changes hidden until selected or jumped to.
    expect(screen.getByRole("tab", { name: /Report & Thread/, selected: true })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Changes.*2/, selected: false })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Checks & Log/, selected: false })).toBeTruthy();

    // Changes (#changes) appears BEFORE Release (#release) in DOM order.
    const changesEl = document.getElementById("changes")!;
    const releaseEl = document.getElementById("release")!;
    expect(changesEl.compareDocumentPosition(releaseEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Executed check distinction and release scope explanation are visible.
    expect(screen.getByText(/Executed by pi-jobs: Check passed/)).toBeTruthy();
    expect(screen.getByText("Agent-reported")).toBeTruthy();
    expect(screen.getByText(/Release scope:/)).toBeTruthy();

    // Long file:// links in report never render raw Markdown and switch directly to the Changes tab + file diff.
    expect(container.textContent).not.toContain("file:///");
    const fileRefBtn = screen.getByRole("button", { name: "export.ts#L12-L20" });
    fireEvent.click(fileRefBtn);
    expect(screen.getByRole("tab", { name: /Changes.*2/, selected: true })).toBeTruthy();
    await waitFor(() => expect(screen.getByText("+return safeExport();")).toBeTruthy());

    // Single unified Changed files navigator lists each file once (no duplicate index list) and expands diffs on click.
    const nav = screen.getByRole("navigation", { name: "Changed files navigator" });
    const fileButtons = [...nav.querySelectorAll("button")].filter((b) => b.textContent?.includes("scripts/check.sh"));
    expect(fileButtons).toHaveLength(1);
    fireEvent.click(fileButtons[0]!);
    await waitFor(() => expect(screen.getByText("+echo checking")).toBeTruthy());
  } finally {
    unmount();
    dockNode.remove();
  }
});
