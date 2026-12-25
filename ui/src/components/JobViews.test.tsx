import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { api, type ReportDetail, type Workspace } from "@/lib/api";
import { JobPage } from "@/pages/JobPage";

const job = { id: 1, name: "Studio checks", kind: "command", enabled: true, repoPath: "/repo", command: "check", schedule: null,
  autoRelease: false, webhookToken: null, agent: null, retries: 0, timeoutMinutes: 30 };
const base = "/api/jobs/1/workspace";
const shot = "shots/touch & zoom #1.png";
const check = { feature: "Canvas", screen: "Preview", action: "Zoom", plane: "tablet", role: "owner", scenario: "Pinch" };
const report: ReportDetail = {
  jobId: 1, runId: 22, title: "Preview checks", outcome: "issues", createdAt: "2026-12-12T09:00:00Z", artifactCount: 1, coverageCount: 2,
  markdown: "# Test notes\n\n<script>not markup</script>", artifacts: [shot], coverage: [
    { ...check, status: "failed", reason: "Scale unchanged", evidence: [shot] },
    { ...check, action: "Rotate", status: "passed", reason: "", evidence: [] },
  ],
};

function serve(overrides: Partial<Workspace> = {}) {
  const workspace: Workspace = {
    revision: "r1", enabled: true, archived: false, memory: true, projectMemory: "none", projectSections: [],
    memoryText: "Only durable facts", specification: "Cover the canvas", notepad: "For my eyes only", reports: [report], findings: [], ...overrides,
  };
  const writes: { path: string; body: unknown }[] = [];
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  vi.stubGlobal("localStorage", { getItem: () => "fixture" });
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (init.method !== "GET") writes.push({ path: pathname + search, body });
    if (init.method === "DELETE") return search ? Response.json({ ok: true }) : Response.json({ error: "Workspace must be deleted explicitly" }, { status: 409 });
    if (pathname === "/api/jobs") return Response.json([job]);
    if (pathname === "/api/jobs/1") return Response.json(job);
    if (pathname === "/api/items") return Response.json([]);
    if (pathname === "/api/settings") return Response.json({ agents: {} });
    if (pathname === base) return Response.json({ ...workspace, ...body });
    if (pathname === `${base}/reports/22`) return Response.json(report);
    if (pathname === `${base}/reports/22/artifact`) return new Response("png", { headers: { "content-type": "image/png" } });
    if (pathname === `${base}/run`) return Response.json({ id: 44 });
    if (pathname === `${base}/archive`) return Response.json({ ...workspace, archived: true, enabled: false });
    if (pathname === `${base}/clone`) return Response.json({ id: 8 });
    if (pathname === `${base}/findings/2`) return Response.json({ ok: true });
    return Response.json({ error: "Not found" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  return { writes, fetch, confirm };
}

function openJob(view = "workspace") {
  render(<MemoryRouter initialEntries={[`/jobs/1?view=${view}`]}><Routes>
    <Route path="/jobs/:id" element={<JobPage />} />
    <Route path="/jobs" element={<p>Job list</p>} />
    <Route path="/runs/44" element={<p>Fresh run</p>} />
    <Route path="/jobs/8" element={<p>Cloned job</p>} />
  </Routes></MemoryRouter>);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("keeps task history and hides absent report views; only explicitly saved owner edits cross the revision boundary", async () => {
  const { writes, confirm } = serve({ reports: [] });
  openJob("overview");
  await screen.findByText("Task history");
  fireEvent.click(screen.getByText("History"));
  expect(screen.getByText("History").getAttribute("aria-current")).toBe("page");
  expect(screen.queryByLabelText("Job overview")).toBeNull();
  fireEvent.click(screen.getByText("Workspace"));
  fireEvent.click(await screen.findByLabelText("Use job memory"));
  expect(screen.queryByText("Reports")).toBeNull();
  expect(screen.queryByText("Coverage")).toBeNull();
  expect(screen.queryByDisplayValue("For my eyes only")).toBeNull();
  expect(screen.getByText("Only durable facts").tagName).toBe("PRE");
  fireEvent.change(screen.getByLabelText("Project memory access"), { target: { value: "sections" } });
  fireEvent.change(screen.getByLabelText("Section headings"), { target: { value: "UI\n Testing " } });
  fireEvent.change(screen.getByLabelText("Specification"), { target: { value: "Cover all screens" } });
  fireEvent.click(screen.getByText("Overview"));
  fireEvent.click(screen.getByText("Workspace"));
  fireEvent.click(screen.getByText("Save workspace"));
  expect(writes).toHaveLength(0);
  confirm.mockReturnValue(true);
  await waitFor(() => expect((screen.getByText("Save workspace") as HTMLButtonElement).matches(":disabled")).toBe(false));
  fireEvent.click(screen.getByText("Save workspace"));
  await screen.findByText("Workspace saved.");
  expect(writes).toEqual([{ path: base, body: { revision: "r1", memory: false, specification: "Cover all screens", projectMemory: "sections", projectSections: ["UI", "Testing"] } }]);
  fireEvent.click(screen.getByText("Open private notepad"));
  fireEvent.change(screen.getByLabelText("Private notepad"), { target: { value: "Private edit" } });
  fireEvent.click(screen.getByText("Save workspace"));
  await screen.findByText("Workspace saved.");
  expect(writes[1]?.body).toEqual({ revision: "r1", notepad: "Private edit" });
});

test("coverage filters to a specific check and fetches only its selected screenshot with authentication", async () => {
  const { fetch } = serve();
  const revoke = vi.fn();
  const urls = class extends URL {
    static createObjectURL = () => "blob:fixture";
    static revokeObjectURL = revoke;
  };
  vi.stubGlobal("URL", urls);
  openJob("reports");
  expect(await screen.findByText("<script>not markup</script>")).toBeTruthy();
  expect(screen.getByText(/Coverage incomplete/)).toBeTruthy();
  fireEvent.click(screen.getByText("Coverage (2)"));
  fireEvent.change(screen.getByLabelText("Coverage status"), { target: { value: "failed" } });
  expect(screen.queryByText(/Preview \/ Rotate/)).toBeNull();
  fireEvent.click(screen.getByText(/Preview \/ Zoom/));
  expect(screen.getByText("Scale unchanged")).toBeTruthy();
  const artifact = () => fetch.mock.calls.find(([url]) => url.includes("/artifact?"));
  expect(artifact()).toBeUndefined();
  fireEvent.change(screen.getByLabelText("Evidence file"), { target: { value: "0" } });
  expect((await screen.findByAltText(shot)).getAttribute("src")).toBe("blob:fixture");
  expect(artifact()?.[0]).toMatch(new RegExp(`/reports/22/artifact\\?name=${encodeURIComponent(shot)}$`));
  expect(artifact()?.[1].headers).toEqual({ authorization: "Bearer fixture" });
  fireEvent.change(screen.getByLabelText("Search coverage"), { target: { value: "missing" } });
  expect(screen.getByText(/No checks match/)).toBeTruthy();
  expect(revoke).toHaveBeenCalledWith("blob:fixture");
});

test("linking requires an existing manually released item and separate approval, and never starts work", async () => {
  const { writes, confirm } = serve({ findings: [{ id: 2, jobId: 1, title: "Unexpected scale", detail: "", key: "canvas.zoom", status: "open",
    firstRunId: 22, lastRunId: 22, count: 1, itemId: null, reason: "", evidence: [] }] });
  vi.spyOn(api, "item").mockResolvedValue({ id: 6, jobId: 5 } as Awaited<ReturnType<typeof api.item>>);
  const lookup = vi.spyOn(api, "job").mockResolvedValue({ ...job, id: 1 } as Awaited<ReturnType<typeof api.job>>);
  openJob();
  fireEvent.click(await screen.findByText("Unexpected scale"));
  fireEvent.change(screen.getByLabelText("Decision for finding #2"), { target: { value: "link" } });
  fireEvent.change(screen.getByLabelText("Work item number"), { target: { value: "6" } });
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Fix together" } });
  const link = screen.getByRole("button", { name: "Link a work item" });
  lookup.mockResolvedValueOnce({ ...job, id: 5, autoRelease: true } as Awaited<ReturnType<typeof api.job>>);
  fireEvent.click(link);
  await screen.findByText(/requires manual release/);
  expect(writes).toHaveLength(0);
  confirm.mockReturnValue(true);
  fireEvent.click(link);
  await waitFor(() => expect(writes).toEqual([{ path: `${base}/findings/2`, body: { action: "link", reason: "Fix together", targetId: 6, lastRunId: 22 } }]));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("item #6"));
});

test("a finding drafts its own task for a job that can take it, and sends the edited text", async () => {
  const { writes, confirm } = serve({ findings: [{ id: 2, jobId: 1, title: "Unexpected scale", detail: "Await the resize", key: "canvas.zoom", status: "open",
    firstRunId: 22, lastRunId: 22, count: 1, itemId: null, reason: "", evidence: [] }] });
  const target = { ...job, id: 5, name: "Improvements", kind: "agent", approveRuns: true, pushBranch: false, updatedAt: "v1" };
  vi.spyOn(api, "jobs").mockResolvedValue([job, target, { ...target, id: 6, name: "Pushes", pushBranch: true }, { ...target, id: 7, name: "Ships", autoRelease: true }] as Awaited<ReturnType<typeof api.jobs>>);
  openJob();
  fireEvent.click(await screen.findByText("Unexpected scale"));
  vi.spyOn(api, "job").mockResolvedValue(target as Awaited<ReturnType<typeof api.job>>);
  const decision = screen.getByLabelText("Decision for finding #2");
  fireEvent.change(decision, { target: { value: "prepare" } });
  await screen.findByRole("option", { name: "Improvements" });
  expect(screen.queryByRole("option", { name: "Pushes" })).toBeNull();
  expect(screen.queryByRole("option", { name: "Ships" })).toBeNull();
  const task = () => screen.getByLabelText<HTMLTextAreaElement>("Task description");
  expect(task().value).toBe("Unexpected scale\n\nAwait the resize");
  fireEvent.change(decision, { target: { value: "dismiss" } });
  expect(screen.getByLabelText<HTMLInputElement>("Reason").value).toBe("");
  fireEvent.change(decision, { target: { value: "prepare" } });
  fireEvent.change(await screen.findByLabelText("Job"), { target: { value: "5" } });
  fireEvent.change(task(), { target: { value: "Await the resize in tests" } });
  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByRole("button", { name: "Prepare a task for approval" }));
  await waitFor(() => expect(writes).toEqual([{ path: `${base}/findings/2`,
    body: { action: "prepare", reason: "Await the resize in tests", lastRunId: 22, targetId: 5, targetRevision: "v1" } }]));
});

test("one-shot bypass uses the dedicated endpoint without changing workspace settings", async () => {
  const { writes, confirm } = serve();
  confirm.mockReturnValue(true);
  openJob();
  fireEvent.click(await screen.findByText("Run once without memory"));
  await screen.findByText("Fresh run");
  expect(writes).toEqual([{ path: `${base}/run`, body: { withoutMemory: true } }]);
});

test("archives and clones a named job using the saved revision", async () => {
  const { writes, confirm } = serve();
  confirm.mockReturnValue(true);
  openJob();
  fireEvent.click(await screen.findByText("Export, clone or archive"));
  fireEvent.click(screen.getByText("Archive workspace"));
  await screen.findByText("Archived workspace");
  fireEvent.change(screen.getByLabelText("New job name"), { target: { value: "Studio copy" } });
  fireEvent.click(screen.getByText("Clone job"));
  await screen.findByText("Cloned job");
  expect(writes).toEqual([{ path: `${base}/archive`, body: { revision: "r1" } }, { path: `${base}/clone`, body: { revision: "r1", name: "Studio copy" } }]);
});

test("deleting a workspace requires a separate explicit warning and acknowledgement", async () => {
  const { writes, confirm } = serve();
  confirm.mockReturnValueOnce(true).mockReturnValueOnce(false);
  openJob();
  fireEvent.click(await screen.findByText("Edit job"));
  fireEvent.click(screen.getByText("Delete job"));
  await waitFor(() => expect(confirm).toHaveBeenLastCalledWith(expect.stringMatching(/workspace.*reports/)));
  expect(writes.map((w) => w.path)).toEqual(["/api/jobs/1"]);
  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByText("Delete job"));
  await screen.findByText("Job list");
  expect(writes.at(-1)?.path).toBe("/api/jobs/1?workspace=delete");
});
