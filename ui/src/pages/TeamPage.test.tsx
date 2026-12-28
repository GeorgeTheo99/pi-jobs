import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { api, type HandoffRecord, type Job } from "@/lib/api";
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
afterEach(() => vi.restoreAllMocks());

test("create the first agent without a project and distinguish assignment from no assignment", async () => {
  const review = vi.spyOn(api, "reviewTeam").mockImplementation(async config => ({
    config, changes: ["Assign investigation"], applied: false, revision: "preview",
  }));
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi", agents: { pi: { command: "pi -p {prompt}" } }, maxConcurrent: 1,
    notifyCommand: null, publicUrl: null, desktopNotifyCommand: null, chatScratchDir: "",
    agentInfo: [{ id: "pi", label: "Pi", builtin: true, preset: null, executable: "pi", sessions: true }],
  });
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });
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
    profiles: [{ key: "ellis", products: [] }], jobs: [{ jobId: 3, profile: "ellis", product: null }],
  });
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
