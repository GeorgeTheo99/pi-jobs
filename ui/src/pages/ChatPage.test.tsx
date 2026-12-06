import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { Layout } from "@/components/Layout";
import { api, type ChatWithTurns } from "@/lib/api";
import { resetChatStateForTests, setChatScroll } from "@/lib/chatState";
import { ChatPage, ChatsPage } from "./ChatPage";

const sampleChat = (overrides: Partial<ChatWithTurns> = {}): ChatWithTurns => ({
  id: 7,
  title: "Model Gateway retire fix",
  jobId: null,
  runId: null,
  inbox: false,
  cwd: null,
  agent: "pi:claude",
  sessionId: "sess-1",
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
          { path: "/", element: <div>Inbox view</div> },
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
  vi.spyOn(api, "chats").mockResolvedValue([]);
  vi.spyOn(api, "settings").mockResolvedValue({
    defaultAgent: "pi",
    agents: { pi: { command: "pi -p {prompt}" } },
    maxConcurrent: 2,
    notifyCommand: null,
    desktopNotifyCommand: null,
    publicUrl: null,
    agentInfo: [],
  });
  vi.spyOn(api, "piModels").mockResolvedValue({ models: [], error: null });
  vi.spyOn(api, "chat").mockResolvedValue(sampleChat());
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("leaving a chat to another tab and clicking Chat returns to the same chat, scroll position, and draft without a skeleton flash", async () => {
  const scrollTo = vi.fn();
  Object.defineProperty(window, "scrollTo", { value: scrollTo, writable: true });

  const { router } = renderApp(["/chats/7"]);
  await screen.findByText("Job 12 only removes the old route.");

  // Type a draft and record a scroll offset while reading the chat.
  const box = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "Can you also update the check command?" } });
  Object.defineProperty(window, "scrollY", { value: 420, writable: true, configurable: true });
  fireEvent.scroll(window);

  // Navigate away to Inbox via the nav.
  fireEvent.click(screen.getAllByRole("link", { name: /Inbox/ })[0]!);
  await screen.findByText("Inbox view");
  expect(router.state.location.pathname).toBe("/");

  // Return via the Chat nav link: should land straight back on /chats/7, immediately from cache.
  scrollTo.mockClear();
  let resolveSlowFetch!: (chat: ChatWithTurns) => void;
  vi.spyOn(api, "chat").mockImplementationOnce(
    () =>
      new Promise<ChatWithTurns>((resolve) => {
        resolveSlowFetch = resolve;
      }),
  );

  fireEvent.click(screen.getAllByRole("link", { name: /^Chat$/ })[0]!);
  expect(router.state.location.pathname).toBe("/chats/7");
  // Cached content is visible immediately (no skeleton flash) and draft is preserved.
  expect(screen.getByText("Job 12 only removes the old route.")).toBeTruthy();
  expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("Can you also update the check command?");
  expect(scrollTo).toHaveBeenCalledWith({ top: 420, behavior: "instant" });

  resolveSlowFetch(sampleChat());
  await waitFor(() => expect(api.chat).toHaveBeenCalled());
});

test("clicking All chats clears the remembered chat so returning to Chat opens the list", async () => {
  const { router } = renderApp(["/chats/7"]);
  await screen.findByText("Job 12 only removes the old route.");

  fireEvent.click(screen.getByRole("link", { name: /All chats/ }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats"));

  fireEvent.click(screen.getAllByRole("link", { name: /Inbox/ })[0]!);
  await screen.findByText("Inbox view");

  fireEvent.click(screen.getAllByRole("link", { name: /^Chat$/ })[0]!);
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

test("New chat keeps Manage pi-jobs when picking folders and supports switching to Standalone session", async () => {
  const dirChat = sampleChat({
    id: 12,
    title: "Inspect failing tests",
    mode: "directory",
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
  const createChat = vi.spyOn(api, "createChat").mockResolvedValue(dirChat);
  vi.spyOn(api, "chat").mockResolvedValue(dirChat);

  const { router } = renderApp(["/chats"]);

  // Starts in Manage pi-jobs (read-only) with folder access immediately visible.
  expect(screen.getByText("Read-only")).toBeTruthy();
  const box = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "Inspect failing tests" } });

  // Switching to Standalone session before choosing a folder disables Send.
  fireEvent.click(screen.getByRole("radio", { name: "Standalone session" }));
  expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/Choose at least one repo or folder above to start a standalone session/i)).toBeTruthy();

  // Switch back to Manage pi-jobs and pick repos: stays in manage mode (cards + folder access).
  fireEvent.click(screen.getByRole("radio", { name: "Manage pi-jobs" }));
  fireEvent.click(screen.getByRole("button", { name: /Choose repo \/ folder/ }));
  const repoBtn = await screen.findByRole("button", { name: /demo/ });
  fireEvent.click(repoBtn);
  fireEvent.click(screen.getByRole("button", { name: /^me\/local_code$/ }));
  expect(screen.getByText(/proposes pi-jobs changes as cards/i)).toBeTruthy();

  // Explicitly choose Standalone session to launch a directory chat.
  fireEvent.click(screen.getByRole("radio", { name: "Standalone session" }));
  expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByText(/Runs a standalone agent session directly in the granted folder\(s\)/i)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Send" }));

  await waitFor(() =>
    expect(createChat).toHaveBeenCalledWith("Inspect failing tests", {
      mode: "directory",
      allowedDirs: ["/Users/me/local_code/demo", "/Users/me/local_code"],
    }),
  );
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats/12"));

  // Single-chat page shows granted folders, standalone copy, and mid-chat mode switch.
  expect(screen.getAllByText(/local_code\/demo/).length).toBeGreaterThan(0);
  expect(screen.getByText(/Continues this standalone session directly in the granted folder\(s\)/i)).toBeTruthy();

  // Switching mode mid-chat keeps granted folders intact.
  const switchedChat: ChatWithTurns = { ...dirChat, mode: "manage" };
  vi.spyOn(api, "chat").mockResolvedValue(switchedChat);
  const updateChat = vi.spyOn(api, "updateChat").mockResolvedValue(switchedChat);
  fireEvent.click(screen.getByRole("radio", { name: "Manage pi-jobs" }));
  await waitFor(() => expect(updateChat).toHaveBeenCalledWith(12, { mode: "manage" }));
  expect(await screen.findByText(/proposes pi-jobs changes as cards/i)).toBeTruthy();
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
    shipCommand: null,
    releaseInstructions: null,
    verifyCommand: null,
    promoteInstructions: null,
    promoteVerifyCommand: null,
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
