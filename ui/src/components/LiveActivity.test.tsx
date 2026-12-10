import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { LiveActivity } from "@/components/LiveActivity";
import { Turn } from "@/pages/item/Conversation";
import type { LiveStatus, Run } from "@/lib/api";

const baseRun: Run = {
  id: 83,
  jobId: 7,
  trigger: "watch",
  status: "running",
  agent: "pi:agy neon",
  payload: null,
  attempt: 1,
  retryOf: null,
  notBefore: null,
  followUpOf: null,
  instructions: null,
  mode: "change",
  stage: null,
  itemId: 83,
  sessionId: "s1",
  summary: null,
  repliedAt: null,
  closedAt: null,
  branch: "pi-jobs/job/run-83",
  worktree: "/tmp/wt",
  baseCommit: "abc1234",
  headCommit: null,
  commits: null,
  exitCode: null,
  checkStatus: null,
  pushedTo: null,
  stillToShip: null,
  error: null,
  createdAt: "2026-12-10T18:01:44.000Z",
  startedAt: "2026-12-10T18:01:46.000Z",
  finishedAt: null,
};

describe("LiveActivity", () => {
  it("shows phases, current headline, tool count, activity timeline, and live markdown preview", () => {
    const now = Date.parse("2026-12-10T18:02:00.000Z");
    const live: LiveStatus = {
      phase: "agent",
      headline: "Running: npm test",
      entries: [
        { kind: "thought", label: "Inspecting the runner", status: "done", at: "2026-12-10T18:01:48.000Z" },
        { kind: "tool", label: "Reading src/runner.ts", status: "done", at: "2026-12-10T18:01:50.000Z" },
        { kind: "tool", label: "Running: npm test", status: "running", at: "2026-12-10T18:01:56.000Z" },
      ],
      preview: "Found the root cause in `src/runner.ts`.",
      previewKind: "markdown",
      toolCount: 2,
      updatedAt: "2026-12-10T18:01:58.000Z",
    };

    render(
      <LiveActivity
        live={live}
        phases={[
          { name: "setup", status: "succeeded", startedAt: "2026-12-10T18:01:46.000Z", finishedAt: "2026-12-10T18:01:48.000Z", exitCode: 0, logStart: 0, logEnd: 10, error: null },
          { name: "agent", status: "running", startedAt: "2026-12-10T18:01:48.000Z", finishedAt: null, exitCode: null, logStart: 10, logEnd: null, error: null },
        ]}
        fallback="Working on it…"
        now={now}
      />,
    );

    expect(screen.getByText("Setup")).toBeTruthy();
    expect(screen.getByText("Agent")).toBeTruthy();
    expect(screen.getByText("2 tools")).toBeTruthy();
    expect(screen.getByText("active")).toBeTruthy();
    expect(screen.getByText("Inspecting the runner")).toBeTruthy();
    expect(screen.getByText("Reading src/runner.ts")).toBeTruthy();
    expect(screen.getAllByText("Running: npm test").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Found the root cause/)).toBeTruthy();
  });

  it("renders both live check progress and the completed agent report inside a running Turn", () => {
    const run: Run = {
      ...baseRun,
      summary: "Updated the button handler.\n\nVerdict: fixed",
      phases: [
        { name: "agent", status: "succeeded", startedAt: "2026-12-10T18:01:46.000Z", finishedAt: "2026-12-10T18:03:00.000Z", exitCode: 0, logStart: 0, logEnd: 200, error: null },
        { name: "check", status: "running", startedAt: "2026-12-10T18:03:00.000Z", finishedAt: null, exitCode: null, logStart: 200, logEnd: null, error: null },
      ],
      live: {
        phase: "check",
        headline: "Running check…",
        entries: [{ kind: "phase", label: "Running check…", status: "done", at: "2026-12-10T18:03:00.000Z" }],
        preview: "PASS src/app.test.ts",
        previewKind: "terminal",
        toolCount: 3,
        updatedAt: "2026-12-10T18:03:05.000Z",
      },
    };

    render(
      <MemoryRouter>
        <Turn run={run} selected latest />
      </MemoryRouter>,
    );

    expect(screen.getByText("Check")).toBeTruthy();
    expect(screen.getByText("PASS src/app.test.ts")).toBeTruthy();
    expect(screen.getByText("Agent report")).toBeTruthy();
    expect(screen.getByText(/Updated the button handler/)).toBeTruthy();
  });
});
