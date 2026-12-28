import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { api, type HandoffRecord } from "@/lib/api";
import type { TeamConfig } from "../../../shared/team";
import { TeamPage } from "./TeamPage";

const config: TeamConfig = {
  schemaVersion: 1,
  products: [{ key: "orchard", name: "Orchard", brief: "" }, { key: "shed", name: "Shed", brief: "" }],
  profiles: [{ key: "ellis", name: "Ellis", launcher: "pi", remit: "Review changes", products: ["orchard", "shed"] }],
  jobs: [],
};
function show() {
  vi.spyOn(api, "team").mockResolvedValue({ config, revision: "2" });
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  render(<MemoryRouter><TeamPage /></MemoryRouter>);
}
afterEach(() => vi.restoreAllMocks());

test("switching products clears the topic, and errors keep the requested topic available for retry", async () => {
  const open = vi.spyOn(api, "openTopic").mockRejectedValueOnce(new Error("Pi is unavailable")).mockResolvedValue({ id: 6 } as HandoffRecord);
  const focus = vi.spyOn(api, "focusHandoff").mockResolvedValue({ currentTarget: "0:6" } as HandoffRecord);
  show();
  const topic = await screen.findByLabelText("Topic for Ellis");
  const button = screen.getByRole("button", { name: "Open in Pi" });
  fireEvent.change(topic, { target: { value: "Unrelated topic" } });
  fireEvent.change(screen.getByLabelText("Product for Ellis"), { target: { value: "shed" } });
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
  fireEvent.click(await screen.findByLabelText("Edit product Orchard"));
  fireEvent.change(screen.getByLabelText("Shared product brief"), { target: { value: "Keep accessible" } });
  fireEvent.click(screen.getByText("Review changes"));
  await screen.findByText("Edit Orchard");
  expect(review).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("Save changes"));
  await screen.findByText("Team changed. Reload.");
  expect(review.mock.calls[1]?.slice(1)).toEqual(["2", "exact-preview"]);
  fireEvent.click(screen.getByText("Back to edit"));
  expect(screen.getByDisplayValue("Keep accessible")).toBeTruthy();
  fireEvent.click(screen.getByText("Cancel"));
  expect(screen.getByLabelText("Edit product Orchard")).toBeTruthy();
  expect(review).toHaveBeenCalledTimes(2);
});
