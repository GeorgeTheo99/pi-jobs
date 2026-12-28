import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { api, type HandoffRecord } from "@/lib/api";
import { SessionsPage } from "./SessionsPage";

const handoff = (id: number, extra: Partial<HandoffRecord> = {}): HandoffRecord => ({
  id, jobId: 1, itemId: id + 1, runId: id + 2, sessionId: "group", tmuxWindowName: "Fix failing jobs",
  tmuxTarget: "0:3", exitCode: 1, alive: false, returnedAt: null, kind: "item",
  createdAt: "2026-10-10T15:10:00.000Z", agent: "pi", ...extra,
} as HandoffRecord);

afterEach(() => vi.restoreAllMocks());

test("one session appears for a group and resume focuses the new window", async () => {
  const old = [handoff(7), handoff(6)];
  const live = old.map((row) => ({ ...row, tmuxTarget: "0:7", alive: true, exitCode: null }));
  vi.spyOn(api, "chats").mockResolvedValue([]);
  const poll = vi.spyOn(api, "handoffs").mockResolvedValue(old);
  const resume = vi.spyOn(api, "resumeHandoff").mockImplementation(async () => {
    poll.mockResolvedValue(live);
    return live[0]!;
  });
  const focus = vi.spyOn(api, "focusHandoff").mockResolvedValue(live[0]!);
  render(<MemoryRouter><SessionsPage /></MemoryRouter>);
  expect(await screen.findByText("2 linked items")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Resume in Pi" }));
  await screen.findByText(/Focused Fix failing jobs .*0:7/);
  expect(resume).toHaveBeenCalledWith(7);
  expect(focus).toHaveBeenCalledWith(7);
  expect(screen.queryByText("Resume in Pi")).toBeNull();
  expect(screen.getByText("Focus in tmux")).toBeTruthy();
});

test("show the item name and surviving ownership even after the window closes", async () => {
  vi.spyOn(api, "chats").mockResolvedValue([]);
  vi.spyOn(api, "handoffs").mockResolvedValue([handoff(4, { title: "Check duplicate receipts" })]);
  render(<MemoryRouter><SessionsPage /></MemoryRouter>);
  expect(await screen.findByText("Check duplicate receipts")).toBeTruthy();
  expect(screen.getByText("1 item held by Pi", { exact: false })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Return item to Inbox" })).toBeTruthy();
});

test("only the current links can return, and the entire stale session cannot resume", async () => {
  vi.spyOn(api, "chats").mockResolvedValue([]);
  vi.spyOn(api, "handoffs").mockResolvedValue([handoff(5, { returnedAt: "later" }), handoff(4, { resumeBlocked: true })]);
  const giveBack = vi.spyOn(api, "returnHandoffs").mockResolvedValue({ returned: 1 });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<MemoryRouter><SessionsPage /></MemoryRouter>);
  fireEvent.click(await screen.findByRole("button", { name: "Return item to Inbox" }));
  await waitFor(() => expect(giveBack).toHaveBeenCalledWith([4]));
  expect(screen.queryByText("Resume in Pi")).toBeNull();
});
