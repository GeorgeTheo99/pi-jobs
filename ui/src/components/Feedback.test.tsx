import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { api } from "@/lib/api";
import { Feedback } from "./Feedback";

// JSDOM doesn't implement modal dialogs.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => vi.restoreAllMocks());

function openFeedback() {
  const onClose = vi.fn();
  render(
    <MemoryRouter initialEntries={["/runs/42?note=private#log"]}>
      <Feedback onClose={onClose} />
    </MemoryRouter>,
  );
  return screen.getByLabelText("What went wrong?") as HTMLTextAreaElement;
}

test("triage saves a report with the run path only, retaining the draft on failure", async () => {
  const feedback = vi.spyOn(api, "feedback").mockRejectedValueOnce(new Error("Queue full")).mockResolvedValue({ runId: 73 });
  const field = openFeedback();
  const submit = screen.getByRole("button", { name: "Send for triage" }) as HTMLButtonElement;
  expect(document.activeElement).toBe(field);
  fireEvent.change(field, { target: { value: "  " } });
  expect(submit.disabled).toBe(true);
  fireEvent.change(field, { target: { value: " Log is blank " } });
  fireEvent.click(submit);
  expect(submit.disabled).toBe(true);
  expect((await screen.findByRole("alert")).textContent).toContain("Queue full");
  expect(field.value).toBe(" Log is blank ");
  fireEvent.click(submit);
  expect((await screen.findByRole("link", { name: "View report" })).getAttribute("href")).toBe("/runs/73");
  expect(feedback).toHaveBeenLastCalledWith({ message: "Log is blank", page: "/runs/42", route: "triage" });
});

test("Continue in Pi saves first and previews the new item without launching Pi", async () => {
  const feedback = vi.spyOn(api, "feedback").mockResolvedValue({ runId: 74 });
  const preview = vi.spyOn(api, "runHandoffPrompt").mockRejectedValue(new Error("Offline"));
  const launch = vi.spyOn(api, "handoffRun");
  fireEvent.change(openFeedback(), { target: { value: "Check this job" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue in Pi" }));
  await waitFor(() => expect(preview).toHaveBeenCalledWith(74));
  expect(feedback).toHaveBeenCalledWith({ message: "Check this job", page: "/runs/42", route: "pi" });
  expect(launch).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(window, { key: "Escape" })).toBe(false);
  expect((await screen.findByRole("link", { name: "View report" })).getAttribute("href")).toBe("/runs/74");
});
