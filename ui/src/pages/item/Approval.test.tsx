import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { api, type Job, type Run } from "@/lib/api";
import { Approval } from "./Approval";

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

test("a handed off approval keeps its report but cannot start another run", () => {
  const proposal = baseRun({ id: 2, mode: "propose", status: "succeeded", summary: "Proposal text" });
  render(
    <MemoryRouter>
      <Approval withPi run={baseRun()} job={baseJob} proposal={proposal} onApprove={vi.fn()} onDismiss={vi.fn()} onPropose={vi.fn()} />
    </MemoryRouter>,
  );
  expect(screen.getByText("Proposal text")).toBeTruthy();
  expect(screen.getByText(/Return this item to pi-jobs/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Re-run proposal" })).toBeNull();
});

test("renders a ready agent proposal and passes an optional approval note to onApprove", () => {
  const onApprove = vi.fn();
  const onPropose = vi.fn();
  const proposal = baseRun({
    id: 52,
    mode: "propose",
    status: "succeeded",
    followUpOf: 51,
    summary: "**Recommend: Start — show attachment thumbnails on the downvote screen.**\n\n- Found missing AttachmentList in DownvoteView.tsx.",
    startedAt: "2026-12-04T20:02:30.000Z",
    finishedAt: "2026-12-04T20:03:00.000Z",
  });
  render(
    <MemoryRouter>
      <Approval run={baseRun()} job={baseJob} proposal={proposal} onApprove={onApprove} onDismiss={() => {}} onPropose={onPropose} />
    </MemoryRouter>,
  );

  expect(screen.getByText("Agent proposal")).toBeTruthy();
  expect(screen.getByText(/show attachment thumbnails on the downvote screen/)).toBeTruthy();
  expect(screen.getByText(/DownvoteView\.tsx/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Chat about it" }).getAttribute("href")).toBe("/chats?runId=52");

  fireEvent.change(screen.getByLabelText("Optional note when starting"), { target: { value: "Keep thumbnails compact" } });
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  expect(onApprove).toHaveBeenCalledWith("Keep thumbnails compact");
});

test("offers Review & propose first when no proposal exists yet", () => {
  const onPropose = vi.fn();
  render(
    <MemoryRouter>
      <Approval run={baseRun()} job={baseJob} proposal={null} onApprove={() => {}} onDismiss={() => {}} onPropose={onPropose} />
    </MemoryRouter>,
  );

  expect(screen.getByRole("link", { name: "Chat about it" }).getAttribute("href")).toBe("/chats?runId=51");
  fireEvent.click(screen.getByRole("button", { name: /Review & propose first/ }));
  expect(onPropose).toHaveBeenCalledTimes(1);

  fireEvent.change(screen.getByLabelText("Optional note when starting"), { target: { value: "Check duplicate reports first" } });
  fireEvent.click(screen.getByRole("button", { name: /Review & propose first/ }));
  expect(onPropose).toHaveBeenLastCalledWith(undefined, "Check duplicate reports first");
});

test("lets the owner switch a triaged waiting run from Claude Opus to Pi Antigravity before clicking Start", async () => {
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

  const onApprove = vi.fn();
  const onChangeAgent = vi.fn();
  const proposal = baseRun({
    id: 82,
    mode: "propose",
    status: "succeeded",
    followUpOf: 81,
    summary: "Start it. The bug is real and small.",
  });
  render(
    <MemoryRouter>
      <Approval
        run={baseRun({ id: 81, itemId: 81 })}
        job={baseJob}
        proposal={proposal}
        onApprove={onApprove}
        onDismiss={() => {}}
        onChangeAgent={onChangeAgent}
      />
    </MemoryRouter>,
  );

  const select = await screen.findByRole("combobox", { name: "Model for this run" });
  expect( await screen.findByRole("option", { name: /Pi · agy neon/ }) ).toBeTruthy();

  fireEvent.change(select, { target: { value: "pi:agy neon" } });
  expect(onChangeAgent).toHaveBeenCalledWith("pi:agy neon");
  expect(screen.getByText(/Approving starts Pi · agy neon/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  expect(onApprove).toHaveBeenCalledWith(undefined, "pi:agy neon");
  vi.restoreAllMocks();
});
