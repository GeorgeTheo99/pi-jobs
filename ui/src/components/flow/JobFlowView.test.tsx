import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { parseJobFlow } from "../../../../shared/job-flow";
import { flowUsage } from "../../../../shared/flow-usage";
import { ApiError, api, type Job, type Run } from "@/lib/api";
import { JobPage } from "@/pages/JobPage";
import { splitFlowProposal } from "@/lib/flowProposal";
import { FlowProposalPreview } from "./FlowProposalPreview";
import { WorkspacePage } from "@/pages/WorkspacePage";
import { JobsPage } from "@/pages/JobsPage";

const flow = parseJobFlow({ steps: [
  { id: "fix", label: "Fix", next: [{ to: "test" }] },
  { id: "test", label: "Test", instruction: "Test the original report.", next: [
    { to: "fix", when: "still broken" }, { to: "report", when: "fixed" },
  ] },
  { id: "report", label: "Report" },
] })!;
const job = { id: 1, name: "Triage", kind: "agent", repoPath: "/studio", enabled: true, prompt: "Fix bugs", agent: null,
  checkCommand: "npm test", webhookToken: null, updatedAt: "revision1", flow } as Job;
const example = { path: ["fix", "test", "fix", "test", "report"], note: "Needed another attempt." };
const run = { id: 3, jobId: 1, status: "succeeded", mode: "change", checkStatus: "passed", structuredResult: { flowReport: example }, flowSnapshot: flow } as Run;

function show(query = "view=flow", overrides: Partial<Job> = {}, proposedAt?: string) {
  const current = { ...job, ...overrides };
  vi.spyOn(api, "job").mockResolvedValue(current);
  vi.spyOn(api, "jobs").mockResolvedValue([current]);
  vi.spyOn(api, "items").mockResolvedValue([]);
  vi.spyOn(api, "settings").mockResolvedValue({ agents: {} } as Awaited<ReturnType<typeof api.settings>>);
  vi.spyOn(api, "workspace").mockResolvedValue({ findings: [], reports: [] } as unknown as Awaited<ReturnType<typeof api.workspace>>);
  vi.spyOn(api, "jobFlow").mockResolvedValue({
    jobId: 1, updatedAt: "revision1", sampled: 3, flow, usage: flowUsage(flow, [example, { path: ["fix", "report"] }]),
    runs: [3, 2, 1].map((id) => ({ id, current: true, status: "succeeded", reported: id !== 1, finishedAt: "2026-01-01" })),
  });
  vi.spyOn(api, "run").mockResolvedValue(run);
  const patch = vi.spyOn(api, "patchJob").mockImplementation(async (_id, changes) => ({ ...current, ...changes, updatedAt: "revision2" } as Job));
  const draft = { jobId: 1, updatedAt: proposedAt ?? "", flow };
  render(<MemoryRouter initialEntries={[proposedAt ? "/" : `/jobs/1?${query}`]}><Routes>
    <Route path="/" element={<FlowProposalPreview draft={draft} />} />
    <Route path="/jobs/:id" element={<JobPage />} />
  </Routes></MemoryRouter>);
  return patch;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const chart = () => within(screen.getByRole("group", { name: "Flow steps" }));

test("a guide shows all fork conditions, return paths and shared destinations without duplicating steps", async () => {
  const branching = parseJobFlow({ steps: [
    { id: "start", label: "Triage", next: [
      { to: "repair", when: "the cause is known" }, { to: "repeat", when: "evidence is missing" },
      { to: "finish", when: "this was fixed earlier" },
    ] },
    { id: "repair", label: "Repair", next: [{ to: "finish" }] },
    { id: "repeat", label: "Reassess", next: [
      { to: "start", when: "a reply arrives" }, { to: "repeat", when: "still waiting" }, { to: "finish", when: "blocked" },
    ] },
    { id: "finish", label: "Finish", instruction: "Report what changed." },
  ] })!;
  show("view=flow", { flow: branching });
  await screen.findByText("Edit flow");
  for (const step of branching.steps) {
    expect(chart().getAllByRole("button", { name: step.label })).toHaveLength(1);
    for (const path of step.next) if (path.when) expect(chart().getByText(`If ${path.when}`)).toBeTruthy();
  }
  expect(chart().getByRole("button", { name: "Repeat Reassess" })).toBeTruthy();
  expect(chart().getByRole("button", { name: "Return to Triage" })).toBeTruthy();
  fireEvent.click(chart().getAllByRole("button", { name: "Go to Finish" })[0]);
  expect(chart().getByRole("button", { name: "Finish" }).getAttribute("aria-pressed")).toBe("true");
  expect(chart().getByText("Report what changed.")).toBeTruthy();
});

test("the timeline compares each visit with the next step, not a combined tally", async () => {
  show("view=flow&run=3");
  await screen.findByText("Agent-reported path");
  const visits = screen.getAllByRole("listitem");
  expect(visits.map(visit => within(visit).getByRole("button").getAttribute("aria-label"))).toEqual([
    "Visit 1: Fix", "Visit 2: Test", "Visit 3: Fix, time 2 at this step", "Visit 4: Test, time 2 at this step", "Visit 5: Report",
  ]);
  const secondTest = within(visits[3]).getByRole("button");
  fireEvent.click(secondTest);
  expect(secondTest.getAttribute("aria-expanded")).toBe("true");
  expect(within(visits[3]).getByText("Next in the guide")).toBeTruthy();
  expect(within(visits[1]).queryByText("Next in the guide")).toBeNull();
  expect(screen.queryByText(/Reported detour/)).toBeNull();
});

test("a late start, detour and early stop are explicit; old snapshots cannot modify the current guide", async () => {
  const patch = show("view=flow&run=3");
  vi.mocked(api.run).mockResolvedValue({
    ...run, flowSnapshot: { steps: flow.steps.map(s => ({ ...s, instruction: "Previous rules" })) },
    structuredResult: { flowReport: { path: ["test", "report", "test"] } },
  } as Run);
  await screen.findByText("Agent-reported path");
  fireEvent.click(screen.getByRole("button", { name: "First difference at visit 1" }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Visit 1: Test" }));
  expect(screen.getByText(/Started here instead of Fix/)).toBeTruthy();
  expect(screen.getByText(/Reported detour → Test/)).toBeTruthy();
  expect(screen.getByText(/ended before the next step/)).toBeTruthy();
  expect(screen.queryByText("Add to guide draft")).toBeNull();
  expect(patch).not.toHaveBeenCalled();
});

test("without a guide, job settings and the written brief remain visible", async () => {
  show("view=flow", { flow: null, watchCommand: "true", approveRuns: true, proposeBeforeApproval: true,
    releaseInstructions: "Release", autoRelease: false, verifyCommand: "true" });
  vi.mocked(api.jobFlow).mockResolvedValue({ jobId: 1, flow: null, updatedAt: "revision1", sampled: 0, runs: [], usage: null });
  await screen.findByText("Create flow");
  expect(screen.getByText("Fix bugs").closest("details")?.open).toBe(true);
  expect(screen.getAllByRole("listitem").map(el => el.textContent)).toEqual([
    "Watch item", "Read-only proposal", "Your approval", "Agent work", "Checks", "Release approval", "Verification",
  ]);
  expect(screen.queryByRole("group", { name: "Flow steps" })).toBeNull();
});

test("the editor keeps the chosen step, inserts on the selected branch and patches only the reviewed flow", async () => {
  const patch = show();
  await screen.findByText("Edit flow");
  fireEvent.click(chart().getByRole("button", { name: "Test" }));
  fireEvent.click(screen.getByText("Edit flow"));
  expect((screen.getByLabelText("Step name") as HTMLInputElement).value).toBe("Test");
  fireEvent.click(screen.getByRole("button", { name: "Insert step on path 1" }));
  fireEvent.change(screen.getByLabelText("Step name"), { target: { value: "Reassess" } });
  fireEvent.change(screen.getByLabelText("Instruction"), { target: { value: "Inspect the new evidence." } });
  fireEvent.click(screen.getByText("Preview agent guidance"));
  expect(screen.getByText(/Reassess: Inspect the new evidence/)).toBeTruthy();
  expect(patch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Save flow"));
  await screen.findByText("Changes saved.");
  expect(patch.mock.calls[0]).toEqual([1, { expectedUpdatedAt: "revision1", flow: { steps: [
    flow.steps[0], { ...flow.steps[1], next: [{ to: "step4", when: "still broken" }, { to: "report", when: "fixed" }] },
    { id: "step4", label: "Reassess", instruction: "Inspect the new evidence.", next: [{ to: "fix", when: "" }] }, flow.steps[2],
  ] } }]);
});

test("a new branch has an explicit destination and conditions; clearing a flow is staged", async () => {
  const patch = show();
  fireEvent.click(await screen.findByText("Edit flow"));
  fireEvent.click(screen.getByText("Add path"));
  expect((screen.getByText("Save flow") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("New path to"), { target: { value: "report" } });
  expect((screen.getByText("Save flow") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Condition 1"), { target: { value: "fixed" } });
  fireEvent.change(screen.getByLabelText("Condition 2"), { target: { value: "cannot reproduce" } });
  expect((screen.getByText("Save flow") as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByText("Clear flow"));
  expect(patch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Remove flow" }));
  await screen.findByText("Changes saved.");
  expect(patch).toHaveBeenCalledWith(1, { flow: null, expectedUpdatedAt: "revision1" });
});

test("the flow-only editor explains failures in settings outside the editor and retains the draft", async () => {
  const patch = show();
  fireEvent.click(await screen.findByText("Edit flow"));
  fireEvent.change(screen.getByLabelText("Step name"), { target: { value: "Reproduce" } });
  patch.mockRejectedValueOnce(new ApiError(400, "Fix the highlighted fields", { repoPath: "Not a git repository" }));
  fireEvent.click(screen.getByText("Save flow"));
  expect((await screen.findByRole("alert")).textContent).toContain("Not a git repository");
  expect((screen.getByLabelText("Step name") as HTMLInputElement).value).toBe("Reproduce");
});

test("creating a loop, canceling and failed saves never silently replace a draft", async () => {
  const patch = show("view=flow", { flow: null });
  vi.stubGlobal("confirm", () => true);
  fireEvent.click(await screen.findByText("Create flow"));
  fireEvent.click(screen.getByText("Use repair loop"));
  fireEvent.click(screen.getByText("Cancel editing"));
  expect(patch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Create flow"));
  fireEvent.click(screen.getByText("Use repair loop"));
  patch.mockRejectedValueOnce(new Error("Job changed elsewhere"));
  fireEvent.click(screen.getByText("Save flow"));
  await screen.findByText("Job changed elsewhere");
  expect(screen.getByDisplayValue("still broken")).toBeTruthy();
  expect(screen.getByText("Cancel editing")).toBeTruthy();
});

test("aggregate counts reports, not guesses; actual displays repeated visits and independent checks", async () => {
  show("view=flow&mode=aggregate");
  await screen.findByText("2 reported paths");
  expect(screen.getByText(/1 finished without a report/)).toBeTruthy();
  expect(screen.getByText("Reported detour")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Single run" }));
  await screen.findByText("Agent-reported path");
  expect(screen.getByText("Needed another attempt.")).toBeTruthy();
  expect(screen.getByText("Checks passed")).toBeTruthy();
  expect(screen.getAllByText("Visit 2")).toHaveLength(2);
  expect(screen.getByRole("combobox", { name: "Run to inspect" })).toBeTruthy();
  expect(screen.queryByText("Edit flow")).toBeNull();
});

test("a detour can seed an unsaved branch without turning its note into instructions", async () => {
  const patch = show("view=flow&mode=aggregate");
  fireEvent.click(await screen.findByText("Add to guide draft"));
  expect((screen.getByLabelText("Step name") as HTMLInputElement).value).toBe("Fix");
  expect(screen.getByRole("status").textContent).toContain("Condition");
  expect((screen.getByLabelText("Instruction") as HTMLTextAreaElement).value).toBe("");
  fireEvent.change(screen.getByLabelText("Condition 1"), { target: { value: "ready" } });
  fireEvent.change(screen.getByLabelText("Condition 2"), { target: { value: "not needed" } });
  expect(patch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save flow" }));
  await screen.findByText("Changes saved.");
  expect(patch.mock.calls[0][1].flow?.steps[0].next).toEqual([{ to: "test", when: "ready" }, { to: "report", when: "not needed" }]);
});

test("an old version with no agent report never highlights an observed path", async () => {
  show("view=flow&run=3", { flow: null });
  vi.mocked(api.run).mockResolvedValue({ ...run, structuredResult: null });
  await screen.findByText(/No path reported/);
  expect(screen.getByText(/earlier flow/)).toBeTruthy();
  expect(screen.queryByText("Agent-reported path")).toBeNull();
  expect(screen.queryByText(/visits/)).toBeNull();
});

test("only a complete, bounded flow proposal is previewed and reviewing does not save", async () => {
  const data = { jobId: 1, updatedAt: "revision1", flow };
  const fenced = (value: unknown) => "My suggestion.\n\n```pi-jobs-flow\n" + JSON.stringify(value) + "\n```";
  expect(splitFlowProposal(fenced(data))).toEqual({ message: "My suggestion.", draft: data });
  expect(splitFlowProposal(fenced(data) + " plus something else")).toBeNull();
  expect(splitFlowProposal(fenced({ ...data, autoRelease: true }))).toBeNull();
  expect(splitFlowProposal(fenced({ ...data, flow: { steps: [] } }))).toBeNull();
  const patch = show("view=flow", { flow: null }, "revision1");
  fireEvent.click(screen.getByText("Review in job"));
  await screen.findByText("Review proposed flow");
  expect(patch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Save flow"));
  await screen.findByText("Changes saved.");
  expect(patch).toHaveBeenCalledWith(1, { flow, expectedUpdatedAt: "revision1" });
});

test("a proposal for an older job cannot be saved over new settings", async () => {
  const patch = show("view=flow", { flow: null }, "old-revision");
  fireEvent.click(screen.getByText("Review in job"));
  expect((await screen.findByRole("alert")).textContent).toContain("changed elsewhere");
  expect((screen.getByText("Save flow") as HTMLButtonElement).disabled).toBe(true);
  expect(patch).not.toHaveBeenCalled();
});

test("factory counts use server item states and findings; repository selection scopes the list", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([job, { ...job, id: 2, name: "Elsewhere", repoPath: "/different", flow: null }]);
  vi.spyOn(api, "items").mockResolvedValue([{ id: 3, state: "review", runs: [run], latestWorkId: 3 }] as Awaited<ReturnType<typeof api.items>>);
  vi.spyOn(api, "factory").mockResolvedValue({ plans: [], evidence: [], truncated: false });
  const finding = { title: "Recurring failure", jobId: 2, id: 11, lastRunId: 4 };
  render(<MemoryRouter initialEntries={["/jobs?view=factory"]}><Routes>
    <Route element={<Outlet context={{ data: [finding] }} />}><Route path="/jobs" element={<JobsPage />} /><Route path="/factory" element={<WorkspacePage />} /></Route>
  </Routes></MemoryRouter>);
  await screen.findByText("Recurring failure");
  expect(screen.getByRole("button", { name: /Waiting for you.*2/ })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "1" } });
  expect(screen.queryByText("Recurring failure")).toBeNull();
  expect(screen.getByRole("button", { name: /Waiting for you.*1/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Review.*1/ }));
  expect(screen.getByText(/Ready to review/)).toBeTruthy();
});
