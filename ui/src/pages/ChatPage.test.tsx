import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { Layout } from "@/components/Layout";
import { ApiError, api, type ChatWithTurns } from "@/lib/api";
import { resetChatStateForTests, setChatScroll } from "@/lib/chatState";
import { ChatPage, ChatsPage } from "./ChatPage";
import { SessionsPage } from "./SessionsPage";

const sampleChat = (overrides: Partial<ChatWithTurns> = {}): ChatWithTurns => ({
  id: 7,
  title: "Model Gateway retire fix",
  jobId: null,
  runId: null,
  inbox: false,
  cwd: null,
  agent: "pi:claude",
  sessionId: "sess-1",
  scratchDir: "~/.local/state/pi-jobs/chats/chat-7",
  createdAt: "2026-12-04T18:45:44.000Z",
  updatedAt: "2026-12-04T19:07:04.000Z",
  busy: false,
  turns: [
    {
      id: 9,
      chatId: 7,
      message: "Why did retiring qwen not install the replacement?",
      reply: "Job 12 only removes the old route.",
      actions: [],
      status: "succeeded",
      error: null,
      exitCode: 0,
      createdAt: "2026-12-04T18:45:44.000Z",
      startedAt: "2026-12-04T18:45:44.000Z",
      finishedAt: "2026-12-04T18:46:00.000Z",
    },
  ],
  ...overrides,
});

function renderApp(initialEntries: string[]) {
  const router = createMemoryRouter(
    [
      {
        element: <Layout />,
        children: [
          { path: "/inbox", element: <div>Inbox view</div> },
          { path: "/sessions", element: <SessionsPage /> },
          { path: "/chats", element: <ChatsPage /> },
          { path: "/chats/:id", element: <ChatPage /> },
          { path: "/jobs", element: <div>Jobs view</div> },
          { path: "/settings", element: <div>Settings view</div> },
        ],
      },
    ],
    { initialEntries },
  );
  return { router, ...render(<RouterProvider router={router} />) };
}

beforeEach(() => {
  resetChatStateForTests();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  vi.spyOn(api, "items").mockResolvedValue([]);
  vi.spyOn(api, "findings").mockResolvedValue([]);
  vi.spyOn(api, "jobs").mockResolvedValue([]);
  vi.spyOn(api, "outcomes").mockResolvedValue([]);
  vi.spyOn(api, "managerAttention").mockResolvedValue({ name: "Chief of Staff", latest: 0, waiting: false, busy: false, heartbeat: false, autonomous: false, lastCheck: null });
  vi.spyOn(api, "channels").mockResolvedValue([]);
  vi.spyOn(api, "chats").mockResolvedValue([]);
  vi.spyOn(api, "handoffs").mockResolvedValue([]);
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi",
    agents: { pi: { command: "pi -p {prompt}" } },
    maxConcurrent: 2,
    notifyCommand: null,
    desktopNotifyCommand: null,
    chatScratchDir: "~/.local/state/pi-jobs/chats",
    publicUrl: null,
    agentInfo: [],
  });
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });
  vi.spyOn(api, "chat").mockResolvedValue(sampleChat());
});

afterEach(() => {
  vi.restoreAllMocks();
});

function openSessions() {
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  fireEvent.click(screen.getByRole("option", { name: "Sessions" }));
}

test("Sessions resumes the last chat with its scroll position and draft without a skeleton flash", async () => {
  const scrollTo = vi.fn();
  Object.defineProperty(window, "scrollTo", { value: scrollTo, writable: true });

  const { router } = renderApp(["/chats/7"]);
  await screen.findByText("Job 12 only removes the old route.");
  // With no folder granted, the header says where the chat runs.
  expect(screen.getByText("~/.local/state/pi-jobs/chats/chat-7")).toBeTruthy();

  // Type a draft and record a scroll offset while reading the chat.
  const box = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "Can you also update the check command?" } });
  Object.defineProperty(window, "scrollY", { value: 420, writable: true, configurable: true });
  fireEvent.scroll(window);

  // Navigate away to Inbox via the nav.
  fireEvent.click(screen.getAllByRole("link", { name: /Inbox/ })[0]!);
  await screen.findByText("Inbox view");
  expect(router.state.location.pathname).toBe("/inbox");

  // The Sessions page offers an explicit shortcut to the last chat.
  scrollTo.mockClear();
  let resolveSlowFetch!: (chat: ChatWithTurns) => void;
  vi.spyOn(api, "chat").mockImplementationOnce(
    () =>
      new Promise<ChatWithTurns>((resolve) => {
        resolveSlowFetch = resolve;
      }),
  );

  openSessions();
  fireEvent.click(await screen.findByRole("link", { name: "Resume chat" }));
  expect(router.state.location.pathname).toBe("/chats/7");
  // Cached content is visible immediately (no skeleton flash) and draft is preserved.
  expect(screen.getByText("Job 12 only removes the old route.")).toBeTruthy();
  expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("Can you also update the check command?");
  expect(scrollTo).toHaveBeenCalledWith({ top: 420, behavior: "instant" });

  resolveSlowFetch(sampleChat());
  await waitFor(() => expect(api.chat).toHaveBeenCalled());
});

test("clicking All chats clears the remembered chat in Sessions", async () => {
  const { router } = renderApp(["/chats/7"]);
  await screen.findByText("Job 12 only removes the old route.");

  fireEvent.click(screen.getByRole("link", { name: /All chats/ }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats"));

  fireEvent.click(screen.getAllByRole("link", { name: /Inbox/ })[0]!);
  await screen.findByText("Inbox view");

  openSessions();
  await screen.findByRole("link", { name: "New chat" });
  expect(screen.queryByRole("link", { name: "Resume chat" })).toBeNull();
  fireEvent.click(screen.getByRole("link", { name: "New chat" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats"));
});

test("loading a chat restores saved scroll instead of forcing scrollIntoView to the bottom", async () => {
  setChatScroll(7, 250);
  const scrollTo = vi.fn();
  const scrollIntoView = vi.fn();
  Object.defineProperty(window, "scrollTo", { value: scrollTo, writable: true });
  Element.prototype.scrollIntoView = scrollIntoView;

  renderApp(["/chats/7"]);
  await screen.findByText("Job 12 only removes the old route.");

  expect(scrollTo).toHaveBeenCalledWith({ top: 250, behavior: "instant" });
  expect(scrollIntoView).not.toHaveBeenCalled();
});

test("New chat uses one unified flow with nested folder tree and starts a chat with granted folders", async () => {
  const folderChat = sampleChat({
    id: 12,
    title: "Inspect failing tests",
    mode: "manage",
    cwd: "/Users/me/local_code/demo",
    allowedDirs: ["/Users/me/local_code/demo", "/Users/me/local_code"],
    turns: [
      {
        id: 21,
        chatId: 12,
        message: "Inspect failing tests",
        reply: "All 4 tests pass now.",
        actions: [],
        status: "succeeded",
        error: null,
        exitCode: 0,
        createdAt: "2026-12-04T19:00:00.000Z",
        startedAt: "2026-12-04T19:00:00.000Z",
        finishedAt: "2026-12-04T19:00:12.000Z",
      },
    ],
  });
  vi.spyOn(api, "repos").mockResolvedValue({
    repos: [
      { path: "/Users/me/local_code/demo", label: "demo" },
      { path: "/Users/me/local_code/my-ai", label: "my-ai" },
    ],
    roots: ["/Users/me/local_code"],
  });
  vi.spyOn(api, "dirs").mockResolvedValue({
    path: "/Users/me/local_code",
    parent: "/Users/me",
    isGit: false,
    roots: [
      { label: "~/local_code", path: "/Users/me/local_code" },
      { label: "~", path: "/Users/me" },
    ],
    entries: [
      { name: "demo", path: "/Users/me/local_code/demo", isGit: true },
      { name: "my-ai", path: "/Users/me/local_code/my-ai", isGit: true },
    ],
  });
  const createChat = vi.spyOn(api, "createChat").mockResolvedValue(folderChat);
  vi.spyOn(api, "chat").mockResolvedValue(folderChat);

  const { router } = renderApp(["/chats"]);

  // Single unified chat: no mode toggle, starts Read-only with default scratch dir shown.
  expect(screen.queryByRole("radiogroup", { name: "Chat mode" })).toBeNull();
  expect(screen.getByText("Read-only")).toBeTruthy();
  expect(await screen.findByText("~/.local/state/pi-jobs/chats/chat-<id>")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /Choose folder/ }));
  const demoBtn = await screen.findByRole("button", { name: /^demo/ });
  fireEvent.click(demoBtn);
  fireEvent.click(screen.getByRole("button", { name: /Allow this folder/ }));
  expect(screen.getByText(/proposes pi-jobs changes as cards/i)).toBeTruthy();

  const box = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "Inspect failing tests" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));

  await waitFor(() =>
    expect(createChat).toHaveBeenCalledWith("Inspect failing tests", {
      allowedDirs: ["/Users/me/local_code/demo", "/Users/me/local_code"],
    }),
  );
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats/12"));

  // Single-chat page shows granted folders and unified composer copy (no mode toggle).
  expect(screen.queryByRole("radiogroup", { name: "Chat mode" })).toBeNull();
  expect(screen.getAllByText(/local_code\/demo/).length).toBeGreaterThan(0);
  expect(screen.getByText(/proposes pi-jobs changes as cards/i)).toBeTruthy();
});

test("an active job chat offers one-click access to the job's repo and updates folder access mid-conversation", async () => {
  const jobChat = sampleChat({
    id: 20,
    title: "Why did run #62 fail?",
    jobId: 11,
    mode: "manage",
    cwd: null,
    allowedDirs: [],
  });
  const grantedChat: ChatWithTurns = {
    ...jobChat,
    cwd: "/Users/me/local_code/my-ai",
    allowedDirs: ["/Users/me/local_code/my-ai"],
  };
  vi.spyOn(api, "chat").mockResolvedValue(jobChat);
  vi.spyOn(api, "job").mockResolvedValue({
    id: 11,
    name: "Publish my-ai",
    folder: null,
    kind: "command",
    repoPath: "/Users/me/local_code/my-ai",
    baseRef: "",
    prompt: "",
    command: "scripts/publish-myai.sh",
    agent: null,
    schedule: null,
    webhookToken: null,
    timeoutMinutes: 30,
    checkCommand: null,
    pushBranch: false,
    catchUp: true,
    retries: 0,
    watchCommand: null,
    watchCheckedAt: null,
    watchError: null,
    approveRuns: false,
    proposeBeforeApproval: false,
    releaseInstructions: null,
    verifyCommand: null,
    autoRelease: false,
    enabled: true,
    lastFiredAt: null,
    effectiveAgent: "pi",
    nextRunAt: null,
    lastRun: null,
    webhookPath: "/api/hooks/11",
    createdAt: "2026-12-04T18:00:00.000Z",
    updatedAt: "2026-12-04T18:00:00.000Z",
  });
  const updateChat = vi.spyOn(api, "updateChat").mockResolvedValue(grantedChat);

  renderApp(["/chats/20"]);
  const allowBtn = await screen.findByRole("button", { name: /Allow my-ai/ });
  fireEvent.click(allowBtn);

  await waitFor(() => expect(updateChat).toHaveBeenCalledWith(20, { allowedDirs: ["/Users/me/local_code/my-ai"] }));
  expect(await screen.findByText(/The agent can edit files and run commands in the granted folder\(s\), and proposes pi-jobs changes as cards/i)).toBeTruthy();
});

test("directory chats show their folder in Recent chats and confirm that files stay untouched on delete", async () => {
  const dirChat = sampleChat({
    id: 15,
    title: "Refactor parser",
    mode: "directory",
    cwd: "/Users/me/local_code/demo",
    allowedDirs: ["/Users/me/local_code/demo"],
  });
  vi.spyOn(api, "chats").mockResolvedValue([{ ...dirChat, lastTurn: dirChat.turns[0]! }]);
  vi.spyOn(api, "chat").mockResolvedValue(dirChat);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

  renderApp(["/chats"]);
  await screen.findByText("Refactor parser");
  expect(screen.getByText(/local_code\/demo/)).toBeTruthy();

  fireEvent.click(screen.getByRole("link", { name: /Refactor parser/ }));
  await screen.findByText("/Users/me/local_code/demo");
  fireEvent.click(screen.getByRole("button", { name: /Delete/ }));
  expect(confirm).toHaveBeenCalledWith("Delete this chat? Files in the granted folders stay untouched.");
});

test("starts a run-scoped chat with folder access and two-word Pi Antigravity alias pi:agy neon, and surfaces specific agent errors", async () => {
  vi.spyOn(api, "piModels").mockResolvedValue({
    models: [
      { alias: "agy neon", aliases: [], name: "Gemini 4 Neon · Google Antigravity (agy)", group: "direct", default: false },
    ],
    error: null,
  });
  vi.spyOn(api, "run").mockResolvedValue({
    id: 82,
    jobId: 7,
    trigger: "watch",
    status: "succeeded",
    agent: "pi:claude",
    payload: null,
    attempt: 1,
    retryOf: null,
    notBefore: null,
    followUpOf: 81,
    instructions: null,
    mode: "propose",
    itemId: 81,
    sessionId: null,
    repliedAt: null,
    closedAt: null,
    branch: null,
    worktree: null,
    baseCommit: null,
    headCommit: null,
    commits: 0,
    exitCode: 0,
    checkStatus: null,
    pushedTo: null,
    stillToShip: null,
    error: null,
    createdAt: "2026-12-10T06:11:43.952Z",
    startedAt: "2026-12-10T06:11:44.000Z",
    finishedAt: "2026-12-10T06:12:00.000Z",
  });
  vi.spyOn(api, "job").mockResolvedValue({
    id: 7,
    name: "Support triage (Home Server)",
    folder: null,
    kind: "agent",
    repoPath: "/Users/me/local_code/home-server",
    baseRef: "main",
    prompt: "Triage",
    command: null,
    agent: "pi:claude",
    schedule: null,
    webhookToken: null,
    timeoutMinutes: 60,
    checkCommand: null,
    pushBranch: false,
    catchUp: true,
    retries: 2,
    watchCommand: null,
    watchCheckedAt: null,
    watchError: null,
    approveRuns: true,
    proposeBeforeApproval: true,
    releaseInstructions: null,
    verifyCommand: null,
    autoRelease: false,
    enabled: true,
    lastFiredAt: null,
    effectiveAgent: "pi:claude",
    nextRunAt: null,
    lastRun: null,
    webhookPath: "/api/hooks/7",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });

  const agyChat = sampleChat({
    id: 88,
    title: "lets resolve it",
    runId: 82,
    mode: "manage",
    cwd: "/Users/me/local_code/home-server",
    allowedDirs: ["/Users/me/local_code/home-server"],
    agent: "pi:agy neon",
  });
  const createChat = vi
    .spyOn(api, "createChat")
    .mockRejectedValueOnce(new ApiError(400, "Fix the highlighted fields", { agent: 'Pi has no model alias "agy gone"' }))
    .mockResolvedValueOnce(agyChat);
  vi.spyOn(api, "chat").mockResolvedValue(agyChat);

  const { router } = renderApp(["/chats?runId=82"]);
  const allowBtn = await screen.findByRole("button", { name: /Allow home-server/ });
  fireEvent.click(allowBtn);

  const agentSelect = await screen.findByRole("combobox", { name: "Launcher" });
  expect(await screen.findByRole("option", { name: /Pi · agy neon/ })).toBeTruthy();
  fireEvent.change(agentSelect, { target: { value: "pi:agy neon" } });

  const box = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "lets resolve it" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));

  // First attempt tests field-level error highlighting instead of an opaque message.
  expect((await screen.findAllByText(/Pi has no model alias "agy gone"/)).length).toBeGreaterThan(0);
  expect(agentSelect.getAttribute("aria-invalid")).toBe("true");

  // Second attempt succeeds with runId + mounted folder + pi:agy neon.
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() =>
    expect(createChat).toHaveBeenLastCalledWith("lets resolve it", {
      runId: 82,
      allowedDirs: ["/Users/me/local_code/home-server"],
      agent: "pi:agy neon",
    }),
  );
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats/88"));
});
