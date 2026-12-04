import { ArrowLeft, MessagesSquare, Plus, Square, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ChatComposer, ChatTurnView } from "@/components/Chat";
import { ErrorNote, PageHeader, Skeleton } from "@/components/ui";
import { ApiError, agentLabel, api, type ChatWithTurns } from "@/lib/api";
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
import { relativeTime } from "@/lib/format";
import { useChat } from "@/lib/useChat";
import { useNow, usePoll, useRefreshOnChange } from "@/lib/usePoll";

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

/** Chats, newest first, and a box to start one (about a job or item when the URL says so). */
export function ChatsPage() {
  const [params] = useSearchParams();
  const jobId = params.get("jobId") ? Number(params.get("jobId")) : undefined;
  const runId = params.get("runId") ? Number(params.get("runId")) : undefined;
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
  const [agent, setAgent] = useState<string>("");
  useRefreshOnChange(refresh);
  const navigate = useNavigate();
  const now = useNow();

  useEffect(() => {
    if (jobId === undefined && runId === undefined) setLastChatId(null);
  }, [jobId, runId]);

  const placeholder =
    runId !== undefined
      ? "Ask about this item, or say what to do with it…"
      : jobId !== undefined
        ? "Ask about this job, or say what to change…"
        : "Set up a job, change one, ask why a run failed, approve what's waiting…";

  return (
    <>
      <PageHeader title="Chat" meta="Manage jobs by asking: the agent proposes, you apply." />
      <div className="grid max-w-[880px] gap-8">
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>{(jobId !== undefined || runId !== undefined) && <About jobId={jobId ?? null} runId={runId ?? null} />}</div>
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
          <ChatComposer
            key={newChatDraftKey(jobId, runId)}
            draftKey={newChatDraftKey(jobId, runId)}
            busy={false}
            autoFocus
            placeholder={placeholder}
            onSend={async (message) => {
              const chat = await api.createChat(message, { jobId, runId, ...(agent ? { agent } : {}) });
              setCachedChat(chat);
              setLastChatId(chat.id);
              navigate(`/chats/${chat.id}`);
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
                return (
                  <li key={chat.id}>
                    <Link
                      to={`/chats/${chat.id}`}
                      className="grid gap-1 rounded-[10px] border border-steel/30 bg-inkwell/40 px-4 py-3 transition-colors duration-150 hover:border-steel/60 hover:bg-inkwell/60"
                    >
                      <span className="flex items-center gap-2 text-[14px] font-semibold text-bone">
                        <MessagesSquare aria-hidden className="size-3.5 shrink-0 text-fog" />
                        <span className="truncate">{chat.title}</span>
                      </span>
                      <span className="text-[12px] text-fog">
                        {relativeTime(chat.updatedAt, now)}
                        {chat.busy && " · replying…"}
                        {pending > 0 && ` · ${pending} change${pending === 1 ? "" : "s"} to review`}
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

/** One chat: the conversation, its proposed changes as cards, and the next message. */
export function ChatPage() {
  const chatId = Number(useParams().id);
  const { chat, error, refresh, setData, actionError, setActionError, deciding, secrets, decide } = useChat(chatId);
  const navigate = useNavigate();
  const endRef = useRef<HTMLDivElement>(null);
  const restoredForRef = useRef<number | null>(null);
  const scrollToEndRef = useRef(false);
  const hasChat = chat !== null && chat.id === chatId;
  const turnCount = hasChat ? chat.turns.length : 0;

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

  return (
    <article className="grid max-w-[880px] gap-7">
      <header className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[13px] text-fog">
          <div className="flex flex-wrap items-center gap-2">
            <Link to="/chats" onClick={() => setLastChatId(null)} className="inline-flex items-center gap-1 hover:text-bone">
              <ArrowLeft aria-hidden className="size-3.5" />
              All chats
            </Link>
            <About jobId={chat.jobId} runId={chat.runId} inbox={chat.inbox} />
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
                if (!window.confirm("Delete this chat? Changes you applied stay.")) return;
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
      <ChatComposer
        key={chatDraftKey(chat.id)}
        draftKey={chatDraftKey(chat.id)}
        busy={chat.busy}
        placeholder="Reply, ask a follow-up, or ask for a change…"
        onSend={async (message) => {
          scrollToEndRef.current = true;
          updateChat(await api.sendChat(chat.id, message));
        }}
      />
      <div ref={endRef} />
    </article>
  );
}
