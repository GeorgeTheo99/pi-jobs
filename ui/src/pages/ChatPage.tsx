import { ArrowLeft, Folder, Lock, MessagesSquare, Plus, Square, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ChatComposer, ChatTurnView } from "@/components/Chat";
import { FolderAccessPicker } from "@/components/FolderAccessPicker";
import { ErrorNote, PageHeader, Skeleton } from "@/components/ui";
import { ApiError, agentLabel, api, type Chat, type ChatMode, type ChatWithTurns } from "@/lib/api";
import {
  chatDraftKey,
  clearCachedChat,
  getCachedChats,
  getChatScroll,
  newChatDraftKey,
  setCachedChat,
  setCachedChats,
  setChatScroll,
  setLastChatId,
} from "@/lib/chatState";
import { relativeTime, shortDirPath } from "@/lib/format";
import { useChat } from "@/lib/useChat";
import { useNow, usePoll, useRefreshOnChange } from "@/lib/usePoll";

function chatDirs(chat: Pick<Chat, "cwd" | "allowedDirs">): string[] {
  if (chat.allowedDirs && chat.allowedDirs.length > 0) return chat.allowedDirs;
  return chat.cwd ? [chat.cwd] : [];
}

function chatMode(chat: Pick<Chat, "mode" | "cwd">): "manage" | "directory" {
  return chat.mode ?? (chat.cwd ? "directory" : "manage");
}

/** Resolves the repository/folder of a chat's job or run so FolderAccessPicker can offer a one-click grant. */
function useSuggestedRepo(jobId: number | null | undefined, runId: number | null | undefined): string | null {
  const [repoPath, setRepoPath] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    const load = async () => {
      try {
        if (jobId != null && Number.isInteger(jobId) && jobId > 0) {
          const job = await api.job(jobId);
          if (!stale) setRepoPath(job.repoPath || null);
          return;
        }
        if (runId != null && Number.isInteger(runId) && runId > 0) {
          const run = await api.run(runId);
          if (stale) return;
          const job = await api.job(run.jobId);
          if (!stale) setRepoPath(job.repoPath || null);
          return;
        }
      } catch {
        // Optional convenience suggestion; ignore lookup errors.
      }
      if (!stale) setRepoPath(null);
    };
    void load();
    return () => {
      stale = true;
    };
  }, [jobId, runId]);
  return repoPath;
}

/** What a chat is about, as a link: the Inbox, a job or an item. */
function About({ jobId, runId, inbox = false }: { jobId: number | null; runId: number | null; inbox?: boolean }) {
  if (inbox)
    return (
      <Link to="/" className="chip hover:text-bone">
        About the Inbox
      </Link>
    );
  if (runId !== null)
    return (
      <Link to={`/runs/${runId}`} className="chip hover:text-bone">
        About the item of run #{runId}
      </Link>
    );
  if (jobId !== null)
    return (
      <Link to={`/jobs/${jobId}`} className="chip hover:text-bone">
        About job #{jobId}
      </Link>
    );
  return null;
}

/** Chats, newest first, and a box to start one (read-only management, or with direct access to any repos/folders). */
export function ChatsPage() {
  const [params] = useSearchParams();
  const jobId = params.get("jobId") ? Number(params.get("jobId")) : undefined;
  const runId = params.get("runId") ? Number(params.get("runId")) : undefined;
  const urlCwd = params.get("cwd") ?? "";
  const scopedToItem = jobId !== undefined || runId !== undefined;
  const {
    data: chats,
    error,
    refresh,
  } = usePoll(api.chats, (latest) => (latest?.some((c) => c.busy) ? 3000 : 10_000), [], {
    initialData: getCachedChats,
    onData: setCachedChats,
  });
  const { data: settings } = usePoll(api.settings, null);
  const { data: piModels } = usePoll(api.piModels, null);
  const [mode, setMode] = useState<ChatMode>(() => (!scopedToItem && urlCwd.trim() ? "directory" : "manage"));
  const [allowedDirs, setAllowedDirs] = useState<string[]>(() => (urlCwd.trim() ? [urlCwd.trim()] : []));
  const [prevUrlCwd, setPrevUrlCwd] = useState(urlCwd);
  const [dirsError, setDirsError] = useState<string | null>(null);
  const [agent, setAgent] = useState<string>("");
  const suggestedDir = useSuggestedRepo(jobId, runId);
  useRefreshOnChange(refresh);
  const navigate = useNavigate();
  const now = useNow();

  if (urlCwd !== prevUrlCwd) {
    setPrevUrlCwd(urlCwd);
    if (urlCwd.trim()) {
      setAllowedDirs([urlCwd.trim()]);
      if (!scopedToItem) setMode("directory");
      setDirsError(null);
    }
  }

  useEffect(() => {
    if (jobId === undefined && runId === undefined) setLastChatId(null);
  }, [jobId, runId]);

  const hasFolders = allowedDirs.length > 0;
  const isDirectory = !scopedToItem && mode === "directory";
  const missingRequiredDir = isDirectory && !hasFolders;
  const placeholder =
    runId !== undefined
      ? hasFolders
        ? "Ask about this item, or tell the agent what to fix in the granted folder(s)…"
        : "Ask about this item, or say what to do with it…"
      : jobId !== undefined
        ? hasFolders
          ? "Ask about this job, or tell the agent what to fix in the granted folder(s)…"
          : "Ask about this job, or say what to change…"
        : isDirectory
          ? "Ask a question, investigate a bug, or ask the agent to make changes in the granted folder(s)…"
          : hasFolders
            ? "Set up or update jobs, or ask the agent to edit files in the granted folder(s)…"
            : "Set up a job, change one, ask why a run failed, approve what's waiting…";
  const composerHint = isDirectory
    ? hasFolders
      ? "Runs a standalone agent session directly in the granted folder(s) — edits files and runs commands (no pi-jobs action cards)."
      : "Choose at least one repo or folder above to start a standalone session."
    : hasFolders
      ? "The agent can edit files and run commands in the granted folder(s), and proposes pi-jobs changes as cards."
      : "Read-only — the agent proposes changes as cards; choose a repo or folder above to let it edit files directly.";

  return (
    <>
      <PageHeader title="Chat" meta="Manage pi-jobs with proposed cards, or run a standalone session in any repo or folder." />
      <div className="grid max-w-[880px] gap-8">
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              {scopedToItem ? (
                <About jobId={jobId ?? null} runId={runId ?? null} />
              ) : (
                <div role="radiogroup" aria-label="Chat mode" className="segmented">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={mode === "manage"}
                    onClick={() => {
                      setMode("manage");
                      setDirsError(null);
                    }}
                  >
                    Manage pi-jobs
                  </button>
                  <button type="button" role="radio" aria-checked={mode === "directory"} onClick={() => setMode("directory")}>
                    Standalone session
                  </button>
                </div>
              )}
            </div>
            {settings && (Object.keys(settings.agents).length > 1 || (piModels?.models.length ?? 0) > 0) && (
              <label className="flex items-center gap-2 text-[12px] text-fog">
                Agent
                <select className="field w-auto py-1 text-[13px]" value={agent} onChange={(e) => setAgent(e.target.value)}>
                  <option value="">Default ({agentLabel(settings.defaultAgent)})</option>
                  {Object.keys(settings.agents).map((id) => (
                    <option key={id} value={id}>
                      {agentLabel(id)}
                    </option>
                  ))}
                  {(piModels?.models.length ?? 0) > 0 && (
                    <optgroup label="Pi on a model">
                      {piModels!.models.map((m) => (
                        <option key={m.alias} value={`pi:${m.alias}`}>
                          {agentLabel(`pi:${m.alias}`)}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </label>
            )}
          </div>
          <FolderAccessPicker
            dirs={allowedDirs}
            suggestedDir={suggestedDir}
            error={dirsError}
            onChange={(next) => {
              setAllowedDirs(next);
              setDirsError(null);
            }}
          />
          <ChatComposer
            key={newChatDraftKey(jobId, runId)}
            draftKey={newChatDraftKey(jobId, runId)}
            busy={false}
            disabled={missingRequiredDir}
            autoFocus
            placeholder={placeholder}
            hint={composerHint}
            onSend={async (message) => {
              setDirsError(null);
              try {
                const chat = await api.createChat(message, {
                  ...(scopedToItem ? { jobId, runId } : { mode }),
                  ...(allowedDirs.length > 0 ? { allowedDirs } : {}),
                  ...(agent ? { agent } : {}),
                });
                setCachedChat(chat);
                setLastChatId(chat.id);
                navigate(`/chats/${chat.id}`);
              } catch (err) {
                if (err instanceof ApiError) {
                  const fieldErr = err.fields.allowedDirs ?? err.fields.cwd;
                  if (fieldErr) setDirsError(fieldErr);
                }
                throw err;
              }
            }}
          />
        </div>
        <section aria-label="Chats" className="grid gap-2">
          <h2 className="section-label">Recent chats</h2>
          <ErrorNote error={error} />
          {!chats ? (
            <Skeleton rows={3} />
          ) : chats.length === 0 ? (
            <p className="text-[14px] text-fog">No chats yet.</p>
          ) : (
            <ul className="grid gap-2">
              {chats.map((chat) => {
                const pending = chat.lastTurn?.actions.filter((a) => a.status === "proposed").length ?? 0;
                const dirs = chatDirs(chat);
                return (
                  <li key={chat.id}>
                    <Link
                      to={`/chats/${chat.id}`}
                      className="grid gap-1 rounded-[10px] border border-steel/30 bg-inkwell/40 px-4 py-3 transition-colors duration-150 hover:border-steel/60 hover:bg-inkwell/60"
                    >
                      <span className="flex items-center gap-2 text-[14px] font-semibold text-bone">
                        {dirs.length > 0 ? (
                          <Folder aria-hidden className="size-3.5 shrink-0 text-amber" />
                        ) : (
                          <MessagesSquare aria-hidden className="size-3.5 shrink-0 text-fog" />
                        )}
                        <span className="truncate">{chat.title}</span>
                      </span>
                      <span className="text-[12px] text-fog">
                        {relativeTime(chat.updatedAt, now)}
                        {chat.busy && " · replying…"}
                        {pending > 0 && ` · ${pending} change${pending === 1 ? "" : "s"} to review`}
                        {dirs.length > 0 && (
                          <span className="font-mono" title={dirs.join(", ")}>
                            {" · "}
                            {shortDirPath(dirs[0]!)}
                            {dirs.length > 1 ? ` +${dirs.length - 1}` : ""}
                          </span>
                        )}
                        {chat.inbox && " · the Inbox"}
                        {chat.jobId !== null && ` · job #${chat.jobId}`}
                        {chat.runId !== null && ` · run #${chat.runId}`}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

/** One chat: the conversation, its proposed changes as cards, folder access controls, and the next message. */
export function ChatPage() {
  const chatId = Number(useParams().id);
  const { chat, error, refresh, setData, actionError, setActionError, deciding, secrets, decide } = useChat(chatId);
  const navigate = useNavigate();
  const endRef = useRef<HTMLDivElement>(null);
  const restoredForRef = useRef<number | null>(null);
  const scrollToEndRef = useRef(false);
  const hasChat = chat !== null && chat.id === chatId;
  const turnCount = hasChat ? chat.turns.length : 0;
  const suggestedDir = useSuggestedRepo(hasChat ? chat.jobId : null, hasChat ? chat.runId : null);
  const [savingMode, setSavingMode] = useState(false);

  useEffect(() => {
    if (Number.isInteger(chatId) && chatId > 0) setLastChatId(chatId);
  }, [chatId]);

  useEffect(() => {
    if (error instanceof ApiError && error.status === 404) clearCachedChat(chatId);
  }, [chatId, error]);

  // Restore saved scroll position once the chat content is mounted, before paint, without jumping to the bottom.
  useLayoutEffect(() => {
    if (!hasChat || restoredForRef.current === chatId) return;
    restoredForRef.current = chatId;
    const saved = getChatScroll(chatId);
    window.scrollTo?.({ top: saved ?? 0, behavior: "instant" });
  }, [chatId, hasChat]);

  // Record scroll position while reading so leaving and coming back returns to the exact spot.
  useEffect(() => {
    if (!hasChat) return;
    const onScroll = () => {
      if (restoredForRef.current === chatId) setChatScroll(chatId, window.scrollY);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (restoredForRef.current === chatId) setChatScroll(chatId, window.scrollY);
      window.removeEventListener("scroll", onScroll);
    };
  }, [chatId, hasChat]);

  // Only scroll to the end when the owner just sent a new message in this chat.
  useEffect(() => {
    if (!scrollToEndRef.current || !hasChat) return;
    scrollToEndRef.current = false;
    endRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
  }, [hasChat, turnCount]);

  if (error && !hasChat) {
    return (
      <div className="grid max-w-[880px] gap-4">
        <ErrorNote error={error} />
        <div>
          <Link to="/chats" onClick={() => setLastChatId(null)} className="btn btn-ghost">
            <ArrowLeft aria-hidden className="size-3.5" />
            All chats
          </Link>
        </div>
      </div>
    );
  }
  if (!hasChat) return <Skeleton rows={4} />;

  const updateChat = (next: ChatWithTurns) => {
    setCachedChat(next);
    setData(next);
  };
  const dirs = chatDirs(chat);
  const mode = chatMode(chat);
  const unscoped = chat.jobId === null && chat.runId === null && !chat.inbox;
  const isDirectorySession = mode === "directory" && dirs.length > 0;
  const switchMode = async (next: ChatMode) => {
    if (next === mode || chat.busy || savingMode) return;
    setSavingMode(true);
    setActionError(null);
    try {
      updateChat(await api.updateChat(chat.id, { mode: next }));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMode(false);
    }
  };
  const composerHint = isDirectorySession
    ? "Continues this standalone session directly in the granted folder(s) — the agent can edit files and run commands (no pi-jobs cards)."
    : dirs.length > 0
      ? "The agent can edit files and run commands in the granted folder(s), and proposes pi-jobs changes as cards."
      : "Read-only — the agent proposes changes as cards. Grant folder access above to let it edit files directly.";

  return (
    <article className="grid max-w-[880px] gap-7">
      <header className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[13px] text-fog">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Link to="/chats" onClick={() => setLastChatId(null)} className="inline-flex items-center gap-1 hover:text-bone">
              <ArrowLeft aria-hidden className="size-3.5" />
              All chats
            </Link>
            <About jobId={chat.jobId} runId={chat.runId} inbox={chat.inbox} />
            {dirs.length > 0 ? (
              dirs.map((dir) => (
                <span key={dir} className="chip max-w-full font-mono" title={dir}>
                  <Folder aria-hidden className="size-3 shrink-0 text-amber" />
                  <span className="truncate">{dirs.length === 1 ? dir : shortDirPath(dir)}</span>
                </span>
              ))
            ) : (
              <span className="chip">
                <Lock aria-hidden className="size-3 shrink-0 text-fog" />
                Read-only
              </span>
            )}
            <span className="chip">{agentLabel(chat.agent)}</span>
          </div>
          <Link to="/chats" onClick={() => setLastChatId(null)} className="btn btn-ghost btn-sm">
            <Plus aria-hidden className="size-3.5" />
            New chat
          </Link>
        </div>
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <h1 className="run-title min-w-0 flex-1 break-words">{chat.title}</h1>
          {chat.busy ? (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void api.cancelChat(chat.id).then(refresh, (err: Error) => setActionError(err.message))}
            >
              <Square aria-hidden className="size-3.5" />
              Stop
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                const message =
                  dirs.length > 0
                    ? "Delete this chat? Files in the granted folders stay untouched."
                    : "Delete this chat? Changes you applied stay.";
                if (!window.confirm(message)) return;
                void api.deleteChat(chat.id).then(
                  () => {
                    clearCachedChat(chat.id);
                    navigate("/chats");
                  },
                  (err: Error) => setActionError(err.message),
                );
              }}
            >
              <Trash2 aria-hidden className="size-3.5" />
              Delete
            </button>
          )}
        </div>
      </header>
      <ErrorNote error={actionError} />
      <section aria-label="Conversation" className="grid gap-7">
        {chat.turns.map((turn) => (
          <ChatTurnView key={turn.id} chat={chat} turn={turn} secrets={secrets} deciding={deciding} onDecide={(t, i, d) => void decide(t, i, d)} />
        ))}
      </section>
      <div className="grid gap-3">
        {unscoped && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div role="radiogroup" aria-label="Chat mode" className="segmented">
              <button
                type="button"
                role="radio"
                aria-checked={mode === "manage"}
                disabled={chat.busy || savingMode}
                onClick={() => void switchMode("manage")}
              >
                Manage pi-jobs
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mode === "directory"}
                disabled={chat.busy || savingMode || dirs.length === 0}
                title={dirs.length === 0 ? "Grant at least one folder below to switch to Standalone session" : undefined}
                onClick={() => void switchMode("directory")}
              >
                Standalone session
              </button>
            </div>
            <span className="text-[12px] text-fog">
              {mode === "directory" ? "Standalone session (no pi-jobs cards)" : "Includes pi-jobs state & action cards"}
            </span>
          </div>
        )}
        <FolderAccessPicker
          dirs={dirs}
          suggestedDir={suggestedDir}
          disabled={chat.busy || savingMode}
          onChange={async (next) => {
            updateChat(await api.updateChat(chat.id, { allowedDirs: next }));
          }}
        />
        <ChatComposer
          key={chatDraftKey(chat.id)}
          draftKey={chatDraftKey(chat.id)}
          busy={chat.busy}
          placeholder={
            dirs.length > 0
              ? "Reply, ask a follow-up, or give the next instruction…"
              : "Reply, ask a follow-up, or ask for a change…"
          }
          hint={composerHint}
          onSend={async (message) => {
            scrollToEndRef.current = true;
            updateChat(await api.sendChat(chat.id, message));
          }}
        />
      </div>
      <div ref={endRef} />
    </article>
  );
}
