import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { Outcome } from "../../../../shared/outcomes";
import { api, CHANGED_EVENT, type Job } from "@/lib/api";
import type { Item } from "@/lib/items";
import { FactoryOutcomes } from "./FactoryOutcomes";

vi.mock("@/lib/api", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { ...actual.api, outcomes: vi.fn(), createOutcome: vi.fn(), changeOutcome: vi.fn() } };
});

const jobs = new Map([[1, { name: "Watch", repoPath: "/app" } as Job], [2, { name: "Fix", repoPath: "/lib" } as Job]]);
const items = ["Invoices", "Exports"].map((title, i) => ({
  id: i + 1, root: { jobId: i + 1, payload: JSON.stringify({ title }) },
})) as Item[];
const outcome: Outcome = {
  id: 4, goal: "Reliable invoices", success: "PDF opens", revision: "one", status: "open", itemIds: [1, 7, 8],
  items: [
    { itemId: 1, jobId: 1, jobName: "Watch", headline: "Invoices", status: "awaiting_approval", runId: 21, batchId: 5 },
    { itemId: 7, jobId: 2, jobName: "Fix", headline: "PDF rendering", status: "awaiting_approval", runId: 21, batchId: 5 },
    { itemId: 8, jobId: null, jobName: null, headline: null, status: null, runId: null, batchId: null },
  ],
  history: [{ status: "open", note: "First report", at: "2026-01-01T00:00:00Z" }],
};
function view(initialIds?: number[], repo: string | null = null, onAsk?: (prompt: string) => void) {
  return <MemoryRouter><FactoryOutcomes jobs={jobs} items={items} initialDraft={initialIds ? { itemIds: initialIds, goal: "", success: "" } : undefined} repo={repo} onAsk={onAsk} /></MemoryRouter>;
}
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.resetAllMocks(); });

test("Inbox opens a draft once, without saving; search adds work and preserves missing selections", async () => {
  vi.mocked(api.outcomes).mockResolvedValue([]);
  vi.mocked(api.createOutcome).mockImplementation(async draft => {
    const created = { ...outcome, ...draft, items: [] };
    vi.mocked(api.outcomes).mockResolvedValue([created]);
    return created;
  });
  const { rerender } = render(view([1, 1, 8]));
  rerender(view([2]));
  expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(2);
  expect(api.createOutcome).not.toHaveBeenCalled();
  fill("Goal", " Reliable invoices ");
  expect(button("Start tracking").hasAttribute("disabled")).toBe(true);
  fill("Success criteria", "PDF opens");
  fill("Search work", "fix");
  fireEvent.click(screen.getByRole("checkbox", { name: /Exports/ }));
  click("Start tracking");
  await screen.findByText(outcome.goal);
  expect(api.createOutcome).toHaveBeenCalledWith({ goal: outcome.goal, success: outcome.success, itemIds: [1, 8, 2] });
  rerender(view([8]));
  expect(screen.queryByLabelText("Goal")).toBeNull();
  click("New outcome");
  expect(screen.queryByRole("checkbox", { checked: true })).toBeNull();
  click("Cancel");
  expect(api.createOutcome).toHaveBeenCalledTimes(1);
});

test("at the 50-item limit only removal is available", async () => {
  vi.mocked(api.outcomes).mockResolvedValue([]);
  render(view(Array.from({ length: 50 }, (_, i) => i + 3)));
  const option = await screen.findByRole("checkbox", { name: /Invoices/ });
  expect(option.hasAttribute("disabled")).toBe(true);
  fireEvent.click(screen.getByRole("checkbox", { name: "Item #3" }));
  expect(option.hasAttribute("disabled")).toBe(false);
});

test("one matching job shows all linked work, history, and both review paths without duplicate runs", async () => {
  const other = { ...outcome, id: 9, goal: "Unlinked", items: [], itemIds: [] };
  vi.mocked(api.outcomes).mockResolvedValue([outcome, other]);
  const preview = vi.spyOn(api, "managePrompt").mockRejectedValue(new Error("Stop at preview"));
  const ask = vi.fn();
  render(view(undefined, "/app", ask));
  expect((await screen.findByRole("link", { name: /PDF rendering/ })).getAttribute("href")).toBe("/runs/21");
  expect(screen.queryByText(other.goal)).toBeNull();
  expect(screen.getAllByText(/Batch #5 · Run awaiting approval/)).toHaveLength(2);
  fireEvent.click(screen.getByText("History"));
  expect(screen.getByText("First report")).toBeTruthy();
  click("Ask Manager");
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("outcome #4"));
  click("Open in Pi");
  await waitFor(() => expect(preview).toHaveBeenCalledWith({ scope: "inbox", runIds: [21], jobIds: undefined }));
});

test("a refresh never rebases an edit or drops older links; a rejected draft stays editable", async () => {
  vi.mocked(api.outcomes).mockResolvedValue([outcome]);
  vi.mocked(api.changeOutcome).mockRejectedValue(new Error("Stale revision"));
  render(view());
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fill("Goal", "New draft");
  vi.mocked(api.outcomes).mockResolvedValue([{ ...outcome, goal: "Other edit", revision: "two" }]);
  window.dispatchEvent(new Event(CHANGED_EVENT));
  await screen.findByText("Other edit");
  click("Save changes");
  await screen.findByText(/Stale revision/);
  expect(api.changeOutcome).toHaveBeenCalledWith(4, { action: "edit", revision: "one", draft: {
    goal: "New draft", success: outcome.success, itemIds: [1, 7, 8],
  } });
  expect(screen.getByDisplayValue("New draft")).toBeTruthy();
  click("Cancel");
  click("Edit");
  expect(screen.getByDisplayValue("Other edit")).toBeTruthy();
});

test.each([
  ["open", "Verify", "Evidence of success", "Confirm verification", "verify", "verified"],
  ["open", "Stop", "Reason", "Stop tracking", "stop", "stopped"],
  ["verified", "Reopen", "Reason", "Reopen outcome", "reopen", "open"],
] as const)("%s → %s requires a nonempty note", async (status, action, label, confirm, verb, next) => {
  const before = { ...outcome, items: [], itemIds: [], status };
  const after = { ...before, status: next, revision: "two" };
  vi.mocked(api.outcomes).mockResolvedValue([before]);
  vi.mocked(api.changeOutcome).mockImplementation(async () => {
    vi.mocked(api.outcomes).mockResolvedValue([after]);
    return after;
  });
  render(view());
  const trigger = await screen.findByRole("button", { name: action });
  expect(screen.queryByRole("button", { name: "Open in Pi" })).toBeNull();
  fireEvent.click(trigger);
  if (verb === "stop") expect(screen.getByText(/won’t cancel/)).toBeTruthy();
  fill(label, "   ");
  expect(button(confirm).hasAttribute("disabled")).toBe(true);
  fill(label, " Owner note ");
  click(confirm);
  await screen.findByRole("button", { name: next === "open" ? "Edit" : "Reopen" });
  expect(api.changeOutcome).toHaveBeenCalledWith(4, { action: verb, revision: "one", note: "Owner note" });
});
