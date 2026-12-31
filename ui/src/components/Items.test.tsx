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
const selection = (overrides: Partial<Selection> = {}): Selection => ({ selected: new Set(), pointed: new Set(), select: () => {}, close: vi.fn(), busy: false, ...overrides });

test("a job that keeps failing is one card: what most failures say, a tick for all of them, and Close all", async () => {
  const items = [item(2, "failed"), item(4, "failed", { error: "It timed out", status: "timed_out", payload: "Original report" }), item(6, "failed")];
  const select = vi.fn();
  const onClose = vi.fn(() => Promise.resolve());
  const view = (ids: number[]) => <MemoryRouter><ul>
    <FailingCard group={{ kind: "failing", jobId: 1, items }} job={job}
      selection={selection({ selected: new Set(ids), select, close: onClose })} />
  </ul></MemoryRouter>;
  const { rerender } = render(view([4]));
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
  fireEvent.click(screen.getByRole("button", { name: "Read submission for item #4" }));
  expect(screen.getByText("Original report")).toBeTruthy();
  expect(select).toHaveBeenCalledTimes(1);

  expect(screen.queryByRole("button", { name: "Close all 3" })).toBeNull();
  rerender(view([]));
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
  expect(screen.getByText("Check live state before releasing again")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Check release" }).getAttribute("href")).toBe("/runs/7");
  expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
});

test("a paused approval shows the auto-release warning and previews Pi without starting work", () => {
  const approval = item(5, "approval", { mode: "change", status: "awaiting_approval", error: null });
  const openPi = vi.fn();
  const onChanged = vi.fn();
  render(
    <MemoryRouter>
      <ul>
        <WaitingCard item={approval} job={{ ...job, enabled: false, autoRelease: true }} onChanged={onChanged} selection={selection({ openPi })} />
      </ul>
    </MemoryRouter>,
  );
  expect(screen.getByText(/Job is paused/)).toBeTruthy();
  expect(screen.getByText(/can release automatically/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Start" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Open Site sync in Pi" }));
  expect(openPi).toHaveBeenCalledWith(approval, "Site sync");
  expect(onChanged).not.toHaveBeenCalled();
});

test("reading an approval in place does not select, navigate, or start work, and stays open across refreshes", () => {
  const select = vi.fn();
  const onChanged = vi.fn();
  const description = `Start here\n${"a".repeat(3500)}\nEssential last line`;
  const approval = item(42, "approval", {
    status: "awaiting_approval", mode: "change", error: null,
    payload: JSON.stringify({ reference: "APP-42", title: "Draft attachments", description }),
  });
  const card = (selected: Set<number>) => (
    <MemoryRouter>
      <ul>
        <WaitingCard item={{ ...approval }} job={job} onChanged={onChanged} selection={selection({ select, selected })} />
      </ul>
    </MemoryRouter>
  );
  const { rerender } = render(card(new Set()));
  const toggle = screen.getByRole("button", { name: /Read submission for item #42/, expanded: false });
  expect(toggle.closest("a, label")).toBeNull();
  expect(screen.queryByText(/Essential last line/)).toBeNull();
  expect(screen.getByRole("link", { name: /Draft attachments/ }).getAttribute("href")).toBe("/runs/42");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const body = screen.getByText(/Essential last line/);
  expect(body.textContent).toBe(description);
  expect(document.getElementById(toggle.getAttribute("aria-controls")!)?.contains(body)).toBe(true);
  expect(screen.getByRole("checkbox", { checked: false })).toBeTruthy();
  rerender(card(new Set([42])));
  expect(screen.getByText(/Essential last line/)).toBe(body);
  fireEvent.click(toggle);
  expect(screen.queryByText(/Essential last line/)).toBeNull();
  expect(screen.getByRole("checkbox", { checked: true })).toBeTruthy();
  expect(select).not.toHaveBeenCalled();
  expect(onChanged).not.toHaveBeenCalled();
});

test("released rows preview and copy the full root report, not a later attempt", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    const report = `📷 ${"A".repeat(250)}\n\nPlease keep the originals.`;
    const released = item(42, "released", { payload: JSON.stringify(report) });
    const latest = run({ id: 50, itemId: 42, payload: "Follow-up instructions", mode: "release" });
    render(
      <MemoryRouter>
        <ItemList
          jobs={new Map([[1, job]])}
          items={[{ ...released, runs: [released.root, latest], latest, latestWork: latest }, item(43, "closed")]}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: /📷/ }).textContent).toContain("…");
    expect(screen.queryByText(/Please keep/)).toBeNull();
    const toggle = screen.getByRole("button", { name: /Read submission/ });
    expect(toggle.closest("a")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText(/Please keep/).textContent).toBe(report);
    expect(screen.queryByText(/Follow-up instructions/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy submission" }));
    expect(await screen.findByText("Copied")).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(report);
  } finally {
    vi.unstubAllGlobals();
  }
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
