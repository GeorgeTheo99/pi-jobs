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

function show(map = data) {
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);
  vi.spyOn(api, "items").mockResolvedValue([]);
  const load = vi.spyOn(api, "factory").mockResolvedValue(map);
  const save = vi.spyOn(api, "saveFactoryPlan").mockImplementation(async ({ from, to, label }) => {
    const plans = map.plans.filter(plan => from !== plan.from || to !== plan.to);
    if (label) plans.push({ from, to, label });
    load.mockResolvedValue({ ...map, plans });
    return { ok: true };
  });
  const ask = vi.fn();
  render(<MemoryRouter initialEntries={["/?view=factory"]}><Routes>
    <Route element={<Outlet context={{ data: [] }} />}><Route path="/" element={<FactoryView embedded onAsk={ask} />} /></Route>
  </Routes></MemoryRouter>);
  return { save, ask, load };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const details = () => within(screen.getByRole("region", { name: "Factory details" }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

test("a branching cycle draws each directed route once; disconnected jobs stay available", () => {
  const network = factoryNetwork(data, new Map(jobs.map(job => [job.id, job])), jobs);
  expect(network.groups).toHaveLength(1);
  expect(network.groups.flat(1).flatMap(fan => fan.branches.flatMap(branch => branch.edges.map(e => e.key))).sort()).toEqual(["1:2", "2:1", "3:1", "3:2"]);
  expect(network.standalone).toEqual([jobs[3]]);
});

test("selecting a cross-repo connection scopes the actions to that direction, not its reverse", async () => {
  const { ask } = show();
  await screen.findByText("Try again");
  fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "2" } });
  expect(screen.queryByRole("button", { name: /Review to Watch/ })).toBeNull();
  click(/^Watch to Implement/);
  expect(details().getByText(/both repositories/)).toBeTruthy();
  expect(details().getByText("#81").getAttribute("href")).toBe("/runs/81");
  expect(details().queryByText("#90")).toBeNull();
  click("Ask Manager");
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("job #1 to job #2 for run IDs 81, 82"));
  click(/^Implement to Watch/);
  expect(details().getByText(/verified finding/)).toBeTruthy();
  const preview = vi.spyOn(api, "managePrompt").mockRejectedValue(new Error("Stopped at preview"));
  click("Open in Pi");
  await waitFor(() => expect(preview).toHaveBeenCalledWith(expect.objectContaining({ jobIds: [2, 1], runIds: [85, 90] })));
});

test("a canceled or conflicting edit never overwrites a plan; removal leaves the evidence", async () => {
  const { save } = show();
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
  await screen.findByText("Backup");
  click(/Backup.*Paused/);
  click("Ask Manager");
  expect(ask).toHaveBeenCalledWith(expect.stringContaining("Factory job #4."));
  click("Plan a connection");
  fireEvent.change(screen.getByLabelText("Label"), { target: { value: " Review backup " } });
  fireEvent.change(screen.getByLabelText("To"), { target: { value: "4" } });
  expect((button("Save plan") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("To"), { target: { value: "3" } });
  click("Save plan");
  await screen.findByText("Plan saved.");
  expect(save).toHaveBeenCalledWith({ from: 4, to: 3, label: "Review backup", expectedLabel: null });
  await details().findByText("Review backup");
  click("Ask Manager");
  expect(ask).toHaveBeenLastCalledWith(expect.stringContaining("connection from job #4 to job #3."));
  const preview = vi.spyOn(api, "managePrompt").mockRejectedValue(new Error("Stopped at preview"));
  click("Open in Pi");
  await waitFor(() => expect(preview).toHaveBeenCalledWith({ scope: "jobs", jobIds: [4, 3], runIds: undefined }));
});
