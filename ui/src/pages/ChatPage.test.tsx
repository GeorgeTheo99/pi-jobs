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

test("starting a directory session lets the owner pick a repository and shows directory-session UI", async () => {
  const dirChat = sampleChat({
    id: 12,
    title: "Inspect failing tests",
    cwd: "/Users/me/local_code/demo",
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
    repos: [{ path: "/Users/me/local_code/demo", label: "demo" }],
    roots: ["/Users/me/local_code"],
  });
  const createChat = vi.spyOn(api, "createChat").mockResolvedValue(dirChat);
  vi.spyOn(api, "chat").mockResolvedValue(dirChat);

  const { router } = renderApp(["/chats"]);
  fireEvent.click(screen.getByRole("radio", { name: "Directory session" }));

  // Send stays disabled until a directory is selected.
  const box = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: "Inspect failing tests" } });
  expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/Choose a repository or directory above/i)).toBeTruthy();

  // Open the path picker (defaults to Repositories tab) and choose demo.
  fireEvent.click(screen.getByRole("button", { name: /Choose/ }));
  const repoBtn = await screen.findByRole("button", { name: /demo/ });
  fireEvent.click(repoBtn);

  expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByText(/Runs a normal agent session directly in this directory/i)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(createChat).toHaveBeenCalledWith("Inspect failing tests", { cwd: "/Users/me/local_code/demo" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/chats/12"));

  // Single-chat header shows the directory chip and directory-session composer copy.
  expect(screen.getByText("/Users/me/local_code/demo")).toBeTruthy();
  expect(screen.getByText(/Continues this session directly in the directory/i)).toBeTruthy();
  expect(screen.queryByText(/nothing runs until you click Apply/i)).toBeNull();
});

test("directory chats show their folder in Recent chats and confirm that files stay untouched on delete", async () => {
  const dirChat = sampleChat({
    id: 15,
    title: "Refactor parser",
    cwd: "/Users/me/local_code/demo",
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
  expect(confirm).toHaveBeenCalledWith("Delete this chat? Files in the directory stay untouched.");
});
