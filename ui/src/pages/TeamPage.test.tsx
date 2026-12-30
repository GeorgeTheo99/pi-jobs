import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { Layout } from "@/components/Layout";
import { api, ApiError, type HandoffRecord, type ItemData, type Job, type Run } from "@/lib/api";
import { dateTime } from "@/lib/format";
import type { TeamConfig } from "../../../shared/team";
import { ProjectsPage, TeamPage } from "./TeamPage";

const config: TeamConfig = {
  schemaVersion: 1,
  products: [{ key: "orchard", name: "Orchard", brief: "" }, { key: "shed", name: "Shed", brief: "" }],
  profiles: [{ key: "ellis", name: "Ellis", launcher: "pi", remit: "Review changes", products: ["orchard", "shed"] }],
  jobs: [],
};
function show(team = config, jobs: Job[] = [], initial = "/team") {
  vi.spyOn(api, "team").mockResolvedValue({ config: team, revision: "2" });
  vi.spyOn(api, "jobs").mockResolvedValue(jobs);
  render(<MemoryRouter initialEntries={[initial]}><Routes>
    <Route path="/team" element={<TeamPage />} />
    <Route path="/projects" element={<ProjectsPage />} />
  </Routes></MemoryRouter>);
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function mockLaunchers(defaultAgent = "pi") {
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent, agents: { pi: { command: "pi -p {prompt}" } }, maxConcurrent: 1,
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

test("add a repository with a reviewed Pi default, no delegated rights and no job or project", async () => {
  mockLaunchers("pi:agy neon");
  const path = "/repos/42 Orchard";
  vi.spyOn(api, "repos").mockResolvedValue({ roots: ["/repos"], repos: [{ label: "42 Orchard", path }] });
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async (config, _, revision) => {
    if (revision) vi.mocked(api.team).mockResolvedValue({ config, revision: "3" });
    return { config, changes: ["Add agent 42 Orchard", "Wake on assigned events"], applied: !!revision, revision: "preview" };
  });
  show({ schemaVersion: 1, profiles: [], products: [], jobs: [] });
  fireEvent.click(await screen.findByRole("button", { name: "Add repository" }));
  fireEvent.click(screen.getByRole("button", { name: /Choose…/ }));
  fireEvent.click(await screen.findByRole("button", { name: /42 Orchard/ }));
  expect((screen.getByLabelText("Repository") as HTMLInputElement).value).toBe(path);
  expect((screen.getByLabelText("Pi launcher") as HTMLSelectElement).value).toBe("pi:agy neon");
  expect(screen.getByRole("checkbox", { name: "Wake on events", checked: true })).toBeTruthy();
  expect(screen.getByText(/runs Pi without asking/)).toBeTruthy();
  expect((screen.getByLabelText("Heartbeat (minutes)") as HTMLInputElement).value).toBe("");
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await screen.findByText("Wake on assigned events");
  const draft = { schemaVersion: 1, products: [], jobs: [], profiles: [{
    name: "42 Orchard", key: "repo-42-orchard", repoPath: path, products: [], launcher: "pi:agy neon", remit: expect.stringMatching(/verify/),
    wakeOnEvents: true, permissions: { messages: "owner", approve: false, release: false },
  }] };
  expect(review).toHaveBeenCalledTimes(1);
  expect(review).toHaveBeenCalledWith(draft, "2", undefined);
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  const repos = within(await screen.findByRole("list", { name: "Repositories" }));
  expect(review).toHaveBeenLastCalledWith(draft, "2", "preview");
  expect(repos.getByText(path)).toBeTruthy();
  expect(repos.getByRole("link", { name: "Message 42 Orchard" }).getAttribute("href")).toBe("/channels/repo-42-orchard");
  expect(repos.getByRole("link", { name: "Add responsibility for 42 Orchard" }).getAttribute("href")).toBe("/jobs/new?profile=repo-42-orchard");
});

test("typed repository paths suggest unique keys and changing checkout clears a draft assignment", async () => {
  mockLaunchers("codex");
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async config => ({ config, changes: ["New agent"], revision: "preview", applied: false }));
  show(config, [{ id: 1, kind: "agent", name: "Review", repoPath: "/repo/other", enabled: false } as Job]);
  fireEvent.click(await screen.findByRole("button", { name: "Add repository" }));
  const path = screen.getByLabelText("Repository");
  fireEvent.change(path, { target: { value: "/repo/other" } });
  fireEvent.click(screen.getByText(/Job assignments/));
  fireEvent.change(screen.getByLabelText(/Review #1/), { target: { value: ":general" } });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Keeper" } });
  fireEvent.change(path, { target: { value: "/repo/Ellis/" } });
  expect(screen.queryByLabelText(/Review #1/)).toBeNull();
  expect((screen.getByLabelText("Key") as HTMLInputElement).value).toBe("ellis-2");
  fireEvent.click(screen.getByLabelText("Wake on events"));
  const reviewButton = screen.getByRole("button", { name: "Review changes" }) as HTMLButtonElement;
  await waitFor(() => expect(reviewButton.disabled).toBe(false));
  fireEvent.click(reviewButton);
  await screen.findByText("New agent");
  expect(review.mock.calls[0]?.[0]).toMatchObject({ jobs: [], profiles: [config.profiles[0], {
    name: "Keeper", key: "ellis-2", repoPath: "/repo/Ellis", launcher: "pi", wakeOnEvents: false,
  }] });
});

test("reject a relative or already bound path before review, and return to the right group on cancel", async () => {
  mockLaunchers();
  const review = vi.spyOn(api, "reviewTeam");
  show({ ...config, profiles: [{ ...config.profiles[0]!, repoPath: "/repos/one" }] });
  const add = await screen.findByRole("button", { name: "Add repository" });
  add.focus();
  fireEvent.click(add);
  const path = screen.getByLabelText("Repository");
  const button = screen.getByRole("button", { name: "Review changes" }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.change(path, { target: { value: "one" } });
  expect(screen.getByText(/absolute path/)).toBeTruthy();
  expect(button.disabled).toBe(true);
  fireEvent.change(path, { target: { value: "/repos/one/" } });
  expect(screen.getByText(/Ellis already works/)).toBeTruthy();
  expect(button.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(document.activeElement).toBe(add);
  expect(review).not.toHaveBeenCalled();
});

test("repository alerts exclude command, paused and other agents’ jobs; reconnect requires an explicit review", async () => {
  mockLaunchers();
  const team: TeamConfig = { ...config, profiles: [
    { ...config.profiles[0]!, repoPath: "/repo", wakeOnEvents: true, permissions: { messages: "owner", approve: false, release: false } },
    { ...config.profiles[0]!, key: "other", name: "Other" },
  ], jobs: [{ jobId: 4, profile: "other", product: null }] };
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async config => ({
    config, changes: ["Review replacement."], applied: false, revision: "pending",
  }));
  show(team, ["Triage", "Command", "Paused", "Assigned"].map((name, i) =>
    ({ id: i + 1, name, repoPath: "/repo", enabled: i !== 2, kind: i === 1 ? "command" : "agent" } as Job)));
  const repos = within(await screen.findByRole("list", { name: "Repositories" }));
  fireEvent.click(repos.getByText("Repository alerts (1)"));
  expect(repos.getByRole("link", { name: "Triage" })).toBeTruthy();
  expect(repos.queryByRole("link", { name: "Assigned" })).toBeNull();
  expect(screen.queryByText(/Trust the replacement/)).toBeNull();
  vi.mocked(api.team).mockResolvedValue({ config: team, revision: "2", unavailableHomes: ["ellis"] });
  fireEvent.click(repos.getByRole("button", { name: "Edit Ellis" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await screen.findByText(/Checkout unavailable/);
  fireEvent.click(screen.getByRole("button", { name: "Edit Ellis" }));
  const reconnect = screen.getByRole("checkbox", { name: /Trust the replacement/ }) as HTMLInputElement;
  expect(reconnect.checked).toBe(false);
  fireEvent.click(reconnect);
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await screen.findByText("Review replacement.");
  expect(review).toHaveBeenCalledWith(team, "2", undefined, "ellis");
});

test("repository bindings are fixed, only matching agent jobs are assignable and background work needs owner messages", async () => {
  mockLaunchers();
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async config => ({ config, changes: ["Update Ellis"], revision: "preview", applied: false }));
  const profile = { ...config.profiles[0]!, repoPath: "/repo", heartbeatMinutes: 30, wakeOnEvents: true,
    permissions: { messages: "both" as const, approve: false, release: true } };
  show({ ...config, profiles: [profile] }, [
    { id: 1, kind: "agent", name: "Review", repoPath: "/repo", enabled: false },
    { id: 2, kind: "agent", name: "Elsewhere", repoPath: "/repo/other", enabled: false },
    { id: 3, kind: "command", name: "Script", repoPath: "/repo", enabled: false },
  ] as Job[]);
  fireEvent.click(await screen.findByLabelText("Edit Ellis"));
  expect((screen.getByLabelText("Repository") as HTMLInputElement).readOnly).toBe(true);
  fireEvent.click(screen.getByText(/Job assignments/));
  expect(screen.queryByLabelText(/Elsewhere|Script/)).toBeNull();
  fireEvent.change(screen.getByLabelText(/Review #1/), { target: { value: ":general" } });
  const heartbeat = screen.getByLabelText("Heartbeat (minutes)") as HTMLInputElement;
  expect(heartbeat.value).toBe("30");
  for (const value of ["4", "5.5", "10081"]) {
    fireEvent.change(heartbeat, { target: { value } });
    expect(heartbeat.checkValidity()).toBe(false);
  }
  fireEvent.change(heartbeat, { target: { value: "5" } });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  fireEvent.click(await screen.findByText("Back to edit"));
  expect(review.mock.calls[0]?.[0]).toEqual({ ...config, profiles: [{ ...profile, heartbeatMinutes: 5 }], jobs: [{ jobId: 1, profile: "ellis", product: null }] });
  fireEvent.change(screen.getByLabelText("Messages"), { target: { value: "agents" } });
  expect(heartbeat.value).toBe("");
  expect(heartbeat.matches(":disabled")).toBe(true);
  expect(screen.getByRole("checkbox", { name: "Wake on events", checked: false }).matches(":disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await screen.findByText("Update Ellis");
  const updated = review.mock.calls[1]?.[0].profiles[0];
  expect(updated?.heartbeatMinutes).toBeUndefined();
  expect(updated).toMatchObject({ wakeOnEvents: false, permissions: { messages: "agents", approve: false, release: true } });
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
  expect(screen.getByLabelText("Wake on events").matches(":disabled")).toBe(true);
  expect([...messages.options].map(o => o.text)).toEqual(["Me only", "Agents only", "Me and agents", "Neither"]);
  const approve = screen.getByRole("checkbox", { name: "Approve runs", checked: false });
  const release = screen.getByRole("checkbox", { name: "Release changes", checked: false });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  fireEvent.click(await screen.findByText("Back to edit"));
  expect(review.mock.calls[0]?.[0]).toEqual(team);
  fireEvent.change(messages, { target: { value: "both" } });
  expect(screen.getByRole("checkbox", { name: "Wake on events", checked: false }).matches(":disabled")).toBe(false);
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

test("Chief of Staff is an ordinary profile, separate from reviewed Main Chat preferences", async () => {
  const team: TeamConfig = { ...config, managerPeers: true, profiles: [{ ...config.profiles[0]!, name: "Chief of Staff", permissions: { messages: "owner", approve: false, release: false } }] };
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async (config, _, revision) => {
    if (revision) vi.mocked(api.team).mockResolvedValue({ config, revision: "3" });
    return { config, changes: ["Rename Main Chat to Ellis"], applied: !!revision, revision: "preview" };
  });
  show(team);
  const list = within(await screen.findByRole("list", { name: "Specialists" }));
  expect(list.getAllByRole("heading")).toHaveLength(1);
  expect(list.getByRole("link", { name: "Chief of Staff" }).getAttribute("href")).toBe("/channels/ellis");
  expect(list.getByRole("button", { name: "Edit Chief of Staff" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Main Chat settings" }));
  expect(screen.getByRole("checkbox", { name: /Allow messages/, checked: true })).toBeTruthy();
  expect(screen.queryByLabelText("Approve runs")).toBeNull();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ellis" } });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await screen.findByText("Rename Main Chat to Ellis");
  const expected = { ...team, managerName: "Ellis" };
  expect(review).toHaveBeenCalledWith(expected, "2", undefined);
  fireEvent.click(screen.getByText("Save changes"));
  expect((await screen.findByRole("link", { name: "Chief of Staff" })).getAttribute("href")).toBe("/channels/ellis");
  expect(screen.queryByRole("link", { name: "Ellis" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Main Chat settings" }));
  expect(screen.getByDisplayValue("Ellis")).toBeTruthy();
  expect(review).toHaveBeenLastCalledWith(expected, "2", "preview");
});

test("only owner-enabled agents link to messages, and Main Chat peer access requires a separate review", async () => {
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async config => ({
    config, changes: ["Allow messages with Avery"], applied: false, revision: "preview",
  }));
  const team = { ...config, managerName: "Avery", profiles: (["owner", "both", "agents", "none"] as const).map(messages => ({
    ...config.profiles[0]!, key: messages, name: messages, permissions: { messages, approve: true, release: false },
  })) };
  show(team);
  expect((await screen.findByRole("link", { name: "owner" })).getAttribute("href")).toBe("/channels/owner");
  expect(screen.getByRole("link", { name: "both" }).getAttribute("href")).toBe("/channels/both");
  expect(screen.queryByRole("link", { name: /^(agents|none|Message (agents|none))/ })).toBeNull();
  expect(screen.getAllByRole("link", { name: /^Message / })).toHaveLength(2);
  expect(screen.getAllByRole("button", { name: /^Open in Pi/ })).toHaveLength(4);
  fireEvent.click(screen.getByRole("button", { name: "Main Chat settings" }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Allow messages/, checked: false }));
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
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
  vi.spyOn(api, "channels").mockResolvedValue([{ key: "ellis", name: "Ellis", waiting: false, latest: 0,
    background: { running: true, pending: 2, lastAt: Date.parse("2026-12-01T09:30:00Z"), nextAt: Date.parse("2026-12-01T10:30:00Z"), error: "Previous check timed out" } }]);
  vi.spyOn(api, "findings").mockResolvedValue([]);
  const team: TeamConfig = { ...config, profiles: [{ ...config.profiles[0]!, heartbeatMinutes: 60,
    permissions: { messages: "owner", approve: false, release: false } }], jobs: [1, 2, 3].map(jobId => ({ jobId, profile: "ellis", product: null })) };
  const loadTeam = vi.spyOn(api, "team").mockResolvedValue({ config: team, revision: "1" });
  const next = "2026-12-01T12:00:00Z";
  const result = { id: 4, jobId: 1, status: "failed", finishedAt: "2026-12-01T09:55:00Z" } as Run;
  const items = vi.spyOn(api, "items").mockResolvedValue([{ jobId: 1, runs: [
    { id: 1, jobId: 1, status: "running" }, { id: 2, jobId: 1, status: "queued" },
    { id: 3, jobId: 1, status: "succeeded", finishedAt: "2026-12-01T09:20:00Z" }, result,
  ] }] as ItemData[]);
  const jobs = vi.spyOn(api, "jobs").mockResolvedValue([
    { id: 1, name: "Audit", enabled: true, schedule: "0 */2 * * *", watchCommand: "watch", nextRunAt: next, lastRun: result } as Job,
    { id: 2, name: "Review", enabled: false, webhookToken: "enabled", nextRunAt: next, lastRun: null } as Job,
    { id: 3, name: "Explore", enabled: true, nextRunAt: null, lastRun: null } as Job,
  ]);
  render(<MemoryRouter initialEntries={["/team"]}><Routes>
    <Route element={<Layout />}><Route path="/team" element={<TeamPage />} /></Route>
  </Routes></MemoryRouter>);
  await act(async () => {});
  const agents = within(screen.getByRole("list", { name: "Specialists" }));
  expect(agents.getByText("Heartbeat every 60 min")).toBeTruthy();
  expect(agents.getByText("Checking in")).toBeTruthy();
  expect(agents.getByText("2 pending")).toBeTruthy();
  expect(agents.getByText("30 minutes ago")).toBeTruthy();
  expect(agents.getByText(dateTime("2026-12-01T10:30:00Z"))).toBeTruthy();
  expect(agents.getByText(/Previous check timed out/)).toBeTruthy();
  expect(agents.queryByRole("link", { name: /Chief of Staff/ })).toBeNull();
  expect(agents.queryByText(/Inbox reviews/)).toBeNull();
  const assignments = within(screen.getByRole("list", { name: "Jobs assigned to Ellis" }));
  expect(assignments.getByRole("link", { name: "Audit" }).getAttribute("href")).toBe("/jobs/1");
  expect(assignments.getByRole("link", { name: "Running" }).getAttribute("href")).toBe("/runs/1");
  expect(assignments.getByRole("link", { name: "Queued" }).getAttribute("href")).toBe("/runs/2");
  expect(assignments.getByRole("link", { name: /Failed 5 minutes ago/ }).getAttribute("href")).toBe("/runs/4");
  expect(assignments.getByText(dateTime(next))).toBeTruthy();
  expect(assignments.getByText("Paused")).toBeTruthy();
  expect(assignments.getByText("On demand")).toBeTruthy();
  expect(assignments.getByText("Watch · Every 2 hours")).toBeTruthy();
  expect(assignments.getByText("Webhook")).toBeTruthy();
  expect(assignments.getByRole("link", { name: "History for job #1" }).getAttribute("href")).toBe("/jobs/1?view=history");
  expect(assignments.getAllByText("Never run")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Custom topic for Ellis" }));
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

test("linking two paused jobs to one agent keeps each project explicit and grants no permissions", async () => {
  mockLaunchers();
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async config => ({
    config, changes: ["Assign two jobs"], applied: false, revision: "preview",
  }));
  show(config, [1, 2].map(id => ({ id, kind: "agent", name: "Code", repoPath: `/repo${id}`, enabled: false } as Job)));
  const edit = await screen.findByRole("button", { name: "Edit Ellis" });
  edit.focus();
  fireEvent.click(edit);
  fireEvent.click(screen.getByText(/Job assignments/));
  fireEvent.change(screen.getByLabelText(/Code #1/), { target: { value: "orchard" } });
  fireEvent.change(screen.getByLabelText(/Code #2/), { target: { value: "shed" } });
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await screen.findByText("Assign two jobs");
  expect(review).toHaveBeenCalledWith({ ...config, jobs: [
    { jobId: 1, profile: "ellis", product: "orchard" }, { jobId: 2, profile: "ellis", product: "shed" },
  ] }, "2", undefined);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(document.activeElement).toBe(edit);
  expect(review).toHaveBeenCalledTimes(1);
});

test("one agent groups manual project tasks and links to each project's settings and history", async () => {
  const team = { ...config, jobs: ["orchard", "shed", "shed", null].map((product, i) => ({ profile: "ellis", jobId: i + 1, product })) };
  const jobs = team.jobs.map(({ jobId, product }) => ({
    id: jobId, name: `Task ${jobId}`, kind: "agent", repoPath: `/repos/${product}`, baseRef: "main", enabled: true,
    checkCommand: jobId === 1 ? "npm test" : null, effectiveAgent: "pi", autoRelease: jobId === 2,
    releaseInstructions: jobId === 2 ? "Release this change" : null,
    schedule: jobId === 3 ? "* * * * *" : null, webhookToken: null, watchCommand: null,
  })) as Job[];
  show(team, jobs);
  fireEvent.click(await screen.findByText("Project tasks (3)"));
  expect(screen.getAllByLabelText("Edit Ellis")).toHaveLength(1);
  const group = within(screen.getByRole("list", { name: "Project tasks for Ellis" }));
  expect(group.getByRole("link", { name: "Task 1" }).getAttribute("href")).toBe("/jobs/1");
  expect(group.getByRole("link", { name: "Task 2" }).getAttribute("href")).toBe("/jobs/2");
  const other = within(screen.getByRole("list", { name: "Jobs assigned to Ellis" }));
  expect(other.getByText("Task 3")).toBeTruthy();
  expect(group.getByText("Task 4")).toBeTruthy();
  fireEvent.click(group.getByRole("link", { name: "Orchard" }));
  const tasks = within(await screen.findByRole("list", { name: "Tasks for Orchard" }));
  expect(document.activeElement?.id).toBe("project-orchard");
  expect(tasks.getByText("/repos/orchard · main")).toBeTruthy();
  expect(tasks.queryByText("npm test")).toBeNull();
  fireEvent.click(tasks.getByText(/Execution settings/));
  await tasks.findByText(/Runs checks before review/);
  fireEvent.click(tasks.getByText("View instructions and configuration"));
  expect(tasks.getByText("npm test")).toBeTruthy();
  expect(tasks.queryByText(/Releases eligible changes automatically/)).toBeNull();
  expect(tasks.getByRole("link", { name: "History for job #1" }).getAttribute("href")).toBe("/jobs/1?view=history");
  expect(tasks.queryByText("Task 4")).toBeNull();
  expect(within(screen.getByRole("region", { name: "Repositories" })).getByText("Task 4")).toBeTruthy();
  const shed = within(screen.getByRole("list", { name: "Tasks for Shed" }));
  fireEvent.click(shed.getAllByText(/Execution settings/)[0]!);
  expect(await shed.findByText(/Releases eligible changes automatically/)).toBeTruthy();
  fireEvent.click(tasks.getByRole("link", { name: "Ellis" }));
  await screen.findByRole("button", { name: "Edit Ellis" });
  expect(document.activeElement?.id).toBe("agent-ellis");
});

test("adding a project only changes its brief and metadata after explicit review", async () => {
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async (config, _, revision) => {
    if (revision) vi.mocked(api.team).mockResolvedValue({ config, revision: "3" });
    return { config, changes: ["Add project Lake"], applied: !!revision, revision: "preview" };
  });
  const team = { ...config, jobs: [{ jobId: 1, profile: "ellis", product: "orchard" }] };
  show(team, [], "/projects");
  fireEvent.click(await screen.findByRole("button", { name: "Add project" }));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lake" } });
  fireEvent.change(screen.getByLabelText("Key"), { target: { value: "lake" } });
  fireEvent.change(screen.getByLabelText("Shared project brief"), { target: { value: "New context" } });
  fireEvent.click(screen.getByText("Review changes"));
  await screen.findByText("Add project Lake");
  const expected = { ...team, products: [...team.products, { key: "lake", name: "Lake", brief: "New context" }] };
  expect(review).toHaveBeenCalledWith(expected, "2", undefined);
  fireEvent.click(screen.getByText("Save changes"));
  expect(await screen.findByLabelText("Edit project Lake")).toBeTruthy();
  expect(review).toHaveBeenLastCalledWith(expected, "2", "preview");
});

test("refreshing the team while editing keeps the draft and its original revision", async () => {
  vi.useFakeTimers();
  const review = vi.spyOn(api, "reviewTeam").mockRejectedValue(new Error("Team changed"));
  show(config, [], "/projects");
  await act(async () => {});
  fireEvent.click(screen.getByLabelText("Edit project Orchard"));
  fireEvent.change(screen.getByLabelText("Shared project brief"), { target: { value: "Keep this draft" } });
  vi.mocked(api.team).mockResolvedValue({ config, revision: "3" });
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  await act(async () => fireEvent.click(screen.getByText("Review changes")));
  expect(review).toHaveBeenCalledWith(expect.anything(), "2", undefined);
  expect(screen.getByDisplayValue("Keep this draft")).toBeTruthy();
});

test("an incompatible Home requires a separate, bound fresh-session action", async () => {
  show();
  const retry = { freshHome: "7", revision: "12" };
  const open = vi.spyOn(api, "openTopic").mockRejectedValueOnce(new ApiError(409, "Profile changed.", retry))
    .mockResolvedValue({ id: 8 } as HandoffRecord);
  const focus = vi.spyOn(api, "focusHandoff").mockResolvedValue({ tmuxTarget: "1:2" } as HandoffRecord);
  fireEvent.click(await screen.findByRole("button", { name: "Open in Pi for Ellis" }));
  expect(await screen.findByText("Profile changed.")).toBeTruthy();
  expect(open).toHaveBeenCalledTimes(1);
  expect(focus).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Start fresh Home in Pi" }));
  await screen.findByText(/Focused 1:2/);
  expect(open).toHaveBeenLastCalledWith(null, "ellis", "Home", retry);
  expect(focus).toHaveBeenCalledWith(8);
});

test("Open in Pi always opens Home without a project and preserves a separate custom topic draft", async () => {
  const open = vi.spyOn(api, "openTopic").mockResolvedValue({ id: 42 } as HandoffRecord);
  const focus = vi.spyOn(api, "focusHandoff").mockResolvedValue({ currentTarget: "0:6" } as HandoffRecord);
  show();
  const home = await screen.findByRole("button", { name: "Open in Pi for Ellis" });
  expect(screen.queryByLabelText("Topic for Ellis")).toBeNull();
  fireEvent.click(home);
  await waitFor(() => expect(focus).toHaveBeenCalledWith(42));
  expect(open).toHaveBeenCalledWith(null, "ellis", "Home");
  fireEvent.click(screen.getByRole("button", { name: "Custom topic for Ellis" }));
  fireEvent.change(screen.getByLabelText("Project for Ellis"), { target: { value: "shed" } });
  fireEvent.change(screen.getByLabelText("Topic for Ellis"), { target: { value: "Side project" } });
  fireEvent.click(home);
  await waitFor(() => expect(focus).toHaveBeenCalledTimes(2));
  expect(open).toHaveBeenLastCalledWith(null, "ellis", "Home");
  expect(screen.getByDisplayValue("Side project")).toBeTruthy();
});

test("no project chooser is required to open a general conversation", async () => {
  const open = vi.spyOn(api, "openTopic").mockRejectedValue(new Error("tmux unavailable"));
  show({ ...config, profiles: [{ ...config.profiles[0]!, products: [] }] });
  fireEvent.click(await screen.findByRole("button", { name: "Custom topic for Ellis" }));
  const topic = await screen.findByLabelText("Topic for Ellis");
  expect(screen.queryByRole("combobox")).toBeNull();
  fireEvent.change(topic, { target: { value: "Brainstorm" } });
  fireEvent.click(screen.getByRole("button", { name: "Open topic in Pi" }));
  await screen.findByText("tmux unavailable");
  expect(open).toHaveBeenCalledWith(null, "ellis", "Brainstorm");
});

test("switching projects clears the topic, and errors keep the requested topic available for retry", async () => {
  const open = vi.spyOn(api, "openTopic").mockRejectedValueOnce(new Error("Pi is unavailable")).mockResolvedValue({ id: 6 } as HandoffRecord);
  const focus = vi.spyOn(api, "focusHandoff").mockResolvedValue({ currentTarget: "0:6" } as HandoffRecord);
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Custom topic for Ellis" }));
  const topic = await screen.findByLabelText("Topic for Ellis");
  const button = screen.getByRole("button", { name: "Open topic in Pi" });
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
  show(config, [], "/projects");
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
