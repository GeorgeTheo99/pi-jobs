import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { ManagerFrame, ManagerLive } from "../../../src/manager-types";
import { Layout } from "@/components/Layout";
import { getChatDraft, resetChatStateForTests, setChatDraft } from "@/lib/chatState";
import { seenKey } from "@/lib/useManager";
import { ManagerPage } from "./ManagerPage";

const channels = [
  { key: "ellis", name: "Ellis", latest: 12, waiting: false },
  { key: "sasha", name: "Sasha", latest: 8, waiting: false },
  { key: "editor", name: "Editorial review for all shipping and returns documentation", latest: 21, waiting: true },
];
const idle: ManagerFrame = {
  agent: "pi:demo", defaultAgent: "pi", heartbeat: false, lastCheck: null, lastReview: null, reviewError: null,
  live: null, messages: [],
};
const live: ManagerLive = { id: "turn", text: "Checking the draft", activity: "Working", review: false, question: null };

function serve(initial = "/inbox") {
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let channel: ManagerFrame["channel"];
  const seen = new Map([[seenKey("sasha"), "8"]]);
  const requests: string[] = [];
  const posts: unknown[] = [];
  const connections: AbortSignal[] = [];
  let disabled = 0;
  vi.stubGlobal("localStorage", { getItem: (key: string) => seen.get(key) ?? null, setItem: (key: string, value: string) => seen.set(key, value) });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url);
    requests.push(`${init.method} ${pathname}${search}`);
    if (pathname === "/api/channels") return Response.json(disabled ? [] : channels);
    if (pathname === "/api/manager/attention") return Response.json({ latest: 5, waiting: false });
    if (pathname === "/api/items" || pathname === "/api/workspace/findings") return Response.json([]);
    if (disabled) return Response.json({ error: "Unavailable" }, { status: disabled });
    if (pathname.endsWith("/stream")) {
      channel = channels.find(c => pathname === `/api/channels/${c.key}/stream`);
      connections.push(init.signal!);
      const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (search === "?before=12") return Response.json({ ...idle, channel, hasEarlier: false,
      messages: [{ id: 5, role: "user", text: "Earlier note", at: 10 }] });
    if (init.method === "POST") {
      posts.push([pathname, JSON.parse(String(init.body))]);
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request: ${pathname}`);
  });
  render(<MemoryRouter initialEntries={[initial]}><Routes>
    <Route element={<Layout />}>
      <Route path="/inbox" element={<p>Queue</p>} />
      <Route path="/channels/:profileKey" element={<ManagerPage />} />
    </Route>
  </Routes></MemoryRouter>);
  return {
    seen, requests, posts, connections,
    frame: (data: Partial<ManagerFrame> = {}) => act(async () => {
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ ...idle, channel, ...data })}\n\n`));
    }),
    disable: (status: number) => { disabled = status; },
    disconnect: () => stream.close(),
  };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); resetChatStateForTests(); });

test("wide and mobile tabs signal unseen messages and pending questions, with separate drafts and read markers", async () => {
  const server = serve();
  setChatDraft("job-manager", "Manager draft");
  const rail = within(await screen.findByRole("group", { name: "Agent messages" }));
  const mobile = within(screen.getByRole("navigation", { name: "Agent messages" }));
  const ellis = rail.getByRole("link", { name: /Ellis: New message/ });
  expect(rail.getByRole("link", { name: "Sasha" })).toBeTruthy();
  expect(rail.getByRole("link", { name: /Editorial review.*needs an answer/ })).toBeTruthy();
  expect(mobile.getByRole("button", { name: /All agent conversations.*needs an answer/ })).toBeTruthy();
  expect(mobile.getByRole("link", { name: /Ellis: New message/ })).toBeTruthy();
  fireEvent.click(ellis);
  await server.frame({ messages: [{ id: 12, at: 10, role: "assistant", text: "Ellis reply" }] });
  expect(ellis.getAttribute("aria-current")).toBe("page");
  expect(server.seen.get(seenKey("ellis"))).toBe("12");
  expect(server.seen.has(seenKey())).toBe(false);
  fireEvent.change(screen.getByLabelText("Message Ellis"), { target: { value: "Only for Ellis" } });
  await server.frame({ live: { ...live, question: { id: "check", title: "Proceed?", method: "confirm" } } });
  fireEvent.click(rail.getByRole("link", { name: "Sasha" }));
  expect(server.connections[0].aborted).toBe(true);
  expect(screen.queryByText("Proceed?")).toBeNull();
  expect(screen.queryByText("Ellis reply")).toBeNull();
  await server.frame();
  expect((screen.getByLabelText("Message Sasha") as HTMLTextAreaElement).value).toBe("");
  expect(screen.queryByText("What needs my attention?")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("button", { name: /Inbox reviews/ })).toBeNull();
  fireEvent.click(rail.getByRole("link", { name: "Ellis" }));
  await server.frame();
  expect(screen.getByDisplayValue("Only for Ellis")).toBeTruthy();
  expect(getChatDraft("job-manager")).toBe("Manager draft");
  expect(server.posts).toEqual([]);
});

test("profile history, streaming, send, stop and answer are scoped; notifications stay literal and proposals have no actions", async () => {
  const server = serve("/channels/ellis?view=factory");
  const text = "**Update** [Run #1](/runs/1)";
  await server.frame({ hasEarlier: true, messages: [{ id: 12, role: "notification", text, at: 20 }] });
  expect(screen.getByRole("heading", { name: "Ellis" })).toBeTruthy();
  expect(screen.getByText(text)).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Run #1" })).toBeNull();
  fireEvent.click(screen.getByText("Earlier messages"));
  await screen.findByText("Earlier note");
  fireEvent.change(screen.getByLabelText("Message Ellis"), { target: { value: "Check it" } });
  await act(async () => fireEvent.click(screen.getByText("Send")));
  await server.frame({ live, messages: [{ id: 17, role: "user", text: "Check it", at: 30 }] });
  expect(screen.getByText("Earlier note")).toBeTruthy();
  expect(screen.getByText("Checking the draft")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByText("Stop")));
  await server.frame({ live: { ...live, question: { id: "choice", method: "confirm", title: "Try again?" } } });
  await act(async () => fireEvent.click(screen.getByText("Decline")));
  await server.frame({ messages: [{ id: 18, role: "assistant", at: 40,
    text: 'Review completed.\n```pi-jobs-outcome\n{"goal":"Draft","success":"Done","itemIds":[1]}\n```' }] });
  expect(screen.getByText("Review completed.")).toBeTruthy();
  expect(screen.queryByText("Review outcome")).toBeNull();
  expect(server.requests).toContain("GET /api/channels/ellis?before=12");
  expect(server.posts).toEqual([
    ["/api/channels/ellis/messages", { message: "Check it" }],
    ["/api/channels/ellis/cancel", { turn: "turn" }],
    ["/api/channels/ellis/answer", { turn: "turn", id: "choice", confirmed: false }],
  ]);
});

test("a disabled direct link does not attempt history or retry a denied stream", async () => {
  vi.useFakeTimers();
  const server = serve();
  await act(async () => {});
  const rail = within(screen.getByRole("group", { name: "Agent messages" }));
  server.disable(403);
  await act(async () => fireEvent.click(rail.getByRole("link", { name: "Sasha" })));
  await act(async () => vi.advanceTimersByTimeAsync(4500));
  expect(screen.getByRole("alert").textContent).toContain("unavailable");
  expect(server.requests.filter(path => path.includes("/channels/sasha"))).toEqual(["GET /api/channels/sasha/stream"]);
});

test.each([403, 404])("a disabled conversation (%i) clears previous content and does not reconnect", async status => {
  vi.useFakeTimers();
  const server = serve("/channels/ellis");
  await server.frame({ messages: [{ id: 12, role: "assistant", text: "Old reply", at: 20 }] });
  server.disable(status);
  if (status === 403) {
    fireEvent.change(screen.getByLabelText("Message Ellis"), { target: { value: "Continue" } });
    await act(async () => fireEvent.click(screen.getByText("Send")));
  } else await act(async () => server.disconnect());
  expect(screen.queryByText("Old reply")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(within(screen.getByRole("alert")).getByRole("link", { name: "Agents" }).getAttribute("href")).toBe("/team");
  await act(async () => vi.advanceTimersByTimeAsync(4500));
  expect(server.requests.filter(path => path.includes("/channels/ellis/stream"))).toHaveLength(1);
});
