import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ItemState, Job, Run } from "@/lib/api";
import { toItem, type Item } from "@/lib/items";
import { FailingCard, ItemList, WaitingCard, type Selection } from "./Items";

const run = (overrides: Partial<Run>): Run => ({
  id: 1,
  jobId: 1,
  trigger: "schedule",
  status: "failed",
  agent: "pi",
  payload: null,
  attempt: 1,
  retryOf: null,
  notBefore: null,
  followUpOf: null,
  instructions: null,
  mode: "command",
  itemId: 1,
  sessionId: null,
  repliedAt: null,
  closedAt: null,
  branch: null,
  worktree: null,
  baseCommit: null,
  headCommit: null,
  commits: 0,
  exitCode: 1,
  checkStatus: null,
  pushedTo: null,
  stillToShip: null,
  error: "The command exited with code 1",
  createdAt: new Date().toISOString(),
  startedAt: null,
  finishedAt: null,
  ...overrides,
});

const item = (id: number, state: ItemState, overrides: Partial<Run> = {}): Item =>
  toItem({
    id,
    jobId: 1,
    state,
    verdict: "unknown",
    runs: [run({ id, itemId: id, ...overrides })],
    latestWorkId: id,
    withChangesId: null,
    replied: false,
    canRelease: false,
  });

const job = { id: 1, name: "Site sync", enabled: true, repoPath: "/repo" } as Job;
const selection = (overrides: Partial<Selection> = {}): Selection => ({ selected: new Set(), pointed: new Set(), select: () => {}, ...overrides });

test("a job that keeps failing is one card: what most failures say, a tick for all of them, and Close all", async () => {
  const items = [item(2, "failed"), item(4, "failed", { error: "It timed out", status: "timed_out" }), item(6, "failed")];
  const select = vi.fn();
  const onClose = vi.fn(() => Promise.resolve());
  render(
    <MemoryRouter>
      <ul>
        <FailingCard group={{ kind: "failing", jobId: 1, items }} job={job} selection={selection({ selected: new Set([4]), select })} onClose={onClose} />
      </ul>
    </MemoryRouter>,
  );
  expect(screen.getByText("Failed 3 times")).toBeTruthy();
  expect(screen.getByText("The command exited with code 1")).toBeTruthy();
  expect(screen.getByText("· 2 of them")).toBeTruthy();
  expect(screen.getByRole("link", { name: "See the latest" }).getAttribute("href")).toBe("/runs/6");

  const all = screen.getByRole("checkbox", { name: "Select all 3 failures of Site sync" }) as HTMLInputElement;
  expect([all.checked, all.indeterminate]).toEqual([false, true]);
  fireEvent.click(all);
  expect(select).toHaveBeenCalledWith(items, true);

  expect(screen.queryByRole("checkbox", { name: "Select run #4" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show all 3" }));
  expect((screen.getByRole("checkbox", { name: "Select run #4" }) as HTMLInputElement).checked).toBe(true);
  expect(screen.getByText("It timed out")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Close all 3" }));
  expect(onClose).toHaveBeenCalledWith(items);
  expect(await screen.findByRole("button", { name: "Close all 3" })).toBeTruthy();
});

test("every waiting card has a tick (including approvals and failed releases), and shows when a chat card points at it", () => {
  const select = vi.fn();
  const failed = item(3, "failed");
  const { container, rerender } = render(
    <MemoryRouter>
      <ul>
        <WaitingCard item={failed} job={job} onChanged={() => {}} selection={selection({ select, pointed: new Set([3]) })} />
      </ul>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole("checkbox", { name: "Select: Site sync" }));
  expect(select).toHaveBeenCalledWith([failed], true);
  expect(container.querySelector("li")!.className).toContain("pointed");

  const approvalItem = item(5, "approval", { status: "awaiting_approval", error: null });
  const failedReleaseItem = item(7, "failed", { mode: "release" });
  rerender(
    <MemoryRouter>
      <ul>
        <WaitingCard item={approvalItem} job={job} onChanged={() => {}} selection={selection({ select })} />
        <WaitingCard item={failedReleaseItem} job={job} onChanged={() => {}} selection={selection({ select })} />
      </ul>
    </MemoryRouter>,
  );
  expect(screen.getAllByRole("checkbox")).toHaveLength(2);
});

test("a job's past failures are one row among recent items, listed when opened", () => {
  const past = [item(8, "closed"), item(6, "closed", { closedAt: new Date().toISOString() })];
  render(
    <MemoryRouter>
      <ItemList items={[item(9, "closed", { status: "succeeded", error: null }), { kind: "past", jobId: 1, items: past }]} jobs={new Map([[1, job]])} />
    </MemoryRouter>,
  );
  expect(screen.getByText("Succeeded")).toBeTruthy();
  const row = screen.getByRole("button", { name: /2 past failures/ });
  expect(row.textContent).toContain("Closed, or it has succeeded since");
  expect(screen.getAllByRole("link")).toHaveLength(1);
  fireEvent.click(row);
  expect(screen.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/runs/9", "/runs/8", "/runs/6"]);
  expect(screen.getByText("Failed, since succeeded")).toBeTruthy();
});
