import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ManagerFrame, ManagerLive } from "../../../src/manager-types";
import { api } from "@/lib/api";
import { setChatDraft } from "@/lib/chatState";
import { MemoryRouter, Outlet, Route, Routes } from "react-router-dom";
import { ManagerPage as Manager } from "./ManagerPage";

function ManagerPage() {
  return <MemoryRouter><Routes>
    <Route element={<Outlet context={{ data: [] }} />}><Route path="/" element={<Manager />} /></Route>
  </Routes></MemoryRouter>;
}

const idle: ManagerFrame = {
  agent: null, defaultAgent: "pi", heartbeat: false, lastReview: null, lastCheck: null, reviewError: null,
  live: null, messages: [], hasEarlier: false,
};
const live: ManagerLive = { id: "turn1", activity: "Working", text: "", review: false, question: null };
const encoder = new TextEncoder();
let stream: ReadableStreamDefaultController<Uint8Array>;
let signal: AbortSignal;

function frame(value: Partial<ManagerFrame> = {}) {
  const bytes = encoder.encode(`: keepalive\n\ndata: ${JSON.stringify({ ...idle, ...value })}\n\n`);
  const split = bytes.findIndex(b => b >= 192) + 1 || 21;
  stream.enqueue(bytes.slice(0, split));
  stream.enqueue(bytes.slice(split));
}

beforeEach(() => {
  vi.spyOn(api, "managerStream").mockImplementation(async s => {
    signal = s;
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi", agents: { pi: { command: "pi -p {prompt}" } }, maxConcurrent: 2,
    publicUrl: null, notifyCommand: null, desktopNotifyCommand: null, chatScratchDir: "/scratch", agentInfo: [],
  });
  vi.spyOn(api, "changeManager").mockResolvedValue({});
  vi.spyOn(api, "tellManager").mockResolvedValue({});
  vi.spyOn(api, "answerManager").mockResolvedValue({});
  vi.spyOn(api, "stopManager").mockResolvedValue({});
});

afterEach(() => { setChatDraft("job-manager", ""); vi.restoreAllMocks(); });

test("Factory reuses the conversation; only final assistant proposals open as drafts", async () => {
  vi.spyOn(api, "jobs").mockResolvedValue([{ id: 1, name: "Triage", repoPath: "/demo" }] as Awaited<ReturnType<typeof api.jobs>>);
  vi.spyOn(api, "factory").mockResolvedValue({ plans: [], evidence: [], truncated: false });
  const run = { id: 7, jobId: 1, mode: "change", status: "awaiting_approval", payload: null };
  vi.spyOn(api, "items").mockResolvedValue([{ id: 7, latestWorkId: 7, state: "approval", runs: [run] }] as Awaited<ReturnType<typeof api.items>>);
  const proposal = "Inspect the cause first.\n\n```pi-jobs-flow\n" +
    JSON.stringify({ jobId: 1, updatedAt: "revision", flow: { steps: [{ id: "inspect", label: "Inspect" }] } }) + "\n```";
  render(<ManagerPage />);
  await act(async () => frame({ messages: [
    { id: 1, at: 10, role: "user", text: proposal }, { id: 2, at: 20, role: "assistant", text: proposal },
  ] }));
  expect(screen.getAllByText("Review in job")).toHaveLength(1);
  expect(screen.getByText("Review in job").getAttribute("href")).toBe("/jobs/1?view=flow");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this note" } });
  fireEvent.click(screen.getByText("Factory"));
  await screen.findByRole("group", { name: "Factory stages" });
  fireEvent.click(screen.getByText("Conversation"));
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this note");
  fireEvent.click(screen.getByText("Factory"));
  fireEvent.click(await screen.findByText("Ask Manager"));
  const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
  expect(editor.value).toContain("Keep this note\n\nReview the Factory stage");
  expect(editor.value).toContain("run IDs 7");
  expect(document.activeElement).toBe(editor);
  expect(api.tellManager).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
});

test("opening the page costs no turn; the owner can enable reviews, type or use a starter", async () => {
  const { unmount } = render(<ManagerPage />);
  await act(async () => frame());
  expect(api.tellManager).not.toHaveBeenCalled();
  expect(api.changeManager).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Heartbeat off"));
  expect(screen.getByText(/Reviews use model tokens/)).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByText("Start heartbeat")));
  expect(api.changeManager).toHaveBeenCalledWith({ heartbeat: true });
  await act(async () => frame({ heartbeat: true, lastCheck: Date.now() + 5000, lastReview: Date.now() + 5000 }));
  expect(screen.getByText("just now", { selector: "time" })).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByText("Pause heartbeat")));
  expect(api.changeManager).toHaveBeenCalledWith({ heartbeat: false });
  await act(async () => fireEvent.click(screen.getByText("Find related failures")));
  expect(api.tellManager).toHaveBeenCalledWith("Find related failures", undefined);
  unmount();
  expect(signal.aborted).toBe(true);
});

test("streamed progress, stable history, stop, and the live Pi confirmation all belong to one turn", async () => {
  render(<ManagerPage />);
  const messages = [{ id: 4, role: "user" as const, text: "Review the release", at: 100 }];
  await act(async () => frame({ messages, live: { ...live, text: "Checking 🛠️ the **release**" } }));
  expect(screen.getByText("release").tagName).toBe("STRONG");
  expect(screen.getByText(/Checking 🛠️/)).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByText("Stop")));
  expect(api.stopManager).toHaveBeenCalledWith("turn1");
  await act(async () => frame({ messages, live: { ...live, question: {
    id: "ok", method: "confirm", title: "Publish this revision?", message: "Changes the production server.",
  } } }));
  expect(screen.getAllByText("Review the release")).toHaveLength(1);
  expect(screen.getByText("Changes the production server.")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByText("Decline")));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "ok", { confirmed: false });
  await act(async () => frame({ messages: [{ id: 5, role: "review", text: "See [run #12](/runs/12)", at: 200 }] }));
  expect(screen.queryByText("Confirm")).toBeNull();
  expect(screen.getByRole("link", { name: "run #12" }).getAttribute("href")).toBe("runs/12");
});

test("clicking a Pi option or typing a custom answer sends only the response to that dialog", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ live: { ...live, question: { id: "choice", method: "select", title: "Choose a job", options: ["Backend", "Other"] } } }));
  await act(async () => fireEvent.click(screen.getByText("Other")));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "choice", { value: "Other" });
  await act(async () => frame({ live: { ...live, question: { id: "custom", method: "input", title: "Which job?" } } }));
  const box = screen.getByLabelText("Reply to Pi");
  fireEvent.change(box, { target: { value: "Only the client" } });
  await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "custom", { value: "Only the client" });
  expect(api.tellManager).not.toHaveBeenCalled();
});

test("a draft survives navigating away and starter questions don't erase it", async () => {
  const first = render(<ManagerPage />);
  await act(async () => frame());
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Investigate the slow run" } });
  await act(async () => fireEvent.click(screen.getByText("Find related failures")));
  first.unmount();
  render(<ManagerPage />);
  await act(async () => frame());
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Investigate the slow run");
});

test("typed confirmations only answer the specific pending question for an unqualified yes or no", async () => {
  render(<ManagerPage />);
  await act(async () => frame({ live: { ...live, question: { id: "decision", method: "confirm", title: "Run this check?" } } }));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "Yes, but only on staging" } });
  expect(screen.getByText("Send instead")).toBeTruthy();
  fireEvent.change(input, { target: { value: "Proceed." } });
  await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
  expect(api.answerManager).toHaveBeenCalledWith("turn1", "decision", { confirmed: true });
  expect(api.tellManager).not.toHaveBeenCalled();
});

test("a changed instruction never approves a question, never overwrites the draft, and remains editable if rejected", async () => {
  render(<ManagerPage />);
  await act(async () => frame());
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Save this" } });
  await act(async () => frame({ live: { ...live, question: { id: "confirm", method: "confirm", title: "Proceed?" } } }));
  const input = screen.getByRole("textbox") as HTMLTextAreaElement;
  expect(input.value).toBe("");
  fireEvent.change(input, { target: { value: "Show the diff instead" } });
  vi.mocked(api.tellManager).mockRejectedValueOnce(new Error("Already answered"));
  fireEvent.click(screen.getByText("Send instead"));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Already answered"));
  expect(input.value).toBe("Show the diff instead");
  expect(api.tellManager).toHaveBeenCalledWith(input.value, { turn: "turn1", id: "confirm" });
  expect(api.answerManager).not.toHaveBeenCalled();
  await act(async () => frame());
  expect(input.value).toBe("Save this");
});
