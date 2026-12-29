import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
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
function Location() {
  return <output aria-label="Location">{useLocation().search}</output>;
}
function view(initialIds?: number[], repo: string | null = null, onAsk?: (prompt: string) => void, route = "/outcomes") {
  return <MemoryRouter initialEntries={[route]}>
    <FactoryOutcomes jobs={jobs} items={items} initialDraft={initialIds ? { itemIds: initialIds, goal: "", success: "" } : undefined} repo={repo} onAsk={onAsk} />
    <Location />
  </MemoryRouter>;
}
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.resetAllMocks(); });

test("recent scheduled checks take precedence over historical failures without verifying the outcome", async () => {
  vi.mocked(api.outcomes).mockResolvedValue([{ ...outcome, itemIds: [1], items: [
    { ...outcome.items[0]!, scheduled: true, runId: 1, batchId: null, status: "failed" },
  ], schedules: [{ jobId: 1, jobName: "Watch", checks: [
    { itemId: 23, runId: 23, status: "succeeded", at: "2026-01-03T01:00:00Z" },
    { itemId: 22, runId: 22, status: "succeeded", at: "2026-01-02T01:00:00Z" },
    { itemId: 1, runId: 1, status: "failed", at: "2026-01-01T01:00:00Z" },
  ] }], discussion: { at: "2026-01-02T02:00:00Z", text: "Outcome #4: Check the PDF." } }]);
  render(view());
  expect(await screen.findByText("Last 2 scheduled checks passed")).toBeTruthy();
  expect(screen.getByText("Outcome #4: Check the PDF.")).toBeTruthy();
  expect(screen.getByText("#23").closest("a")?.getAttribute("href")).toBe("/runs/23");
  expect(screen.queryByText("Failed run")).toBeNull();
  expect(screen.getByText("Originally linked checks").closest("details")?.open).toBe(false);
  expect(button("Verify")).toBeTruthy();
});

test("approval and ownership are explicit before verifying linked work", async () => {
  vi.mocked(api.outcomes).mockResolvedValue([{ ...outcome, items: [
    { ...outcome.items[0]!, mode: "propose", needsApproval: true, status: "succeeded" },
    { ...outcome.items[1]!, heldByPi: true },
  ] }]);
  render(view());
  const proposal = await screen.findByText("Proposal ready · Needs approval");
  expect(screen.getByText("Held by Pi")).toBeTruthy();
  expect(screen.queryByText("Run succeeded")).toBeNull();
  expect(proposal.compareDocumentPosition(button("Verify")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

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
  await screen.findByRole("heading", { name: outcome.goal });
  await waitFor(() => expect(screen.getByLabelText("Location").textContent).toBe("?id=4"));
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
  expect(screen.getAllByText(/Batch #5 · Run #21/)).toHaveLength(2);
  expect(screen.getAllByText("Needs approval")).toHaveLength(2);
  expect(screen.getByText("Unavailable")).toBeTruthy();
  fireEvent.click(screen.getByText("History"));
  expect(screen.getByText("First report")).toBeTruthy();
  click("Ask Chief of Staff");
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("outcome #4"));
  click("Open in Pi");
  await waitFor(() => expect(preview).toHaveBeenCalledWith({ scope: "inbox", runIds: [21], jobIds: undefined }));
});

test("a refresh never rebases an edit or drops older links; a rejected draft stays editable", async () => {
  vi.mocked(api.outcomes).mockResolvedValue([outcome]);
  vi.mocked(api.changeOutcome).mockRejectedValue(new Error("Stale revision"));
  render(view());
  fireEvent.click(await screen.findByText("Manage outcome"));
  click("Edit");
  fill("Goal", "New draft");
  click("Save changes");
  await screen.findByText(/Stale revision/);
  expect(api.changeOutcome).toHaveBeenCalledWith(4, { action: "edit", revision: "one", draft: {
    goal: "New draft", success: outcome.success, itemIds: [1, 7, 8],
  } });
  expect(screen.getByDisplayValue("New draft")).toBeTruthy();
  vi.mocked(api.outcomes).mockResolvedValue([{ ...outcome, goal: "Other edit", revision: "two" }]);
  window.dispatchEvent(new Event(CHANGED_EVENT));
  await screen.findByRole("heading", { name: "Other edit" });
  expect(screen.getByDisplayValue("New draft")).toBeTruthy();
  expect(button("Save changes").hasAttribute("disabled")).toBe(true);
  expect(screen.queryByRole("button", { name: "I reviewed the changes" })).toBeNull();
  click("Cancel");
  fireEvent.click(screen.getByText("Manage outcome"));
  click("Edit");
  expect(screen.getByDisplayValue("Other edit")).toBeTruthy();
});

test("the goal list, archived deep link and back preserve other filters and keyboard focus", async () => {
  const verified: Outcome = { ...outcome, id: 5, goal: "Receipts", status: "verified", history: [
    { status: "open", note: "Original scope", at: "2026-01-01T00:00:00Z", goal: "Earlier goal", runIds: [11] },
    { status: "verified", note: "Receipt arrived once", at: "2026-01-02T00:00:00Z" },
  ] };
  vi.mocked(api.outcomes).mockResolvedValue([outcome, verified]);
  render(view(undefined, null, undefined, "/outcomes?repo=1&id=5"));
  expect(screen.getByRole("heading", { level: 1, name: "Outcomes" })).toBeTruthy();
  await screen.findByRole("heading", { name: verified.goal });
  expect(screen.getByText(/Verified & stopped/).closest("details")?.open).toBe(true);
  expect(screen.getByRole("heading", { name: /Evidence of success/ }).nextElementSibling?.textContent).toBe("Receipt arrived once");
  fireEvent.click(screen.getByText("History"));
  expect(screen.getByText("Goal: Earlier goal")).toBeTruthy();
  expect(screen.getByRole("link", { name: "#11" }).getAttribute("href")).toBe("/runs/11");
  click("Back to outcomes");
  await waitFor(() => expect(screen.getByLabelText("Location").textContent).toBe("?repo=1"));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /Receipts/ }));
  fireEvent.click(screen.getByRole("button", { name: /Reliable invoices/ }));
  await waitFor(() => expect(screen.getByLabelText("Location").textContent).toBe("?repo=1&id=4"));
  expect(document.activeElement).toBe(screen.getByRole("article", { name: "Outcome details" }));
  expect(screen.getByRole("heading", { name: outcome.goal })).toBeTruthy();
  expect(screen.queryByText("Original scope")).toBeNull();
});

test("an unavailable deep link never opens a different outcome for a decision", async () => {
  vi.mocked(api.outcomes).mockResolvedValue([outcome]);
  render(view(undefined, null, undefined, "/outcomes?id=999"));
  await screen.findByText(/isn’t available/);
  expect(screen.queryByRole("button", { name: "Verify" })).toBeNull();
  click("Back to outcomes");
  await screen.findByRole("heading", { name: outcome.goal });
});

test("a linked run changing requires explicit review and keeps the evidence draft", async () => {
  vi.mocked(api.outcomes).mockResolvedValue([outcome]);
  vi.mocked(api.changeOutcome).mockRejectedValue(new Error("Offline"));
  render(view());
  fireEvent.click(await screen.findByRole("button", { name: "Verify" }));
  fill("Evidence of success", "Opened the PDF");
  const latest = { ...outcome, revision: "two", items: outcome.items.map(item => ({ ...item, runId: 22, status: "succeeded" })) };
  vi.mocked(api.outcomes).mockResolvedValue([latest]);
  window.dispatchEvent(new Event(CHANGED_EVENT));
  await screen.findByText(/linked work changed/);
  expect(screen.getByRole("link", { name: /Invoices.*Run #22/ }).getAttribute("target")).toBe("_blank");
  expect(button("Confirm verification").hasAttribute("disabled")).toBe(true);
  click("I reviewed the changes");
  expect(api.changeOutcome).not.toHaveBeenCalled();
  click("Confirm verification");
  await screen.findByText("Offline");
  expect(api.changeOutcome).toHaveBeenCalledWith(4, { action: "verify", revision: "two", note: "Opened the PDF" });
  expect(screen.getByDisplayValue("Opened the PDF")).toBeTruthy();
});

test("empty workspace recovers from a load failure and a canceled draft", async () => {
  vi.mocked(api.outcomes).mockRejectedValueOnce(new Error("Load failed")).mockResolvedValue([]);
  render(view());
  await screen.findByText("Load failed");
  click("Retry");
  await screen.findByText("No outcomes tracked yet");
  click("New outcome");
  expect(document.activeElement).toBe(screen.getByLabelText("Goal"));
  click("Cancel");
  expect(document.activeElement).toBe(button("New outcome"));
  expect(api.createOutcome).not.toHaveBeenCalled();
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
  if (verb === "stop") fireEvent.click(await screen.findByText("Manage outcome"));
  const trigger = await screen.findByRole("button", { name: action });
  expect(screen.queryByRole("button", { name: "Open in Pi" })).toBeNull();
  fireEvent.click(trigger);
  if (verb === "stop") expect(screen.getByText(/won’t cancel/)).toBeTruthy();
  fill(label, "   ");
  expect(button(confirm).hasAttribute("disabled")).toBe(true);
  fill(label, " Owner note ");
  click(confirm);
  await screen.findByRole("button", { name: next === "open" ? "Verify" : "Reopen" });
  expect(api.changeOutcome).toHaveBeenCalledWith(4, { action: verb, revision: "one", note: "Owner note" });
});
