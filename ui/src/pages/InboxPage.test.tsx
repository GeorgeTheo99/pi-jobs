import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { Layout } from "@/components/Layout";
import type { ItemData, ItemState, Run } from "@/lib/api";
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
  { id: 2, name: "Gateway models", enabled: true, repoPath: "/repo", watchCommand: null },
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
  vi.stubGlobal("matchMedia", () => ({ matches: wide, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const { pathname, searchParams } = new URL(url);
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      if (init.method !== "GET") state.posts.push({ path: pathname, body });
      if (pathname === "/api/health") return json({ ok: true, apiVersion: 1, version: "0.12.0", settlesInMs: 0 });
      if (pathname === "/api/jobs") return json(jobs);
      if (pathname === "/api/items") return json(searchParams.get("waiting") ? state.items.filter((i) => i.state !== "closed") : state.items);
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
      if (/^\/api\/runs\/\d+\/approve$/.test(pathname) && init.method === "POST") return json(run({ id: Number(pathname.split("/")[3]), status: "queued" }));
      if (/^\/api\/runs\/\d+\/cancel$/.test(pathname) && init.method === "POST") return json(run({ id: Number(pathname.split("/")[3]), status: "canceled" }));
      return json({ error: "Chat not found" }, 404);
    }),
  );
  return state;
}

const renderInbox = () =>
  render(
    <MemoryRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<InboxPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

afterEach(() => vi.unstubAllGlobals());

test("a job's failures wait as one card; Select all and Close N close them at once, saying what was left, and Undo reopens them", async () => {
  const server = serve(true);
  renderInbox();
  expect(await screen.findByText("Failed 3 times")).toBeTruthy();
  expect(screen.getByText("Adopt the new model?")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Selected items" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Select all" }));
  expect(screen.getByRole("region", { name: "Selected items" }).textContent).toContain("4 selected");
  expect(screen.getByRole("button", { name: "Select none" })).toBeTruthy();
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

test("on a wide screen the chat sits beside the Inbox and stays open across reloads; a chat deleted elsewhere is forgotten", async () => {
  const server = serve(true, { "pi-jobs-inbox-chat-open": "1", "pi-jobs-inbox-chat": "7" });
  renderInbox();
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
  expect(screen.getByRole("heading", { name: "Ask about the inbox" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close chat" }));
  expect(screen.queryByRole("heading", { name: "Ask about the inbox" })).toBeNull();
  expect(server.storage.has("pi-jobs-inbox-chat-open")).toBe(false);
});

test("on a narrow screen the chat is a dialog over the Inbox: it starts closed, the page is out of reach under it, and Escape closes it", async () => {
  serve(false, { "pi-jobs-inbox-chat-open": "1" });
  renderInbox();
  await screen.findByText("Failed 3 times");
  expect(screen.queryByRole("heading", { name: "Ask about the inbox" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();

  const toggle = screen.getByRole("button", { name: "Ask about it" });
  toggle.focus();
  fireEvent.click(toggle);
  const dialog = await screen.findByRole("dialog", { name: "Chat" });
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  expect(document.activeElement).toBe(dialog);
  expect(document.querySelector("main")!.hasAttribute("inert")).toBe(true);
  expect([...document.querySelectorAll("nav")].map((nav) => nav.closest("[inert]") !== null)).toEqual([true, true]);

  // Escape that ends an input method's composition isn't a close.
  fireEvent.keyDown(document, { key: "Escape", isComposing: true });
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.querySelector("main")!.hasAttribute("inert")).toBe(false);
  expect(document.activeElement).toBe(toggle);
});

test("selecting multiple items lets you pick an agent/model (e.g. pi:agy), send a chat command or How to fix, or run bulk approval actions", async () => {
  const server = serve(true);
  server.items.push(
    item(10, "approval", {
      jobId: 2,
      mode: "change",
      status: "awaiting_approval",
      error: null,
      payload: JSON.stringify({ title: "New webhook report" }),
    }),
  );
  renderInbox();
  await screen.findByText("Failed 3 times");

  // Select the 3 failing items and the waiting approval item.
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all 3 failures of Site sync" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Select: New webhook report" }));
  const bar = screen.getByRole("region", { name: "Selected items" });
  expect(bar.textContent).toContain("4 selected");
  expect(screen.getByRole("button", { name: "Start 1" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Dismiss 1" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Close 3" })).toBeTruthy();

  // Pick Pi · agy carbon from the dropdown.
  const agentSelect = await screen.findByRole("combobox", { name: "Agent for selected items" });
  await waitFor(() => expect(agentSelect.textContent).toContain("Pi · agy carbon"));
  fireEvent.change(agentSelect, { target: { value: "pi:agy carbon" } });

  // Bulk Start uses the selected agent override on waiting approval items.
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start 1" })));
  expect(server.posts[0]).toEqual({ path: "/api/runs/10/approve", body: { agent: "pi:agy carbon" } });

  // Re-select items and launch a multi-item fix chat with a command.
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all 3 failures of Site sync" }));
  const cmdInput = screen.getByRole("textbox", { name: "Chat command for selected items" });
  fireEvent.change(cmdInput, { target: { value: "Check why Site sync failed and fix the script" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send to Chat" })));

  expect(server.posts[1]).toEqual({
    path: "/api/chats",
    body: {
      message: "Check why Site sync failed and fix the script",
      inbox: true,
      runIds: [2, 4, 6],
      grantItemRepos: true,
      agent: "pi:agy carbon",
    },
  });
  // Docked InboxChat opens beside the Inbox focused on those selected items.
  expect(await screen.findByText("3 selected items")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Selected items" })).toBeNull();
});
