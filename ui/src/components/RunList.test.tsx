import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { Run } from "@/lib/api";
import { RunList } from "./RunList";

const base: Run = {
  id: 7,
  jobId: 1,
  trigger: "webhook",
  status: "succeeded",
  agent: "pi",
  payload: null,
  attempt: 1,
  retryOf: null,
  notBefore: null,
  followUpOf: null,
  instructions: null,
  mode: "change",
  itemId: 7,
  sessionId: null,
  repliedAt: null,
  closedAt: null,
  branch: "pi-jobs/gateway-models/run-7",
  worktree: null,
  baseCommit: "abc",
  headCommit: "def",
  commits: 2,
  exitCode: 0,
  checkStatus: null,
  pushedTo: null,
  stillToShip: null,
  error: null,
  createdAt: new Date().toISOString(),
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
};

test("shows status, job name, branch and links to the run", () => {
  render(
    <MemoryRouter>
      <RunList
        runs={[base, { ...base, id: 8, status: "failed", branch: null, commits: null, error: "Agent exited 1" }]}
        jobNames={new Map([[1, "Gateway models"]])}
      />
    </MemoryRouter>,
  );
  expect(screen.getByText("Succeeded")).toBeTruthy();
  expect(screen.getByText("Failed")).toBeTruthy();
  expect(screen.getAllByText("Gateway models")).toHaveLength(2);
  expect(screen.getByText("pi-jobs/gateway-models/run-7")).toBeTruthy();
  expect(screen.getByText("+2")).toBeTruthy();
  expect(screen.getByText("Agent exited 1")).toBeTruthy();
  expect(screen.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/runs/7", "/runs/8"]);
});

test("release status distinguishes outstanding deliveries from fully shipped runs", () => {
  render(
    <MemoryRouter>
      <RunList runs={[{ ...base, mode: "release", stillToShip: "Package" }, { ...base, id: 8, mode: "release" }]} />
    </MemoryRouter>,
  );
  expect(screen.getByText("Partly released").classList.contains("pill-amber")).toBe(true);
  expect(screen.getByText("Released").classList.contains("pill-green")).toBe(true);
  expect(screen.queryByText("Succeeded")).toBeNull();
});

test("names webhook and watch runs by their payload", () => {
  const waiting: Run = {
    ...base,
    trigger: "watch",
    status: "awaiting_approval",
    branch: null,
    commits: null,
    payload: JSON.stringify({ id: "a1", description: "Let me reorder scenes" }),
  };
  const { unmount } = render(
    <MemoryRouter>
      <RunList runs={[waiting]} jobNames={new Map([[1, "Support triage"]])} />
    </MemoryRouter>,
  );
  // The report leads; the job's name follows in the details line.
  expect(screen.getByText("Let me reorder scenes")).toBeTruthy();
  expect(screen.getByText(/Support triage · Watch · Pi/)).toBeTruthy();
  unmount();
  render(
    <MemoryRouter>
      <RunList runs={[waiting]} compact />
    </MemoryRouter>,
  );
  expect(screen.getByText("Let me reorder scenes")).toBeTruthy();
  expect(screen.getByText(/Watch · Pi/)).toBeTruthy();
});

test("marks follow-ups with the run they continue", () => {
  render(
    <MemoryRouter>
      <RunList runs={[{ ...base, id: 9, trigger: "manual", followUpOf: 7, instructions: "Implement it" }]} compact />
    </MemoryRouter>,
  );
  expect(screen.getByText(/follow-up after #7/)).toBeTruthy();
});
