import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from "react-router-dom";
import { Layout } from "@/components/Layout";
import { CHANGED_EVENT, type Finding, type ItemData, type ItemState, type Run } from "@/lib/api";
import { outcomeView } from "@/lib/outcomeProposal";
import { InboxPage } from "./InboxPage";

const run = (overrides: Partial<Run>): Run => ({
  id: 1,
  jobId: 1,
  trigger: "schedule",
  status: "failed",
  agent: "pi",
  payload: null,
  attempt: 1,
  retryOf: null,
  notBefore: null,
  followUpOf: null,
  instructions: null,
  mode: "command",
  itemId: 1,
  sessionId: null,
  repliedAt: null,
  closedAt: null,
  branch: null,
  worktree: null,
  baseCommit: null,
  headCommit: null,
  commits: 0,
  exitCode: 1,
  checkStatus: null,
  pushedTo: null,
  stillToShip: null,
  error: "The command exited with code 1",
  createdAt: new Date().toISOString(),
  startedAt: null,
  finishedAt: null,
  ...overrides,
});

const item = (id: number, state: ItemState, overrides: Partial<Run> = {}): ItemData => ({
  id,
  jobId: overrides.jobId ?? 1,
  state,
  verdict: "unknown",
  runs: [run({ id, itemId: id, ...overrides })],
  latestWorkId: id,
  withChangesId: null,
  replied: false,
  canRelease: false,
});

const jobs = [
  { id: 1, name: "Site sync", enabled: true, repoPath: "/repo", watchCommand: null },
  { id: 2, name: "Gateway models", enabled: true, repoPath: "/repo", watchCommand: null, verifyCommand: "check", autoReverify: true },
];

/** A stand-in server: the Inbox's items, closing them in bulk, and chats. Records every request that changes something. */
function serve(wide: boolean, stored: Record<string, string> = {}) {
  const state = {
    items: [
      item(2, "failed"),
      item(4, "failed"),
      item(6, "failed"),
      item(8, "decision", { jobId: 2, mode: "change", status: "succeeded", error: null, summaryHeadline: "Adopt the new model?" }),
    ],
    findings: [] as Finding[],
    attention: { name: "Main Chat", latest: 0, waiting: false } as Record<string, unknown>,
    channels: [] as Record<string, unknown>[],
    attentionError: false,
    delayItems: null as Promise<void> | null,
    posts: [] as { path: string; body: Record<string, unknown> }[],
    storage: new Map(Object.entries(stored)),
    latestChat: null as Record<string, unknown> | null,
  };
  const chat = { id: 9, title: "Q", jobId: null, runId: null, runIds: [], inbox: true, agent: "pi", sessionId: null, scratchDir: "~/.local/state/pi-jobs/chats/chat-9", createdAt: "", updatedAt: "", busy: false, turns: [] };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => state.storage.get(key) ?? null,
    setItem: (key: string, value: string) => void state.storage.set(key, value),
    removeItem: (key: string) => void state.storage.delete(key),
  });
  vi.stubGlobal("ResizeObserver", class {
    callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) { this.callback = callback; }
    observe() { this.callback([{ contentRect: { width: wide ? 960 : 360 } } as ResizeObserverEntry], this as ResizeObserver); }
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("matchMedia", () => ({ matches: wide, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const { pathname, searchParams } = new URL(url);
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      if (init.method !== "GET") state.posts.push({ path: pathname, body });
      if (pathname === "/api/health") return json({ ok: true, apiVersion: 1, version: "0.12.0", settlesInMs: 0 });
      if (pathname === "/api/manager/attention") return state.attentionError ? json({ error: "Unavailable" }, 503) : json(state.attention);
      if (pathname === "/api/channels") return json(state.channels);
      if (pathname === "/api/jobs") return json(jobs);
      if (pathname === "/api/workspace/findings") return json(state.findings);
      if (pathname === "/api/jobs/1/workspace/findings/3") {
        state.findings = [];
        return json({ ok: true });
      }
      if (pathname === "/api/items") {
        if (!searchParams.get("waiting") && state.delayItems) await state.delayItems;
        return json(searchParams.get("waiting") ? state.items.filter((i) => i.state !== "closed") : state.items);
      }
      if (/^\/api\/runs\/\d+$/.test(pathname)) {
        const id = Number(pathname.split("/")[3]);
        const report = state.items.flatMap((i) => i.runs).find((r) => r.id === id);
        return json({ ...report, summary: `${report?.summaryHeadline}\n\n**Details for #${id}**` });
      }
      if (pathname === "/api/handoffs/manage-prompt") {
        return json({ kind: "manage", cwd: "/repo", cwdKind: "repo", prompt: "Review the Inbox", defaultAgent: "pi", tmuxAvailable: true });
      }
      if (pathname === "/api/items/handoff-prompt") {
        return json({ kind: "triage", cwd: "/repo", cwdKind: "repo", prompt: "Read-only triage", defaultAgent: body.agent || "pi", tmuxAvailable: true, tmuxSession: "0", windowName: "triage" });
      }
      if (pathname === "/api/items/handoff") {
        return json({ id: 12, sessionId: "shared", tmuxWindowName: "triage", tmuxTarget: "0:3", agent: body.agent, cwd: "/repo" });
      }
      if (pathname === "/api/handoffs/return") {
        const ids = body.handoffIds as number[];
        for (const i of state.items) {
          if (i.latestHandoff && ids.includes(i.latestHandoff.id)) i.latestHandoff.returnedAt = new Date().toISOString();
        }
        return json({ returned: ids.length });
      }
      if (pathname.endsWith("/focus")) return json({ tmuxWindowName: "triage", tmuxTarget: "0:3" });
      if (pathname === "/api/items/closed") {
        const ids = body.runIds as number[];
        // Run 6 got a retry meanwhile: it is left, with the reason.
        const changed = ids.filter((id) => !(body.value && id === 6));
        state.items = state.items.map((i) => (changed.includes(i.id) ? { ...i, state: body.value ? "closed" : i.id === 8 ? "decision" : "failed" } : i));
        return json({ changed, skipped: body.value && ids.includes(6) ? [{ runId: 6, reason: "It has a run in progress or waiting for approval" }] : [] });
      }
      if (pathname === "/api/settings") {
        return json({
          defaultAgent: "pi-claude",
          agents: { pi: { command: "pi -p {prompt}" }, "pi-claude": { command: "pi-claude -p {prompt}" }, claude: { command: "claude -p {prompt}" } },
          maxConcurrent: 2,
          notifyCommand: null,
          publicUrl: null,
          desktopNotifyCommand: null,
          chatScratchDir: "~/.local/state/pi-jobs/chats",
          agentInfo: [],
        });
      }
      if (pathname === "/api/pi-models") {
        return json({
          models: [{ alias: "agy carbon", aliases: ["agy carbon"], name: "Gemini 4 Carbon", group: "direct", default: false }],
          error: null,
        });
      }
      if (pathname === "/api/chats" && init.method === "POST") {
        state.latestChat = {
          ...chat,
          agent: typeof body.agent === "string" ? body.agent : "pi-claude",
          runIds: Array.isArray(body.runIds) ? body.runIds : [],
        };
        return json(state.latestChat);
      }
      if (pathname === "/api/chats/9") return json(state.latestChat ?? chat);
      if (/^\/api\/runs\/\d+\/approve$/.test(pathname) && init.method === "POST") {
        const id = Number(pathname.split("/")[3]);
        state.items = state.items.map((i) => i.id === id ? { ...i, state: "running" } : i);
        return json(run({ id, status: "queued" }));
      }
      if (/^\/api\/runs\/\d+\/cancel$/.test(pathname) && init.method === "POST") return json(run({ id: Number(pathname.split("/")[3]), status: "canceled" }));
      if (pathname === "/api/items/batch" && init.method === "POST") {
        const ids = body.runIds as number[];
        const primaryId = ids[0]!;
        state.items = state.items.map((i) =>
          i.id === primaryId
            ? { ...i, state: "running" }
            : ids.includes(i.id)
              ? { ...i, state: "closed" }
              : i,
        );
        return json({ run: run({ id: primaryId, itemId: primaryId, status: "queued" }), primaryItemId: primaryId, bundledItemIds: ids.slice(1) });
      }
      return json({ error: "Chat not found" }, 404);
    }),
  );
  return state;
}

const renderInbox = () =>
  render(
    <MemoryRouter initialEntries={["/inbox"]}>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/inbox" element={<InboxPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("opening Inbox never replaces the total with just the findings while rows load", async () => {
  const server = serve(false);
  server.findings = [{
    id: 3, jobId: 1, key: "sync:menu", title: "Menu did not open", detail: "Timed out", status: "open",
    firstRunId: 7, lastRunId: 9, count: 2, itemId: null, reason: "", evidence: [],
  }];
  let finish!: () => void;
  server.delayItems = new Promise<void>(resolve => { finish = resolve; });
  const router = createMemoryRouter([{ element: <Layout />, children: [
    { path: "/jobs", element: <div>Jobs list</div> }, { path: "/inbox", element: <InboxPage /> },
  ] }], { initialEntries: ["/jobs"] });
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(document.title).toBe("(5) pi-jobs"));
  await act(async () => { await router.navigate("/inbox"); });
  expect(document.title).toBe("(5) pi-jobs");
  expect(screen.getAllByRole("link", { name: /Inbox.*5/ }).length).toBeGreaterThan(0);
  expect(screen.queryByRole("heading", { name: /Waiting for you/ })).toBeNull();
  await act(async () => finish());
  expect(await screen.findByRole("heading", { name: /Waiting for you.*5/ })).toBeTruthy();
  expect(document.title).toBe("(5) pi-jobs");
});

test("the title, main navigation and Inbox count the same outstanding replies, never unread messages", async () => {
  const server = serve(true);
  server.items = [];
  server.attention = { ...server.attention, waiting: true, liveQuestion: "Choose a target",
    decisions: [{ id: 7, title: "Start the repair?" }], questions: [{ messageId: 13,
      title: "Should I combine these fixes?", detail: "I recommend one review." }] };
  server.channels = [{ name: "Ops", key: "ops", question: "Which region?", waiting: true, unread: 5 }];
  renderInbox();
  expect((await screen.findByRole("link", { name: /Should I combine/ })).getAttribute("href")).toBe("/?reply=13");
  expect(screen.getByText("I recommend one review.")).toBeTruthy();
  expect(screen.getByRole("link", { name: /Start the repair/ }).getAttribute("href")).toBe("/?assignment=7");
  expect(screen.getByRole("link", { name: /Choose a target/ }).getAttribute("href")).toBe("/");
  expect(screen.getByRole("link", { name: /Which region/ }).getAttribute("href")).toBe("/channels/ops");
  expect(screen.getByRole("link", { name: /Needs you.*4/ })).toBeTruthy();
  expect(screen.getAllByRole("link", { name: /Inbox.*4/ }).length).toBeGreaterThan(0);
  expect(document.title).toBe("(4) pi-jobs");
  expect(screen.queryByText("Nothing in the inbox")).toBeNull();
  expect(server.posts).toEqual([]);
});

test("a failed attention query never produces an all-clear", async () => {
  const server = serve(false);
  server.items = [];
  server.attentionError = true;
  renderInbox();
  expect(await screen.findByText(/Inbox may be incomplete/)).toBeTruthy();
  expect(screen.queryByText("Nothing in the inbox")).toBeNull();
  server.attentionError = false;
  await act(async () => { window.dispatchEvent(new Event(CHANGED_EVENT)); });
  expect(await screen.findByText("Nothing in the inbox")).toBeTruthy();
});

test("findings wait independently of items and open a job chat without sending or starting work", async () => {
  const server = serve(false);
  server.items = [];
  server.findings = [{
    id: 3, jobId: 1, key: "sync:menu", title: "Menu did not open", detail: "Timed out", status: "open",
    firstRunId: 7, lastRunId: 9, count: 2, itemId: null, reason: "", evidence: [],
  }];
  renderInbox();
  fireEvent.click(await screen.findByText("Menu did not open"));
  expect(screen.getByRole("heading", { name: /Waiting for you.*1/ })).toBeTruthy();
  expect(document.title).toBe("(1) pi-jobs");
  expect(screen.queryByText("Nothing in the inbox")).toBeNull();
  expect(screen.getByText("Report #9").getAttribute("href")).toBe("/jobs/1?view=reports&run=9");
  fireEvent.click(screen.getByText("Investigate in chat"));
  expect(await screen.findByText("Ask about job #1")).toBeTruthy();
  expect(screen.getByText(/Investigate finding #3/)).toBeTruthy();
  expect(server.posts).toEqual([]);
  fireEvent.click(screen.getByLabelText("Close chat"));
  fireEvent.change(screen.getByLabelText("Decision for finding #3"), { target: { value: "expected" } });
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Not available offline" } });
  fireEvent.click(screen.getByRole("button", { name: "Mark as expected" }));
  await screen.findByText("Nothing in the inbox");
  expect(server.posts).toEqual([{ path: "/api/jobs/1/workspace/findings/3", body: { action: "expected", reason: "Not available offline", lastRunId: 9 } }]);
});

test("pending releases stay visible apart from Recent, with outstanding deliveries and check status", async () => {
  const server = serve(false);
  server.items = [
    item(10, "released", { mode: "release", status: "succeeded", error: null }),
    item(9, "partial", {
      mode: "release", status: "succeeded", error: null, jobId: 2, stillToShip: "Mac package\nTestFlight",
      recheckedAt: new Date().toISOString(), recheckError: "Offline",
    }),
  ];
  renderInbox();
  const jump = await screen.findByRole("link", { name: "Pending releases (1)" });
  expect(jump.getAttribute("href")).toBe("/inbox#pending-releases");
  const pending = document.getElementById("pending-releases")!;
  await act(async () => fireEvent.click(jump));
  await waitFor(() => expect(document.activeElement).toBe(pending));
  expect(pending.querySelector("a")?.getAttribute("href")).toBe("/runs/9");
  expect(pending.textContent).toContain("Mac package · TestFlight");
  expect(pending.textContent).toContain("Checks every 15 min");
  expect(pending.textContent).toContain("Last checked");
  expect(pending.textContent).toContain("Check failed: Offline");
  expect(screen.getAllByText("Partly released")).toHaveLength(1);
  expect(screen.getByText("Released").closest("section")?.textContent).toContain("Recent");
});

test("a job's failures wait as one card; Select all and Close N close them at once, saying what was left, and Undo reopens them", async () => {
  const server = serve(true);
  renderInbox();
  expect(await screen.findByText("Failed 3 times")).toBeTruthy();
  expect(screen.getByText("Adopt the new model?")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Selected items" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Select all" }));
  expect(screen.getByRole("region", { name: "Selected items" }).textContent).toContain("4 selected");
  expect(screen.getByRole("button", { name: "Select none" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open in Pi" }).classList.contains("btn-primary")).toBe(true);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Close 4" })));
  expect(server.posts).toEqual([{ path: "/api/items/closed", body: { runIds: [2, 4, 6, 8], value: true } }]);
  expect((await screen.findByRole("status")).textContent).toContain("Closed 3 items");
  expect(screen.getByRole("alert").textContent).toBe("Run #6 was left: It has a run in progress or waiting for approval");
  // What is left is one failure: a card of its own, unticked.
  await waitFor(() => expect(screen.queryByText("Failed 3 times")).toBeNull());
  expect(screen.queryByRole("region", { name: "Selected items" })).toBeNull();
  expect(screen.getByText("2 past failures")).toBeTruthy();

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Undo" })));
  expect(server.posts[1]).toEqual({ path: "/api/items/closed", body: { runIds: [2, 4, 8], value: false } });
  expect(await screen.findByText("Failed 3 times")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("region", { name: "Selected items" })).toBeNull();
});

test("one close uses the same guarded undo path, and never merges a checked branch", async () => {
  const server = serve(false);
  server.items = [{ ...item(8, "review", { status: "succeeded", mode: "change", commits: 1, error: null }), withChangesId: 8 }];
  renderInbox();
  fireEvent.click(await screen.findByRole("button", { name: "Close without merging" }));
  expect((await screen.findByRole("status")).textContent).toContain("Closed 1 item.");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Close without merging" })).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(await screen.findByRole("button", { name: "Close without merging" })).toBeTruthy();
  expect(server.posts).toEqual([true, false].map(value => ({ path: "/api/items/closed", body: { runIds: [8], value } })));
});

test("mixed selection explains the batch exception before closing, and links any concurrent work", async () => {
  const server = serve(true);
  const batch = item(10, "review", { mode: "change", status: "succeeded", payload: "Upload fixes", error: null, commits: 2 });
  batch.withChangesId = 10;
  batch.batch = { id: 10, outcome: "active", members: [{ itemId: 3 }, { itemId: 4 }], resolvedBy: null };
  server.items = [item(2, "failed"), batch, item(11, "running", { jobId: 2, status: "running", mode: "change", instructions: "Integrate item 10 privately." })];
  renderInbox();
  const queue = within(await screen.findByRole("list", { name: "Waiting items" }));
  fireEvent.click(queue.getByRole("button", { name: /Upload fixes/ }));
  expect(screen.getByRole("link", { name: /Mentions this work/ }).getAttribute("href")).toBe("/runs/11");
  expect(screen.queryByText(/privately/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Select all" }));
  const close = screen.getByRole("button", { name: "Close 1" });
  const scope = document.getElementById(close.getAttribute("aria-describedby")!)!;
  expect(scope.textContent).toContain("Review the batch: Upload fixes (#10)");
  expect(scope.querySelector("a")?.getAttribute("href")).toBe("/runs/10#batch");
  fireEvent.click(close);
  await waitFor(() => expect(screen.getByRole("heading", { name: /Waiting for you.*1/ })).toBeTruthy());
  expect(server.posts).toEqual([{ path: "/api/items/closed", body: { runIds: [2], value: true } }]);
  expect(screen.getByRole("link", { name: /Review batch/ })).toBeTruthy();
});

test("back from a review preserves the focused item, model, draft and exact selection but not replaced work", async () => {
  const server = serve(true);
  server.items = [item(2, "failed"), { ...item(8, "review", {
    mode: "change", status: "succeeded", error: null, commits: 1, payload: "Review this",
  }), withChangesId: 8, canRelease: true }];
  const router = createMemoryRouter([{ element: <Layout />, children: [
    { path: "/runs/:id", element: <div>Release review</div> }, { path: "/inbox", element: <InboxPage /> },
  ] }], { initialEntries: ["/inbox"] });
  render(<RouterProvider router={router} />, { reactStrictMode: true });
  const list = within(await screen.findByRole("list", { name: "Waiting items" }));
  fireEvent.click(list.getByRole("button", { name: /Review this/ }));
  fireEvent.click(screen.getByRole("button", { name: "Select all" }));
  fireEvent.change(screen.getByLabelText("Agent for selected items"), { target: { value: "pi:agy carbon" } });
  fireEvent.change(screen.getByLabelText("Note for selected items"), { target: { value: "Check duplicates" } });
  await act(async () => fireEvent.click(screen.getByRole("link", { name: "Review release" })));
  expect(router.state.location.hash).toBe("#release");
  expect(await screen.findByText("Release review")).toBeTruthy();
  await act(async () => { await router.navigate(-1); });
  expect(await screen.findByDisplayValue("Check duplicates")).toBeTruthy();
  expect((screen.getByLabelText("Agent for selected items") as HTMLSelectElement).value).toBe("pi:agy carbon");
  expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(2);
  expect(screen.getByRole("button", { current: true }).textContent).toContain("Review this");
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("link", { name: "Review release" })));
  server.items[1].runs.push(run({ id: 12, itemId: 8, mode: "ask", status: "succeeded" }));
  await act(async () => { window.dispatchEvent(new Event(CHANGED_EVENT)); });
  expect(await screen.findByText(/Work changed/)).toBeTruthy();
  expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(1);
  expect(screen.queryByDisplayValue("Check duplicates")).toBeNull();
  expect(server.posts).toEqual([]);
});

test("on a wide screen chat opens only when requested, and a deleted conversation is forgotten", async () => {
  const server = serve(true, { "pi-jobs-inbox-chat-open": "1", "pi-jobs-inbox-chat": "7" });
  renderInbox();
  expect(screen.queryByRole("heading", { name: "Inbox chat" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Resume chat" }));
  const dock = await screen.findByRole("complementary", { name: "Chat" });
  expect(dock.getAttribute("aria-modal")).toBeNull();
  expect(screen.getByRole("main").hasAttribute("inert")).toBe(false);
  // Chat #7 is gone: the panel starts over, with questions about what is waiting.
  const question = await screen.findByRole("button", { name: "What needs me first among these 4 items?" });
  expect(server.storage.has("pi-jobs-inbox-chat")).toBe(false);
  expect(screen.getByRole("button", { name: "Group the 3 failures by cause. Which are still a problem?" })).toBeTruthy();

  await act(async () => fireEvent.click(question));
  expect(server.posts).toEqual([{ path: "/api/chats", body: { message: "What needs me first among these 4 items?", inbox: true } }]);
  expect(server.storage.get("pi-jobs-inbox-chat")).toBe("9");
  expect((await screen.findByRole("link", { name: "Open in Chat" })).getAttribute("href")).toBe("/chats/9");

  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("heading", { name: "Inbox chat" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close chat" }));
  expect(screen.queryByRole("heading", { name: "Inbox chat" })).toBeNull();
  expect(screen.getByRole("button", { name: "Resume chat" })).toBeTruthy();
});

test("on a narrow screen the chat is a dialog over the Inbox: it starts closed, the page is out of reach under it, and Escape closes it", async () => {
  serve(false, { "pi-jobs-inbox-chat-open": "1" });
  renderInbox();
  await screen.findByText("Failed 3 times");
  expect(screen.queryByRole("heading", { name: "Inbox chat" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();

  const toggle = screen.getByRole("button", { name: "Inbox chat" });
  toggle.focus();
  fireEvent.click(toggle);
  const dialog = await screen.findByRole("dialog", { name: "Chat" });
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  expect(document.activeElement).toBe(dialog);
  expect(document.querySelector("main")!.hasAttribute("inert")).toBe(true);
  expect([...document.querySelectorAll("nav")].map((nav) => nav.closest("[inert]") !== null)).toEqual([true, true, true]);

  // Escape that ends an input method's composition isn't a close.
  fireEvent.keyDown(document, { key: "Escape", isComposing: true });
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.querySelector("main")!.hasAttribute("inert")).toBe(false);
  expect(document.activeElement).toBe(toggle);
});

test("desktop preview follows the keyboard and polling without changing selection or starting work", async () => {
  const server = serve(true);
  server.items.push(item(12, "approval", {
    mode: "change", status: "awaiting_approval", error: null,
    payload: JSON.stringify({ title: "Keep the original", description: "Keep all photos in full resolution." }),
  }));
  renderInbox();
  const list = within(await screen.findByRole("list", { name: "Waiting items" }));
  const detail = screen.getByRole("list", { name: "Item details" });
  const first = list.getByRole("button", { current: true });
  fireEvent.keyDown(first, { key: "ArrowDown" });
  const approval = list.getByRole("button", { current: true });
  expect(document.activeElement).toBe(approval);
  expect(within(detail).getByText("Keep all photos in full resolution.")).toBeTruthy();
  fireEvent.click(approval);
  expect(document.activeElement).toBe(detail);
  fireEvent.keyDown(detail, { key: "Escape" });
  expect(document.activeElement).toBe(approval);
  fireEvent.keyDown(approval, { key: "End" });
  expect(await within(detail).findByText("Details for #8")).toBeTruthy();
  expect(list.queryByRole("checkbox", { checked: true })).toBeNull();
  fireEvent.click(list.getByRole("checkbox", { name: /Keep the original/ }));
  expect(within(detail).queryByRole("button", { name: "Close" })).toBeNull();
  server.items.unshift(item(15, "failed", { mode: "release" }));
  await act(async () => { window.dispatchEvent(new Event(CHANGED_EVENT)); });
  expect(list.getByRole("button", { current: true }).textContent).toContain("Gateway models");
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  fireEvent.click(list.getByRole("button", { name: /Release failed/ }));
  expect(within(detail).getByRole("link", { name: "View log" }).getAttribute("href")).toBe("/runs/15#log");
  expect(within(detail).queryByRole("button", { name: "Close" })).toBeNull();
  expect(server.posts).toEqual([]);
});

test("a held plan supplies its actual choice on the latest item without inflating the badge", async () => {
  const server = serve(false);
  server.items = [item(4, "failed")];
  server.items[0].runs.push(run({ id: 5, itemId: 4, mode: "ask", status: "succeeded" }));
  server.attention = { ...server.attention, plans: { 5: { title: "Keep the retry separate?", detail: "I would split it." } } };
  renderInbox();
  const choice = await screen.findByRole("link", { name: /Keep the retry separate/ });
  expect(choice.getAttribute("href")).toBe("/runs/5#latest");
  expect(document.title).toBe("(1) pi-jobs");
  expect(server.posts).toEqual([]);
});

test("a previously checked item cannot be started after its job policy changes", async () => {
  const server = serve(true);
  server.items = [{ ...item(11, "approval", { status: "awaiting_approval", mode: "change" }), reviewRevision: "review-1" }];
  const original = jobs[0];
  try {
    renderInbox();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Select:/ }));
    expect(screen.getByRole("button", { name: "Start 1" })).toBeTruthy();
    jobs[0] = { ...original, repoPath: "/new" };
    await act(async () => { window.dispatchEvent(new Event(CHANGED_EVENT)); });
    expect(await screen.findByText(/Work changed/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start 1" })).toBeNull();
    expect(server.posts).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(server.posts[0]?.body).toMatchObject({
      expectedRevision: "review-1", expectedStatus: "awaiting_approval", expectedRunAgent: "pi",
    }));
  } finally { jobs[0] = original; }
});

test("starting work from the preview advances to the next item without leaving the queue", async () => {
  const server = serve(true);
  server.items = [1, 2, 3].map((id) => item(id, "approval", {
    mode: "change", status: "awaiting_approval", error: null, payload: JSON.stringify({ title: `Upload ${id}` }),
  }));
  renderInbox();
  const list = within(await screen.findByRole("list", { name: "Waiting items" }));
  fireEvent.click(list.getByRole("button", { name: /Upload 2/ }));
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
  await waitFor(() => expect(list.getByRole("button", { current: true }).textContent).toContain("Upload 3"));
  expect(list.getByRole("button", { name: /Upload 1/ })).toBeTruthy();
  expect(server.posts.map((p) => p.path)).toEqual(["/api/runs/2/approve"]);
});

test("mobile reports open inline and release decisions stay on the full review page", async () => {
  const server = serve(false);
  server.items = [{ ...item(11, "review", {
    mode: "change", status: "succeeded", error: null, summaryHeadline: "Restored photos", checkStatus: "passed", commits: 2,
  }), canRelease: true, withChangesId: 11 }];
  renderInbox();
  const toggle = await screen.findByRole("button", { name: /Agent report/, expanded: false });
  expect(screen.queryByRole("list", { name: "Waiting items" })).toBeNull();
  fireEvent.click(toggle);
  expect(await screen.findByText("Details for #11")).toBeTruthy();
  expect(screen.getByText("Checks passed")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Review changes" }).getAttribute("href")).toBe("/runs/11#changes");
  expect(screen.getByRole("link", { name: "Review release" }).getAttribute("href")).toBe("/runs/11#release");
  expect(server.posts).toEqual([]);
});

test("Open in Pi previews the whole Inbox without a selection; cancel leaves the queue untouched", async () => {
  const server = serve(true);
  renderInbox();
  fireEvent.click(await screen.findByRole("button", { name: "Open in Pi" }));
  await screen.findByLabelText("Prompt for agent");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(server.posts).toEqual([{ path: "/api/handoffs/manage-prompt", body: { scope: "inbox" } }]);
  expect(screen.queryByRole("checkbox", { checked: true })).toBeNull();
});

test("Select all sends one Pi triage prompt, including grouped failures, the note and model", async () => {
  const server = serve(true);
  renderInbox();
  await screen.findByText("Failed 3 times");
  fireEvent.click(screen.getByRole("button", { name: "Select all" }));
  const select = await screen.findByRole("combobox", { name: "Agent for selected items" });
  await waitFor(() => expect(select.textContent).toContain("Pi · agy carbon"));
  fireEvent.change(select, { target: { value: "pi:agy carbon" } });
  fireEvent.change(screen.getByLabelText("Note for selected items"), { target: { value: "Check duplicates" } });
  fireEvent.click(screen.getByRole("button", { name: "Open in Pi" }));
  const prompt = await screen.findByLabelText("Prompt for agent");
  expect(server.posts).toHaveLength(1);
  expect(server.posts[0].path).toBe("/api/items/handoff-prompt");
  expect(new Set(server.posts[0].body.runIds as number[])).toEqual(new Set([2, 4, 6, 8]));
  fireEvent.change(prompt, { target: { value: "Read-only triage please" } });
  fireEvent.click(screen.getByRole("button", { name: "Open one Pi session" }));
  expect(await screen.findByText(/Opened tmux window/)).toBeTruthy();
  expect(server.posts[1]).toEqual({ path: "/api/items/handoff", body: {
    runIds: server.posts[0].body.runIds, note: "Check duplicates", agent: "pi:agy carbon", prompt: "Read-only triage please",
  } });
  expect(server.posts).toHaveLength(2);
});

test("Track outcome opens a draft for the selected items without opening Actions, chat or starting work", async () => {
  const server = serve(false);
  // A later run must not replace the root item ID in the draft.
  server.items[1].runs.push(run({ id: 17, itemId: 4 }));
  const router = createMemoryRouter([
    { element: <Layout />, children: [{ path: "/inbox", element: <InboxPage /> }] },
    { path: "*", element: null },
  ], { initialEntries: ["/inbox"] });
  render(<RouterProvider router={router} />);
  fireEvent.click(await screen.findByRole("checkbox", { name: /Select all 3 failures/ }));
  const bar = within(screen.getByRole("region", { name: "Selected items" }));
  expect(bar.getByRole("button", { name: "Options", expanded: false })).toBeTruthy();
  const track = bar.getByRole("link", { name: "Track outcome" });
  expect(track.getAttribute("href")).toBe(outcomeView);
  await act(async () => fireEvent.click(track));
  expect(router.state.location.state).toEqual({ outcomeDraft: { goal: "", success: "", itemIds: [2, 6, 4] } });
  expect(server.posts).toEqual([]);
});

test("selection limits and keyboard dismissal leave the draft and selection intact", async () => {
  const server = serve(true);
  server.items = Array.from({ length: 51 }, (_, i) => item(i + 1, "failed"));
  renderInbox();
  fireEvent.click(await screen.findByRole("button", { name: "Select all" }));
  const bar = within(screen.getByRole("region", { name: "Selected items" }));
  expect(bar.queryByRole("link", { name: "Track outcome" })).toBeNull();
  expect(bar.getByText(/up to 50 items/)).toBeTruthy();
  const note = bar.getByLabelText("Note for selected items");
  fireEvent.change(note, { target: { value: "Investigate" } });
  const toggle = bar.getByRole("button", { name: "Options" });
  fireEvent.click(toggle);
  fireEvent.keyDown(bar.getByRole("button", { name: "Fix & re-run" }), { key: "Escape" });
  expect(document.activeElement).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(bar.getByDisplayValue("Investigate")).toBe(note);
  expect(bar.getByText("51 selected")).toBeTruthy();
  expect(server.posts).toEqual([]);
});

test("a single selection prioritizes Pi and retains the item composer", async () => {
  const server = serve(true);
  server.items = [server.items.at(-1)!];
  renderInbox();
  fireEvent.click(await screen.findByRole("checkbox", { name: /^Select:/ }));
  expect(screen.getByRole("button", { name: "Continue in item" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open in Pi" }).classList.contains("btn-primary")).toBe(true);
  expect(screen.queryByRole("button", { name: "Get suggestions" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  expect(screen.queryByRole("button", { name: "Run instructions now" })).toBeNull();
});

test("Enter previews the group in Pi; chat execution needs explicit instructions", async () => {
  const server = serve(false);
  renderInbox();
  fireEvent.click(await screen.findByRole("button", { name: "Select all" }));
  expect(screen.getByRole("button", { name: "Open in Pi" }).classList.contains("btn-primary")).toBe(true);
  expect(screen.getByRole("button", { name: "Get suggestions" }).getAttribute("aria-describedby")).toBe("suggestions-hint");
  expect(screen.queryByRole("button", { name: "Run instructions now" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Options" }));
  const execute = screen.getByRole("button", { name: "Run instructions now" });
  const note = screen.getByLabelText("Note for selected items");
  fireEvent.change(note, { target: { value: "  " } });
  expect(execute.hasAttribute("disabled")).toBe(true);
  fireEvent.change(note, { target: { value: "Review together" } });
  expect(execute.hasAttribute("disabled")).toBe(false);
  fireEvent.keyDown(note, { key: "Enter" });
  await screen.findByLabelText("Prompt for agent");
  expect(server.posts.map((p) => p.path)).toEqual(["/api/items/handoff-prompt"]);
});

test("one session card can focus Pi, select its members and return one or all without merging", async () => {
  const server = serve(false);
  const pending = { status: "awaiting_approval", mode: "change", error: null } as const;
  server.items = [item(2, "failed"), item(4, "approval", pending), item(6, "approval", pending), item(8, "approval", pending)];
  for (const i of server.items) {
    i.latestHandoff = {
      id: i.id + 10, sessionId: i.id === 8 ? "other" : "shared", alive: i.id !== 8, returnedAt: null,
      tmuxTarget: "0:3", createdAt: new Date().toISOString(),
    } as NonNullable<ItemData["latestHandoff"]>;
  }
  renderInbox();
  const toggle = await screen.findByRole("button", { name: /Held by interactive Pi · 3 items/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.textContent).toContain("tmux session 0, window 3");
  expect(toggle.textContent).toContain("Owned by your Pi terminal");
  expect(screen.queryByText("See what failed")).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Focus in tmux" })));
  expect(server.posts[0].path).toBe("/api/handoffs/12/focus");
  fireEvent.click(toggle);
  expect(screen.getByText("See what failed")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
  const select = screen.getByRole("checkbox", { name: /Select all 3 items in Pi session/ });
  fireEvent.click(select);
  expect(screen.getByText("3 selected")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open in Pi" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(select);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Return item to Inbox" })[1]!));
    expect(await screen.findByRole("button", { name: /Held by interactive Pi · 2 items/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Return 2 items to Inbox" })));
    await waitFor(() => expect(screen.queryByText(/Held by interactive Pi ·/)).toBeNull());
    expect(screen.getAllByRole("button", { name: "Start" })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Return item to Inbox" })).toBeTruthy();
    expect(server.posts.slice(1)).toEqual([
      { path: "/api/handoffs/return", body: { handoffIds: [14] } },
      { path: "/api/handoffs/return", body: { handoffIds: [12, 16] } },
    ]);
  } finally {
    confirm.mockRestore();
  }
});

test("a mixed selection opens only the unclaimed work in Pi and leaves existing ownership alone", async () => {
  const server = serve(false);
  const owned = item(2, "failed");
  owned.latestHandoff = { id: 15, alive: true, returnedAt: null, tmuxTarget: "0:5" } as NonNullable<ItemData["latestHandoff"]>;
  server.items = [owned, item(9, "failed")];
  renderInbox();
  fireEvent.click(await screen.findByRole("button", { name: "Select all" }));
  expect(screen.getByText(/already with Pi will stay/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open 1 in Pi" }));
  await screen.findByRole("button", { name: "Open one Pi session" });
  expect(server.posts).toEqual([{ path: "/api/items/handoff-prompt", body: { runIds: [9], note: "", agent: null } }]);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(2);
});

test("handed-off items stay out of single, selected and all starts until explicitly returned", async () => {
  const server = serve(true);
  const pending = { status: "awaiting_approval", mode: "change", error: null } as const;
  const handed = item(10, "approval", pending);
  handed.latestHandoff = { id: 15, alive: false, returnedAt: null } as NonNullable<ItemData["latestHandoff"]>;
  server.items = [handed, item(11, "approval", pending)];
  renderInbox();
  const queue = await screen.findByRole("list", { name: "Waiting items" });
  expect(screen.getByRole("heading", { name: /Waiting for you.*1/ })).toBeTruthy();
  expect(within(queue).getByRole("button", { name: /Needs approval.*#11/ }).getAttribute("aria-current")).toBe("true");
  fireEvent.click(within(queue).getByRole("button", { name: /Held by Pi/ }));
  expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
  fireEvent.click(within(queue).getByRole("button", { name: /Needs approval.*#11/ }));
  expect(screen.getAllByRole("button", { name: "Start" })).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Start all 2" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Select all" }));
  expect(screen.getByRole("button", { name: "Start 1" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Combine 2" })).toBeNull();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Return 1 item to Inbox" })));
  expect(server.posts).toEqual([{ path: "/api/handoffs/return", body: { handoffIds: [15] } }]);
  confirm.mockRestore();
});

test("selecting multiple items lets you pick an agent/model (e.g. pi:agy), give a natural-language note, and run Triage, Action, Combine, or Start", async () => {
  const server = serve(true);
  jobs.push(
    { id: 3, name: "Support triage (Myai)", enabled: true, repoPath: "/Users/me/local_code/my-ai", watchCommand: null },
  );
  try {
    server.items.push(
      item(10, "approval", {
        jobId: 3,
        mode: "change",
        status: "awaiting_approval",
        error: null,
        payload: JSON.stringify({ title: "Myai settings permissions card" }),
      }),
      item(11, "approval", {
        jobId: 3,
        mode: "change",
        status: "awaiting_approval",
        error: null,
        payload: JSON.stringify({ title: "Myai video save stub" }),
      }),
    );
    renderInbox();
    await screen.findByText("Failed 3 times");

    // Per-repo quick-select filter appears in Waiting for you (`my-ai · 2`, `repo · 4`).
    const myaiChip = screen.getByRole("button", { name: "Select my-ai · 2", pressed: false });
    fireEvent.click(myaiChip);
    expect(myaiChip.getAttribute("aria-pressed")).toBe("true");
    const bar = screen.getByRole("region", { name: "Selected items" });
    expect(bar.textContent).toContain("2 selected");
    expect(bar.textContent).toContain("my-ai");
    expect(screen.getByRole("button", { name: "Combine 2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start 2" })).toBeTruthy();

    // Pick Pi · agy carbon from the dropdown and type a natural-language note.
    const agentSelect = await screen.findByRole("combobox", { name: "Agent for selected items" });
    await waitFor(() => expect(agentSelect.textContent).toContain("Pi · agy carbon"));
    fireEvent.change(agentSelect, { target: { value: "pi:agy carbon" } });

    const noteInput = screen.getByRole("textbox", { name: "Note for selected items" });
    fireEvent.change(noteInput, { target: { value: "Keep Full control Settings-only and reuse the shares video pipeline" } });

    // Triage runs read-only multi-item triage (`intent: "triage"`).
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Get suggestions" })));
    expect(server.posts[0]).toEqual({
      path: "/api/chats",
      body: {
        message: "Keep Full control Settings-only and reuse the shares video pipeline",
        inbox: true,
        intent: "triage",
        runIds: [10, 11],
        grantItemRepos: true,
        agent: "pi:agy carbon",
      },
    });
    expect(await screen.findByText("2 selected items")).toBeTruthy();

    // Ticking one item in my-ai offers `+1 more in my-ai`, and Combine 2 batches them into one worktree run with the note.
    fireEvent.click(screen.getByRole("checkbox", { name: "Select: Myai settings permissions card" }));
    fireEvent.click(screen.getByRole("button", { name: "+1 more in my-ai" }));
    const noteInput2 = screen.getByRole("textbox", { name: "Note for selected items" });
    fireEvent.change(noteInput2, { target: { value: "Ship both Myai fixes in one branch" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Combine 2" })));
    expect(server.posts[1]).toEqual({
      path: "/api/items/batch",
      body: {
        runIds: [10, 11],
        instructions: "Ship both Myai fixes in one branch",
        agent: "pi:agy carbon",
      },
    });
    expect((await screen.findByRole("status")).textContent).toContain("Combined 2 items into one batch run.");

    // Selecting failures and clicking Action sends `intent: "action"`.
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all 3 failures of Site sync" }));
    const noteInput3 = screen.getByRole("textbox", { name: "Note for selected items" });
    fireEvent.change(noteInput3, { target: { value: "Check why Site sync failed and fix the script" } });
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Run instructions now" })));
    expect(server.posts[2]).toEqual({
      path: "/api/chats",
      body: {
        message: "Check why Site sync failed and fix the script",
        inbox: true,
        intent: "action",
        runIds: [2, 4, 6],
        grantItemRepos: true,
        agent: "pi:agy carbon",
      },
    });
  } finally {
    jobs.splice(2);
  }
});
