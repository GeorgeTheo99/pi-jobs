import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { Outcome } from "../../../shared/outcomes";
import { Layout } from "@/components/Layout";
import { api, type Finding, type HandoffSummary, type ItemData, type Job, type Run } from "@/lib/api";
import { WorkPage } from "./WorkPage";

vi.mock("@/lib/api", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { ...actual.api, assignments: vi.fn() } };
});

function item(id: number, state: ItemData["state"], run: Partial<Run> = {}): ItemData {
  return {
    id, state, jobId: 1, verdict: "unknown", latestWorkId: id, withChangesId: null, replied: false, canRelease: false,
    runs: [{ id, itemId: id, jobId: 1, mode: "change", payload: `Request ${id}`, status: "succeeded",
      createdAt: "2026-01-01T12:00:00Z", ...run } as Run],
  };
}
function view(route = "/work") {
  render(<MemoryRouter initialEntries={[route]}><Routes><Route element={<Layout />}>
    <Route path="/work" element={<WorkPage />} />
    <Route path="/" element={<p>Conversation</p>} />
  </Route></Routes></MemoryRouter>);
}
const select = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const queue = () => within(screen.getByRole("list", { name: "Work queue" }));
const paths = () => queue().getAllByRole("link").map(link => link.getAttribute("href"));

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.spyOn(api, "managerAttention").mockResolvedValue({ name: "Avery", latest: 0, waiting: false, busy: false, heartbeat: false, autonomous: false, lastCheck: null });
  vi.spyOn(api, "channels").mockResolvedValue([]);
  vi.spyOn(api, "findings").mockResolvedValue([]);
  vi.spyOn(api, "items").mockResolvedValue([]);
  vi.spyOn(api, "jobs").mockResolvedValue([{ id: 1, name: "Repair" } as Job]);
  vi.spyOn(api, "outcomes").mockResolvedValue([]);
  vi.mocked(api.assignments).mockResolvedValue([]);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

test("one row per item, the executing run first, queued and held work separate from owner decisions", async () => {
  const active = item(1, "running", { status: "running", live: { headline: "Testing" } as Run["live"] });
  active.runs.push({ ...active.runs[0], id: 11, mode: "propose", status: "succeeded" });
  vi.mocked(api.items).mockResolvedValue([
    active, item(2, "running", { status: "queued", waitReason: "directory", waitingForRunId: 1 }),
    { ...item(3, "approval", { status: "awaiting_approval" }), latestHandoff: { tmuxTarget: "work:1", alive: false, returnedAt: null } as HandoffSummary },
    item(4, "partial", { mode: "release", stillToShip: "Mac package" }),
    item(5, "released", { mode: "release" }), item(6, "closed", { status: "failed" }),
    { ...item(7, "closed"), batch: { id: 8, outcome: "accepted", members: [], resolvedBy: 8 } },
  ]);
  vi.mocked(api.findings).mockResolvedValue([{ id: 2, title: "Check menu", lastRunId: 3, jobId: 1 } as Finding]);
  view("/work?stage=running");
  await screen.findByText("Testing");
  expect(api.items).toHaveBeenCalledTimes(1);
  expect(paths()).toEqual(["/runs/1"]);
  expect(queue().queryByRole("button")).toBeNull();
  select(/^Waiting/);
  expect(paths()).toEqual(["/runs/2", "/runs/3"]);
  expect(queue().getByText("Queued")).toBeTruthy();
  expect(queue().getByText(/Waiting for run #1/)).toBeTruthy();
  expect(queue().getByText("Held by Pi")).toBeTruthy();
  expect(queue().queryByRole("button")).toBeNull();
  select(/^Needs attention/);
  expect(paths()).toEqual(["/runs/4", "/jobs/1?view=reports&run=3"]);
  expect(queue().getByText("Partly released")).toBeTruthy();
  expect(queue().getByText("Mac package")).toBeTruthy();
  select(/^Completed/);
  expect(paths()).toEqual(["/runs/5"]);
  expect(queue().getByText("Released")).toBeTruthy();
  select(/^All/);
  expect(queue().queryByRole("button", { name: "Open Request 5 in Pi" })).toBeNull();
  expect(queue().queryByRole("button", { name: "Open Request 6 in Pi" })).toBeNull();
  expect(queue().queryByRole("button", { name: "Open Request 7 in Pi" })).toBeNull();
  expect(queue().getAllByRole("link")).toHaveLength(8);
});

test("Open in Pi previews only the latest run of the chosen item; Escape cancels without launching", async () => {
  const review = item(10, "review");
  review.runs.push({ ...review.runs[0], id: 12 });
  vi.mocked(api.items).mockResolvedValue([review, item(11, "approval", { status: "awaiting_approval" })]);
  const preview = vi.spyOn(api, "runHandoffPrompt").mockRejectedValue(new Error("Preview unavailable"));
  view();
  const open = await screen.findByRole("button", { name: "Open Request 10 in Pi" });
  open.focus();
  fireEvent.click(open);
  await screen.findByText("Preview unavailable");
  expect(preview).toHaveBeenCalledExactlyOnceWith(12);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(open);
});

test("chat assignments keep distinct IDs, live steps and completion states in the same queue", async () => {
  vi.mocked(api.items).mockResolvedValue([item(1, "approval", { status: "awaiting_approval" })]);
  const statuses = ["running", "waiting", "queued", "interrupted", "failed", "completed", "stopped"] as const;
  vi.mocked(api.assignments).mockResolvedValue(statuses.map((status, i) => ({
    id: i + 1, title: `One-off ${i + 1}`, status, createdAt: 1, updatedAt: 2,
    live: i === 0 ? { id: "turn", text: "", question: null, review: false, activity: "Reviewing", step: "Compare diffs" } : undefined,
  })));
  view();
  await screen.findByText("Reviewing · Compare diffs");
  expect(queue().getByRole("link", { name: /Avery · Assignment #1/ }).getAttribute("href")).toBe("/?assignment=1");
  select(/^Waiting/);
  expect(paths()).toEqual(["/?assignment=2", "/?assignment=3"]);
  select(/^Needs attention/);
  expect(paths()).toEqual(["/runs/1", "/?assignment=4", "/?assignment=5"]);
  select(/^Closed/);
  expect(paths()).toEqual(["/?assignment=7"]);
  select(/^Completed/);
  expect(paths()).toEqual(["/?assignment=6"]);
  fireEvent.click(queue().getByRole("link"));
  await screen.findByText("Conversation");
});

test("Work counts the same owner decisions as Inbox without duplicating a live assignment", async () => {
  vi.mocked(api.assignments).mockResolvedValue([{ id: 7, title: "Repair", status: "waiting", createdAt: 1, updatedAt: 3,
    live: { id: "turn", text: "", activity: "", review: false, question: { id: "choice", method: "input", title: "Which target?" } } }]);
  vi.mocked(api.managerAttention).mockResolvedValue({ name: "Avery", latest: 8, waiting: true, busy: true, heartbeat: false,
    autonomous: false, lastCheck: null, decisions: [{ id: 7, title: "Which target?" }],
    questions: [{ messageId: 8, title: "Should I test both?", detail: "I recommend it.", at: 3 }] });
  view("/work?stage=attention");
  await screen.findByText("Should I test both?");
  expect(paths()).toEqual(["/?assignment=7", "/?reply=8"]);
  expect(screen.getByRole("link", { name: /Needs you.*2/ })).toBeTruthy();
});

test("a delegated assignment links its discussion to the running task instead of showing a second completed result", async () => {
  vi.mocked(api.items).mockResolvedValue([item(1, "running", { status: "running" })]);
  vi.mocked(api.assignments).mockResolvedValue([{ id: 12, itemId: 1, runId: 1, status: "completed",
    title: "Fix checkout", createdAt: 1, updatedAt: 2 }]);
  view();
  await screen.findByText("Conversation");
  expect(paths()).toEqual(["/runs/1", "/?assignment=12"]);
  expect(queue().getAllByRole("listitem")).toHaveLength(1);
});

test("open goals use linked evidence only; successful checks and related tasks never verify a goal", async () => {
  const goal: Outcome = {
    id: 1, goal: "Invoices arrive", success: "PDF opens", revision: "one", status: "open", history: [], itemIds: [1],
    items: [{ itemId: 1, jobId: 1, jobName: "Repair", headline: null, runId: 1, batchId: null, status: "failed", scheduled: true }],
    schedules: [{ jobId: 1, jobName: "Repair", checks: [{ itemId: 2, runId: 2, at: "2026-01-03T00:00:00Z", status: "succeeded" }] }],
  };
  vi.mocked(api.outcomes).mockResolvedValue([goal, { ...goal, id: 2, status: "verified", goal: "Past outcome" },
    { ...goal, id: 3, goal: "New export", schedules: [], items: [], itemIds: [] }]);
  vi.mocked(api.items).mockResolvedValue([item(2, "closed", { mode: "command" }), item(3, "failed", { status: "failed" })]);
  view();
  await screen.findByText("Invoices arrive");
  expect(queue().getByRole("link", { name: /Open outcome.*Invoices arrive.*Latest scheduled check passed/ }).getAttribute("href")).toBe("/outcomes?id=1");
  expect(queue().getByRole("link", { name: /New export.*No linked work/ })).toBeTruthy();
  expect(queue().queryByText(/verified|Past outcome|Linked run failed/i)).toBeNull();
  expect(queue().getAllByRole("link")).toHaveLength(4);
  select(/^Completed/);
  expect(paths()).toEqual(["/runs/2"]);
});

test("evidence distinguishes proposals, holds and partial delivery even with multiple successful attempts", async () => {
  const link = { jobId: 1, jobName: "Repair", headline: null, status: "succeeded", batchId: null };
  vi.mocked(api.outcomes).mockResolvedValue([{
    id: 7, goal: "Release everywhere", success: "Each client updated", revision: "a", status: "open", history: [], itemIds: [1, 2, 3],
    items: [
      { ...link, itemId: 1, runId: 4, mode: "propose", needsApproval: true },
      { ...link, itemId: 2, runId: 2, heldByPi: true },
      { ...link, itemId: 3, runId: 3, partial: true },
    ],
  }]);
  view("/work?stage=attention");
  await screen.findByText("Release everywhere");
  expect(paths()).toEqual(["/outcomes?id=7"]);
  expect(queue().getByText(/Proposal ready · Needs approval · Held by Pi · Partly released/)).toBeTruthy();
  expect(queue().queryByRole("button")).toBeNull();
});

test("a failed source keeps advanced links; retry recovers to a genuine empty state", async () => {
  vi.mocked(api.assignments).mockRejectedValueOnce(new Error("Assignments offline"));
  view();
  expect((await screen.findByRole("alert")).textContent).toContain("Assignments offline");
  expect(screen.queryByText(/No work yet/)).toBeNull();
  for (const [name, href] of Object.entries({ "Needs you": "/inbox", Work: "/work", Outcomes: "/outcomes", Runs: "/runs", Sessions: "/sessions" })) {
    expect(screen.getByRole("link", { name }).getAttribute("href")).toBe(href);
  }
  select(/^Retry/);
  await screen.findByText(/No work yet/);
  expect(screen.getByRole("link", { name: "Ask Avery" }).getAttribute("href")).toBe("/");
});
