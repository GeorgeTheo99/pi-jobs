import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { Layout } from "@/components/Layout";
import { api, type HandoffRecord, type ItemData, type Job, type Run } from "@/lib/api";
import { dateTime } from "@/lib/format";
import type { TeamConfig } from "../../../shared/team";
import { TeamPage } from "./TeamPage";

const config: TeamConfig = {
  schemaVersion: 1,
  products: [{ key: "orchard", name: "Orchard", brief: "" }, { key: "shed", name: "Shed", brief: "" }],
  profiles: [{ key: "ellis", name: "Ellis", launcher: "pi", remit: "Review changes", products: ["orchard", "shed"] }],
  jobs: [],
};
function show(team = config, jobs: Job[] = []) {
  vi.spyOn(api, "team").mockResolvedValue({ config: team, revision: "2" });
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);
  render(<MemoryRouter><TeamPage /></MemoryRouter>);
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function mockLaunchers() {
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi", agents: { pi: { command: "pi -p {prompt}" } }, maxConcurrent: 1,
    notifyCommand: null, publicUrl: null, desktopNotifyCommand: null, chatScratchDir: "",
    agentInfo: [{ id: "pi", label: "Pi", builtin: true, preset: null, executable: "pi", sessions: true }],
  });
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });
}

test("create the first agent without a project and distinguish assignment from no assignment", async () => {
  mockLaunchers();
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async config => ({
    config, changes: ["Assign investigation"], applied: false, revision: "preview",
  }));
  show({ schemaVersion: 1, profiles: [], products: [], jobs: [] }, [{ id: 3, name: "Investigate", kind: "agent", enabled: false } as Job]);
  fireEvent.click(await screen.findByRole("button", { name: "Add agent" }));
  expect(screen.queryByText("Projects (optional)")).toBeNull();
  for (const [label, value] of [["Name", "Ellis"], ["Key", "ellis"], ["Responsibilities", "Review changes"]]) {
    fireEvent.change(screen.getByLabelText(label!), { target: { value } });
  }
  fireEvent.click(screen.getByText(/Job assignments/));
  const select = screen.getByLabelText(/Investigate/) as HTMLSelectElement;
  expect(select.value).toBe("");
  fireEvent.change(select, { target: { value: ":general" } });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await screen.findByText("Assign investigation");
  expect(review.mock.calls[0]?.[0]).toMatchObject({
    profiles: [{ key: "ellis", products: [], permissions: { messages: "owner", approve: false, release: false } }], jobs: [{ jobId: 3, profile: "ellis", product: null }],
  });
});

test("editing a legacy agent grants nothing until the owner chooses and reviews permissions", async () => {
  mockLaunchers();
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async (config, _, revision) => ({
    config, changes: ["Edit agent Ellis"], applied: !!revision, revision: "preview",
  }));
  const team = { ...config, managerPeers: true, jobs: [{ jobId: 7, profile: "ellis", product: "shed" }] };
  show(team);
  fireEvent.click(await screen.findByLabelText("Edit Ellis"));
  const messages = screen.getByRole("combobox", { name: "Messages" }) as HTMLSelectElement;
  expect(messages.value).toBe("none");
  expect([...messages.options].map(o => o.text)).toEqual(["Me only", "Agents only", "Me and agents", "Neither"]);
  const approve = screen.getByRole("checkbox", { name: "Approve runs", checked: false });
  const release = screen.getByRole("checkbox", { name: "Release changes", checked: false });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  fireEvent.click(await screen.findByText("Back to edit"));
  expect(review.mock.calls[0]?.[0]).toEqual(team);
  fireEvent.change(messages, { target: { value: "both" } });
  fireEvent.click(approve);
  expect((release as HTMLInputElement).checked).toBe(false);
  fireEvent.click(approve);
  fireEvent.click(release);
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const save = await screen.findByText("Save changes");
  const expected = { ...team, profiles: [{ ...team.profiles[0], permissions: { messages: "both", approve: false, release: true } }] };
  expect(review).toHaveBeenLastCalledWith(expected, "2", undefined);
  fireEvent.click(save);
  await screen.findByLabelText("Edit Ellis");
  expect(review).toHaveBeenLastCalledWith(expected, "2", "preview");
});

test("the Chief of Staff is the first agent and a reviewed rename keeps its home link distinct", async () => {
  const team: TeamConfig = { ...config, managerPeers: true, profiles: [{ ...config.profiles[0]!, permissions: { messages: "owner", approve: false, release: false } }] };
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async (config, _, revision) => {
    if (revision) vi.mocked(api.team).mockResolvedValue({ config, revision: "3" });
    return { config, changes: ["Rename Chief of Staff to Ellis"], applied: !!revision, revision: "preview" };
  });
  show(team);
  const list = within(await screen.findByRole("list", { name: "Agents" }));
  expect(list.getAllByRole("heading")[0]?.textContent).toContain("Chief of Staff");
  fireEvent.click(list.getByRole("button", { name: "Edit Chief of Staff" }));
  expect(screen.getByRole("checkbox", { name: /Allow messages/, checked: true })).toBeTruthy();
  expect(screen.queryByLabelText("Approve runs")).toBeNull();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ellis" } });
  fireEvent.click(screen.getByText("Review changes"));
  await screen.findByText("Rename Chief of Staff to Ellis");
  const expected = { ...team, managerName: "Ellis" };
  expect(review).toHaveBeenCalledWith(expected, "2", undefined);
  fireEvent.click(screen.getByText("Save changes"));
  expect((await screen.findByRole("link", { name: "Ellis (ellis)" })).getAttribute("href")).toBe("/channels/ellis");
  expect(screen.getByRole("link", { name: "Ellis" }).getAttribute("href")).toBe("/");
  expect(review).toHaveBeenLastCalledWith(expected, "2", "preview");
});

test("only owner-enabled agents link to messages, and Chief of Staff peer access requires a separate review", async () => {
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async config => ({
    config, changes: ["Allow messages with Avery"], applied: false, revision: "preview",
  }));
  const team = { ...config, managerName: "Avery", profiles: (["owner", "both", "agents", "none"] as const).map(messages => ({
    ...config.profiles[0]!, key: messages, name: messages, permissions: { messages, approve: true, release: false },
  })) };
  show(team);
  expect((await screen.findByRole("link", { name: "owner" })).getAttribute("href")).toBe("/channels/owner");
  expect(screen.getByRole("link", { name: "both" }).getAttribute("href")).toBe("/channels/both");
  expect(screen.queryByRole("link", { name: /^(agents|none|Message)/ })).toBeNull();
  expect(screen.getAllByText("Open in Pi")).toHaveLength(4);
  fireEvent.click(screen.getByLabelText("Edit Avery"));
  fireEvent.click(screen.getByRole("checkbox", { name: /Allow messages/, checked: false }));
  fireEvent.click(screen.getByText("Review changes"));
  await screen.findByText("Allow messages with Avery");
  expect(review).toHaveBeenCalledWith({ ...team, managerPeers: true }, "2", undefined);
  fireEvent.click(screen.getByText("Cancel"));
  expect(review).toHaveBeenCalledTimes(1);
});

test("assignments show concurrent runs, latest completion and next trigger without resetting the topic on refresh", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(api, "managerAttention").mockResolvedValue({ name: "Chief of Staff", latest: 0, waiting: false,
    busy: true, heartbeat: true, autonomous: true, lastCheck: Date.parse("2026-12-01T09:58:00Z") });
  vi.spyOn(api, "channels").mockResolvedValue([]);
  vi.spyOn(api, "findings").mockResolvedValue([]);
  const team = { ...config, jobs: [1, 2, 3].map(jobId => ({ jobId, profile: "ellis", product: null })) };
  const loadTeam = vi.spyOn(api, "team").mockResolvedValue({ config: team, revision: "1" });
  const next = "2026-12-01T12:00:00Z";
  const result = { id: 4, jobId: 1, status: "failed", finishedAt: "2026-12-01T09:55:00Z" } as Run;
  const items = vi.spyOn(api, "items").mockResolvedValue([{ jobId: 1, runs: [
    { id: 1, jobId: 1, status: "running" }, { id: 2, jobId: 1, status: "queued" },
    { id: 3, jobId: 1, status: "succeeded", finishedAt: "2026-12-01T09:20:00Z" }, result,
  ] }] as ItemData[]);
  const jobs = vi.spyOn(api, "jobs").mockResolvedValue([
    { id: 1, name: "Audit", enabled: true, nextRunAt: next, lastRun: result },
    { id: 2, name: "Review", enabled: false, nextRunAt: next, lastRun: null },
    { id: 3, name: "Explore", enabled: true, nextRunAt: null, lastRun: null },
  ] as Job[]);
  render(<MemoryRouter initialEntries={["/team"]}><Routes>
    <Route element={<Layout />}><Route path="/team" element={<TeamPage />} /></Route>
  </Routes></MemoryRouter>);
  await act(async () => {});
  const agents = within(screen.getByRole("list", { name: "Agents" }));
  expect(agents.getByRole("link", { name: "Chief of Staff Working in chat" }).getAttribute("href")).toBe("/");
  expect(agents.getByText(/Inbox reviews: Autonomous/).textContent).toContain("Last check 2 minutes ago");
  const assignments = within(screen.getByRole("list", { name: "Jobs assigned to Ellis" }));
  expect(assignments.getByRole("link", { name: "Audit" }).getAttribute("href")).toBe("/jobs/1");
  expect(assignments.getByRole("link", { name: "Running" }).getAttribute("href")).toBe("/runs/1");
  expect(assignments.getByRole("link", { name: "Queued" }).getAttribute("href")).toBe("/runs/2");
  expect(assignments.getByRole("link", { name: /Failed 5 minutes ago/ }).getAttribute("href")).toBe("/runs/4");
  expect(assignments.getByText(dateTime(next))).toBeTruthy();
  expect(assignments.getByText("Paused")).toBeTruthy();
  expect(assignments.getByText("On demand")).toBeTruthy();
  expect(assignments.getAllByText("Never run")).toHaveLength(2);
  fireEvent.change(screen.getByLabelText("Project for Ellis"), { target: { value: "shed" } });
  fireEvent.change(screen.getByLabelText("Topic for Ellis"), { target: { value: "Keep me" } });
  items.mockResolvedValue([]);
  jobs.mockResolvedValue([{ id: 1, name: "Audit", enabled: true, lastRun: { ...result, status: "succeeded" } }] as Job[]);
  loadTeam.mockResolvedValue({ config: team, revision: "2" });
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(assignments.queryByText("Running")).toBeNull();
  expect(assignments.getByText("Succeeded")).toBeTruthy();
  expect(screen.getByDisplayValue("Keep me")).toBeTruthy();
  expect(screen.getByDisplayValue("Shed")).toBeTruthy();
});

test("refreshing the team while editing keeps the draft and its original revision", async () => {
  vi.useFakeTimers();
  const review = vi.spyOn(api, "reviewTeam").mockRejectedValue(new Error("Team changed"));
  show();
  await act(async () => {});
  fireEvent.click(screen.getByLabelText("Edit project Orchard"));
  fireEvent.change(screen.getByLabelText("Shared project brief"), { target: { value: "Keep this draft" } });
  vi.mocked(api.team).mockResolvedValue({ config, revision: "3" });
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  await act(async () => fireEvent.click(screen.getByText("Review changes")));
  expect(review).toHaveBeenCalledWith(expect.anything(), "2", undefined);
  expect(screen.getByDisplayValue("Keep this draft")).toBeTruthy();
});

test("no project chooser is required to open a general conversation", async () => {
  const open = vi.spyOn(api, "openTopic").mockRejectedValue(new Error("tmux unavailable"));
  show({ ...config, profiles: [{ ...config.profiles[0]!, products: [] }] });
  const topic = await screen.findByLabelText("Topic for Ellis");
  expect(screen.queryByRole("combobox")).toBeNull();
  fireEvent.change(topic, { target: { value: "Brainstorm" } });
  fireEvent.click(screen.getByRole("button", { name: "Open in Pi" }));
  await screen.findByText("tmux unavailable");
  expect(open).toHaveBeenCalledWith(null, "ellis", "Brainstorm");
});

test("switching projects clears the topic, and errors keep the requested topic available for retry", async () => {
  const open = vi.spyOn(api, "openTopic").mockRejectedValueOnce(new Error("Pi is unavailable")).mockResolvedValue({ id: 6 } as HandoffRecord);
  const focus = vi.spyOn(api, "focusHandoff").mockResolvedValue({ currentTarget: "0:6" } as HandoffRecord);
  show();
  const topic = await screen.findByLabelText("Topic for Ellis");
  const button = screen.getByRole("button", { name: "Open in Pi" });
  fireEvent.change(topic, { target: { value: "Unrelated topic" } });
  expect((screen.getByLabelText("Project for Ellis") as HTMLSelectElement).value).toBe("");
  fireEvent.change(screen.getByLabelText("Project for Ellis"), { target: { value: "shed" } });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(topic, { target: { value: "Navigation" } });
  fireEvent.click(button);
  await screen.findByText("Pi is unavailable");
  expect(open).toHaveBeenCalledWith("shed", "ellis", "Navigation");
  expect(focus).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(focus).toHaveBeenCalledWith(6));
});

test("preview is not apply; cancel and stale revisions preserve the current team", async () => {
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async (config, _, revision) => {
    if (revision) throw new Error("Team changed. Reload.");
    return { config, revision: "exact-preview", applied: false, changes: ["Edit Orchard"] };
  });
  show();
  fireEvent.click(await screen.findByLabelText("Edit project Orchard"));
  fireEvent.change(screen.getByLabelText("Shared project brief"), { target: { value: "Keep accessible" } });
  fireEvent.click(screen.getByText("Review changes"));
  await screen.findByText("Edit Orchard");
  expect(review).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("Save changes"));
  await screen.findByText("Team changed. Reload.");
  expect(review.mock.calls[1]?.slice(1)).toEqual(["2", "exact-preview"]);
  fireEvent.click(screen.getByText("Back to edit"));
  expect(screen.getByDisplayValue("Keep accessible")).toBeTruthy();
  fireEvent.click(screen.getByText("Cancel"));
  expect(screen.getByLabelText("Edit project Orchard")).toBeTruthy();
  expect(review).toHaveBeenCalledTimes(2);
});
