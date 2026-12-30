import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { ManagerFrame, ManagerLive } from "../../../src/manager-types";
import { Layout } from "@/components/Layout";
import { getChatDraft, resetChatStateForTests, setChatDraft } from "@/lib/chatState";
import { seenKey } from "@/lib/useManager";
import { ManagerPage } from "./ManagerPage";
import { TeamPage } from "./TeamPage";

const sampleChannels = [
  { key: "ellis", name: "Ellis", latest: 12, waiting: false },
  { key: "sasha", name: "Sasha", latest: 8, waiting: false, busy: true },
  { key: "editor", name: "Editorial review for all shipping and returns documentation", latest: 21, waiting: true },
];
const idle: ManagerFrame = {
  agent: "pi:demo", defaultAgent: "pi", heartbeat: false, lastCheck: null, lastReview: null, reviewError: null,
  live: null, messages: [],
};
const live: ManagerLive = { id: "turn", text: "Checking the draft", activity: "Working", review: false, question: null };

function serve(initial = "/inbox", channels = sampleChannels) {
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
    if (pathname === "/api/manager/attention") return Response.json({ name: "Avery", latest: 5, waiting: false,
      heartbeat: false, autonomous: false, busy: false, lastCheck: null });
    if (pathname === "/api/items" || pathname === "/api/workspace/findings" || pathname === "/api/jobs" || pathname === "/api/outcomes") return Response.json([]);
    if (pathname === "/api/team") return Response.json({ revision: "1", config: {
      schemaVersion: 1, managerName: "Avery", jobs: [], products: [],
      profiles: channels.map(({ key, name }) => ({ key, name, launcher: "pi", remit: "Review", products: [], permissions: { messages: "owner" } })),
    } });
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
      <Route path="/" element={<p>Home conversation</p>} />
      <Route path="/inbox" element={<p>Queue</p>} />
      <Route path="/work" element={<p>Work view</p>} />
      <Route path="/runs/:id" element={<p>Run view</p>} />
      <Route path="/projects" element={<p>Project list</p>} />
      <Route path="/team" element={<TeamPage />} />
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

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); resetChatStateForTests(); });

test("wide and phone navigation summarize agent messages; names open separate conversations and drafts", async () => {
  const server = serve();
  setChatDraft("job-manager", "Manager draft");
  await screen.findAllByRole("link", { name: /Avery.*needs an answer/ });
  const nav = await screen.findAllByRole("link", { name: "Agents" });
  expect(nav.map(link => link.getAttribute("href"))).toEqual(["/team", "/team"]);
  expect(screen.getAllByRole("link", { name: /Avery.*needs an answer/ }).map(link => link.getAttribute("href"))).toEqual(["/", "/"]);
  expect(screen.queryByRole("link", { name: /Ellis|Sasha|Editorial review/ })).toBeNull();
  fireEvent.click(nav[0]);
  const main = within(screen.getByRole("main"));
  const ellis = await main.findByRole("link", { name: /Ellis New message/ });
  expect(main.getByRole("link", { name: "Sasha Working in chat" })).toBeTruthy();
  expect(main.getByRole("link", { name: /Editorial review.*Needs an answer/ })).toBeTruthy();
  expect(main.queryByRole("link", { name: /Avery New message/ })).toBeNull();
  expect(main.getByRole("button", { name: "Main Chat settings" })).toBeTruthy();
  fireEvent.click(ellis);
  await server.frame({ messages: [{ id: 12, at: 10, role: "assistant", text: "Ellis reply" }] });
  expect(nav.every(link => link.getAttribute("aria-current") === "page")).toBe(true);
  expect(server.seen.get(seenKey("ellis"))).toBe("12");
  expect(server.seen.has(seenKey())).toBe(false);
  fireEvent.change(screen.getByLabelText("Message Ellis"), { target: { value: "Only for Ellis" } });
  await server.frame({ live: { ...live, question: { id: "check", title: "Proceed?", method: "confirm" } } });
  fireEvent.click(main.getByRole("link", { name: /Agents/ }));
  expect(server.connections[0].aborted).toBe(true);
  fireEvent.click(await main.findByRole("link", { name: /^Sasha/ }));
  expect(screen.queryByText("Proceed?")).toBeNull();
  expect(screen.queryByText("Ellis reply")).toBeNull();
  await server.frame();
  expect((screen.getByLabelText("Message Sasha") as HTMLTextAreaElement).value).toBe("");
  expect(screen.queryByText("What needs my attention?")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("button", { name: /Inbox reviews/ })).toBeNull();
  fireEvent.click(nav[0]);
  fireEvent.click(await main.findByRole("link", { name: "Ellis" }));
  await server.frame();
  expect(screen.getByDisplayValue("Only for Ellis")).toBeTruthy();
  expect(getChatDraft("job-manager")).toBe("Manager draft");
  expect(server.posts).toEqual([]);
});

test("the rail and phone bar share four primary destinations and keep Inbox selected on a run", async () => {
  serve("/runs/18", []);
  await screen.findAllByRole("link", { name: /Avery/ });
  const navs = screen.getAllByRole("navigation", { name: "Main" });
  expect(navs).toHaveLength(2);
  for (const nav of navs) {
    const links = within(nav).getAllByRole("link");
    expect(links.slice(0, 4).map(link => link.getAttribute("href"))).toEqual(["/", "/inbox", "/team", "/jobs"]);
    expect(within(nav).getByRole("link", { name: "Inbox", current: "page" })).toBeTruthy();
    expect(within(nav).getByRole("link", { name: "Jobs" })).toBeTruthy();
    expect(within(nav).queryByRole("link", { name: /Sessions|Runs|History|Outcomes|Factory|Projects|Work/ })).toBeNull();
  }
  expect(screen.getByRole("button", { name: "More" }).getAttribute("popovertarget")).toBe("more-pages");
  expect(screen.getAllByRole("button", { name: /Quick find/ })).toHaveLength(2);
  fireEvent.click(within(navs[1]).getByRole("link", { name: "Inbox" }));
  await screen.findByText("Queue");
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  const search = screen.getByRole("combobox");
  for (const label of ["Inbox", "Work", "Runs", "Sessions", "Factory", "Outcomes", "Jobs", "Projects", "Settings"]) {
    expect(screen.getByRole("option", { name: label })).toBeTruthy();
  }
  fireEvent.change(search, { target: { value: "projects" } });
  fireEvent.keyDown(search, { key: "Enter" });
  await screen.findByText("Project list");
});

test("Quick find opens the renamed home conversation by role with the keyboard", async () => {
  serve();
  await screen.findAllByRole("link", { name: /Avery/ });
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const search = screen.getByRole("combobox");
  fireEvent.change(search, { target: { value: "main chat" } });
  expect(screen.getByRole("option", { name: /Avery.*Home/, selected: true })).toBeTruthy();
  await act(async () => fireEvent.keyDown(search, { key: "Enter" }));
  expect(await screen.findByText("Home conversation")).toBeTruthy();
});

test("Agents refreshes unread and chat activity independently of Manager", async () => {
  vi.useFakeTimers();
  const channels = sampleChannels.slice(0, 2).map(channel => ({ ...channel }));
  const server = serve("/team", channels);
  await act(async () => {});
  expect(screen.getAllByRole("link", { name: /Avery.*1\s*unread agent message/ })).toHaveLength(2);
  server.seen.set(seenKey("ellis"), "12");
  channels[1].busy = false;
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(screen.queryByRole("link", { name: /Avery.*unread agent/ })).toBeNull();
  expect(screen.getByRole("link", { name: "Sasha" })).toBeTruthy();
  expect(server.requests.filter(path => path === "GET /api/channels")).toHaveLength(2);
});

test("profile history, streaming, send, stop and answer are scoped; notifications stay literal and proposals have no actions", async () => {
  const server = serve("/channels/ellis?view=factory");
  const text = "**Update** [Run #1](/runs/1)";
  await server.frame({ hasEarlier: true, messages: [{ id: 12, role: "notification", text, at: 20 }] });
  expect(screen.getByRole("heading", { name: "Ellis" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open in Pi for Ellis" })).toBeTruthy();
  expect(within(screen.getByRole("main")).getByRole("link", { name: "Agents" }).getAttribute("href")).toBe("/team#agent-ellis");
  expect(screen.getByText(text)).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Run #1" })).toBeNull();
  fireEvent.click(screen.getByText("Earlier messages"));
  await screen.findByText("Earlier note");
  fireEvent.change(screen.getByLabelText("Message Ellis"), { target: { value: "Check it" } });
  await act(async () => fireEvent.click(screen.getByText("Send")));
  await server.frame({ live, messages: [{ id: 17, role: "user", text: "Check it", at: 30 }] });
  expect(screen.getByText("Earlier note")).toBeTruthy();
  expect(screen.getByText("Checking the draft")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Message Ellis"), { target: { value: "Compare both drafts" } });
  await act(async () => fireEvent.click(screen.getByText("Steer")));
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
    ["/api/channels/ellis/steer", { turn: "turn", message: "Compare both drafts" }],
    ["/api/channels/ellis/cancel", { turn: "turn" }],
    ["/api/channels/ellis/answer", { turn: "turn", id: "choice", confirmed: false }],
  ]);
});

test("a disabled direct link does not attempt history or retry a denied stream", async () => {
  vi.useFakeTimers();
  const server = serve("/team");
  await act(async () => {});
  server.disable(403);
  await act(async () => fireEvent.click(screen.getByRole("link", { name: /^Sasha/ })));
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
