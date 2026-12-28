import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import type { FactoryMap } from "../../../../shared/factory";
import { api, type Job } from "@/lib/api";
import { factoryNetwork } from "@/lib/factory";
import { FactoryView } from "./FactoryView";

const jobs = ["Watch", "Implement", "Review", "Backup"].map((name, i) => ({
  id: i + 1, name, enabled: i !== 3, kind: i === 3 ? "command" : "agent", repoPath: i === 1 ? "/other" : "/main",
})) as Job[];
const data: FactoryMap = {
  evidence: [
    { from: 1, to: 2, kind: "finding", findingId: 20, sourceRunId: 81, targetRunId: 82 },
    { from: 2, to: 1, kind: "verified", findingId: 20, sourceRunId: 85, targetRunId: 90 },
    { from: 3, to: 1, kind: "reference", sourceRunId: 100, targetRunId: 101 },
  ],
  plans: [{ from: 1, to: 2, label: "Fix" }, { from: 3, to: 2, label: "Try again" }],
  truncated: false,
};

function show(map = data, items: Awaited<ReturnType<typeof api.items>> = [], url = "/factory") {
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);
  vi.spyOn(api, "items").mockResolvedValue(items);
  const load = vi.spyOn(api, "factory").mockResolvedValue(map);
  const save = vi.spyOn(api, "saveFactoryPlan").mockImplementation(async ({ from, to, label }) => {
    const plans = map.plans.filter(plan => from !== plan.from || to !== plan.to);
    if (label) plans.push({ from, to, label });
    load.mockResolvedValue({ ...map, plans });
    return { ok: true };
  });
  const ask = vi.fn();
  render(<MemoryRouter initialEntries={[url]}><Routes>
    <Route element={<Outlet context={{ data: [] }} />}><Route path="/factory" element={<FactoryView onAsk={ask} />} /></Route>
  </Routes></MemoryRouter>);
  return { save, ask, load };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const details = () => within(screen.getByRole("region", { name: "Factory details" }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

test("direct Factory links show the page title and keep the historical Finished alias", async () => {
  show(data, [], "/factory?stage=Outcomes");
  expect(screen.getByRole("heading", { level: 1, name: "Factory" })).toBeTruthy();
  await screen.findByRole("button", { name: /Finished/, pressed: true });
  expect(screen.queryByRole("link", { name: /Jobs/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Outcomes/ })).toBeNull();
  fireEvent.change(screen.getByLabelText("Work list"), { target: { value: "Release" } });
  expect(button(/^Release/).getAttribute("aria-pressed")).toBe("true");
});

test("held work is discoverable without presenting an approval the owner cannot start", async () => {
  const sample = [1, 2].map(id => ({
    id, state: "approval", latestWorkId: id, runs: [{ id, jobId: 1, payload: JSON.stringify({ title: `Order ${id}` }) }],
    latestHandoff: id === 2 ? { id: 3, returnedAt: null } : null,
  })) as unknown as Awaited<ReturnType<typeof api.items>>;
  show(data, sample);
  await screen.findByText("Approve or dismiss");
  expect(details().queryByText("Order 2")).toBeNull();
  expect(button(/Waiting for you.*1/)).toBeTruthy();
  click(/Held by Pi.*1/);
  expect(details().getByText("Order 2")).toBeTruthy();
  expect(details().queryByText("Approve or dismiss")).toBeNull();
});

test("one status per item; stages and repository filters scope the view and both Pi actions", async () => {
  const sample = [
    ["running", "change", 1], ["failed", "change", 1], ["failed", "release", 2],
    ["decision", "propose", 2], ["partial", "release", 1], ["closed", "change", 3],
  ].map(([state, mode, jobId], index) => {
    const id = index + 10;
    return { id, state, latestWorkId: id, runs: [{ id, jobId, mode, payload: JSON.stringify({ title: `Issue ${id}` }) }] };
  }) as Awaited<ReturnType<typeof api.items>>;
  const { ask } = show(data, sample);
  await screen.findByText("Investigate failures");
  expect(screen.queryByRole("group", { name: "Factory map" })).toBeNull();
  expect(details().getAllByRole("link").map(link => link.getAttribute("href"))).toEqual(["/runs/12", "/runs/11", "/runs/13"]);
  expect(button(/In progress.*1/)).toBeTruthy();
  expect(button(/Partly released.*1/)).toBeTruthy();
  expect(button(/Finished.*1/)).toBeTruthy();
  fireEvent.click(screen.getByText("By stage"));
  click(/^Release.*2/);
  expect(details().getAllByRole("link").map(link => link.getAttribute("href"))).toEqual(["/runs/12", "/runs/14"]);
  fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "2" } });
  expect(details().getByText("Issue 12")).toBeTruthy();
  expect(details().queryByText("Issue 14")).toBeNull();
  click("Ask Chief of Staff");
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("for run IDs 12."));
  const preview = vi.spyOn(api, "managePrompt").mockRejectedValue(new Error("Stop at preview"));
  click("Open in Pi");
  await waitFor(() => expect(preview).toHaveBeenCalledWith({ scope: "activity", runIds: [12], jobIds: undefined }));
});

test("directory search survives inspecting a job; back restores focus without starting work", async () => {
  const { ask, save } = show();
  fireEvent.click(await screen.findByRole("button", { name: /Jobs & flows/ }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "watch" } });
  expect(screen.queryByRole("button", { name: /Backup/ })).toBeNull();
  expect(screen.getByRole("link", { name: "Instructions for Watch" }).getAttribute("href")).toBe("/jobs/1?view=flow");
  click(/^Watch/);
  expect(details().getByText("View job")).toBeTruthy();
  click("Back to jobs");
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("watch");
  expect(document.activeElement).toBe(button(/^Watch/));
  expect(ask).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

test("a single receiving watch gets a plain-language explanation and one row per source", async () => {
  show({ ...data, evidence: [
    { from: 1, to: 2, kind: "reference", sourceRunId: 7, targetRunId: 9 },
    { from: 3, to: 2, kind: "reference", sourceRunId: 8, targetRunId: 10 },
  ], plans: [] });
  fireEvent.click(await screen.findByRole("button", { name: /Connections/ }));
  expect(details().getByText(/referenced failures from 2 jobs/).textContent).toContain("Implement");
  click(/^Review to Implement/);
  expect(screen.getByRole("region", { name: "Connection details" })).toBe(document.activeElement);
  expect(details().queryByText("#7")).toBeNull();
  expect(details().getByText("#10")).toBeTruthy();
  click(/^Review to Implement/);
  expect(screen.queryByRole("region", { name: "Connection details" })).toBeNull();
});

test("a branching cycle preserves each directed pair once and keeps both its plan and evidence", () => {
  const network = factoryNetwork(data, new Map(jobs.map(job => [job.id, job])), jobs);
  expect([...network.keys()].sort()).toEqual(["1:2", "2:1", "3:1", "3:2"]);
  expect(network.get("1:2")?.plan?.label).toBe("Fix");
  expect(network.get("1:2")?.evidence).toHaveLength(1);
  expect(network.get("2:1")?.plan).toBeUndefined();
});

test("selecting a cross-repo connection scopes the actions to that direction, not its reverse", async () => {
  const { ask } = show();
  fireEvent.click(await screen.findByRole("button", { name: /Connections/ }));
  await screen.findByText("Try again");
  fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "2" } });
  expect(screen.queryByRole("button", { name: /Review to Watch/ })).toBeNull();
  click(/^Watch to Implement/);
  expect(details().getByText(/both repositories/)).toBeTruthy();
  expect(details().getByText("#81").getAttribute("href")).toBe("/runs/81");
  expect(details().queryByText("#90")).toBeNull();
  click("Ask Chief of Staff");
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("job #1 to job #2 for run IDs 81, 82"));
  click(/^Implement to Watch/);
  expect(details().getByText(/verified finding/)).toBeTruthy();
  const preview = vi.spyOn(api, "managePrompt").mockRejectedValue(new Error("Stopped at preview"));
  click("Open in Pi");
  await waitFor(() => expect(preview).toHaveBeenCalledWith(expect.objectContaining({ jobIds: [2, 1], runIds: [85, 90] })));
});

test("a canceled or conflicting edit never overwrites a plan; removal leaves the evidence", async () => {
  const { save } = show();
  fireEvent.click(await screen.findByRole("button", { name: /Connections/ }));
  await screen.findByText("Try again");
  click(/^Watch to Implement/);
  click("Edit plan");
  fireEvent.change(screen.getByLabelText("Label"), { target: { value: "Revised" } });
  save.mockRejectedValueOnce(new Error("Connection changed"));
  click("Save plan");
  await screen.findByText("Connection changed");
  expect(screen.getByDisplayValue("Revised")).toBeTruthy();
  expect(save).toHaveBeenCalledWith({ from: 1, to: 2, expectedLabel: "Fix", label: "Revised" });
  click("Cancel");
  click("Edit plan");
  click("Remove plan");
  click("Keep plan");
  expect(save).toHaveBeenCalledTimes(1);
  click("Remove plan");
  click("Confirm removal");
  await screen.findByText("Plan removed.");
  await waitFor(() => expect(screen.queryByText("Fix")).toBeNull());
  click(/^Watch to Implement/);
  expect(details().getByText("#82")).toBeTruthy();
});

test("an empty map can start from a paused command, with job-only scope and no self links", async () => {
  const { ask, save } = show({ plans: [], evidence: [], truncated: false });
  fireEvent.click(await screen.findByRole("button", { name: /Jobs & flows/ }));
  click(/Backup.*Paused/);
  click("Ask Chief of Staff");
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("Factory job #4."));
  click("Plan a connection");
  fireEvent.change(screen.getByLabelText("Label"), { target: { value: " Review backup " } });
  fireEvent.change(screen.getByLabelText("To"), { target: { value: "4" } });
  expect((button("Save plan") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("To"), { target: { value: "3" } });
  click("Save plan");
  await screen.findByText("Plan saved.");
  expect(save).toHaveBeenCalledWith({ from: 4, to: 3, label: "Review backup", expectedLabel: null });
  await screen.findByRole("region", { name: "Connection details" });
  expect(details().getAllByText("Review backup").length).toBeGreaterThan(0);
  click("Ask Chief of Staff");
  expect(ask).toHaveBeenLastCalledWith(expect.stringContaining("connection from job #4 to job #3."));
  const preview = vi.spyOn(api, "managePrompt").mockRejectedValue(new Error("Stopped at preview"));
  click("Open in Pi");
  await waitFor(() => expect(preview).toHaveBeenCalledWith({ scope: "jobs", jobIds: [4, 3], runIds: undefined }));
});
