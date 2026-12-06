import { ExternalLink, Plus, Sparkles, Square, X } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { ChatComposer, ChatTurnView } from "@/components/Chat";
import { FolderAccessPicker } from "@/components/FolderAccessPicker";
import { ErrorNote, Skeleton } from "@/components/ui";
import { ApiError, api } from "@/lib/api";
import { DockContext, useDockBeside } from "@/lib/dock";
import { useChat } from "@/lib/useChat";

function Suggestions({ questions, disabled, onAsk }: { questions: string[]; disabled: boolean; onAsk: (question: string) => void }) {
  if (questions.length === 0) return null;
  return (
    <ul aria-label="Suggested questions" className="grid gap-1.5">
      {questions.map((question) => (
        <li key={question}>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onAsk(question)}
            className="flex w-full items-start gap-2 rounded-[10px] border border-steel/40 px-3 py-2 text-left text-[13px] leading-snug text-bone transition-colors duration-150 hover:border-amber/60 hover:bg-channel/60 disabled:opacity-50"
          >
            <Sparkles aria-hidden className="mt-0.5 size-3.5 flex-none text-amber" />
            {question}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The conversation of the Inbox's chat, once it has one. */
function Conversation({
  chatId,
  questions,
  onGone,
  onPoint,
}: {
  chatId: number;
  questions: string[];
  /** The chat was deleted elsewhere. */
  onGone: () => void;
  onPoint: (runIds: number[] | null) => void;
}) {
  const { chat, error, setData, actionError, setActionError, deciding, secrets, decide } = useChat(chatId);
  const endRef = useRef<HTMLDivElement>(null);
  const turnCount = chat?.turns.length ?? 0;
  const gone = error instanceof ApiError && error.status === 404;
  useEffect(() => {
    if (gone) onGone();
  }, [gone, onGone]);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [turnCount]);

  if (!chat) return <div className="p-4">{error && !gone ? <ErrorNote error={error} /> : <Skeleton rows={2} />}</div>;
  const dirs = chat.allowedDirs ?? (chat.cwd ? [chat.cwd] : []);
  const send = async (message: string) => setData(await api.sendChat(chat.id, message));
  return (
    <>
      <div className="grid min-h-0 flex-1 content-start gap-6 overflow-y-auto overscroll-contain p-4">
        {chat.turns.map((turn) => (
          <ChatTurnView
            key={turn.id}
            chat={chat}
            turn={turn}
            secrets={secrets}
            deciding={deciding}
            onDecide={(t, i, d) => void decide(t, i, d)}
            onPoint={onPoint}
          />
        ))}
        <div ref={endRef} />
      </div>
      <div className="grid gap-3 border-t border-steel/40 p-4 pb-[calc(16px+var(--safe-bottom))]">
        <ErrorNote error={actionError} />
        {chat.busy ? (
          <button
            type="button"
            className="btn btn-danger justify-self-start"
            onClick={() => void api.cancelChat(chat.id).then(setData, (err: Error) => setActionError(err.message))}
          >
            <Square aria-hidden className="size-3.5" />
            Stop
          </button>
        ) : (
          <Suggestions questions={questions.slice(0, 2)} disabled={false} onAsk={(q) => void send(q).catch((err: Error) => setActionError(err.message))} />
        )}
        <FolderAccessPicker
          compact
          dirs={dirs}
          disabled={chat.busy}
          onChange={async (next) => {
            setData(await api.updateChat(chat.id, { allowedDirs: next }));
          }}
        />
        <ChatComposer
          compact
          busy={chat.busy}
          placeholder="Ask a follow-up, or for a change…"
          hint={
            dirs.length > 0
              ? "Inbox items carry outside payloads; the agent can edit files in granted folder(s) and proposes pi-jobs changes as cards."
              : undefined
          }
          onSend={send}
        />
      </div>
    </>
  );
}

/**
 * A chat about the Inbox, beside it: the agent sees everything waiting and proposes what to close,
 * approve or follow up, as cards. Pointing at a card shows the items it names.
 */
export function InboxChat({
  chatId,
  setChatId,
  questions,
  onClose,
  onPoint,
}: {
  chatId: number | null;
  setChatId: (id: number | null) => void;
  /** Questions about what is waiting now, to start from. */
  questions: string[];
  onClose: () => void;
  onPoint: (runIds: number[] | null) => void;
}) {
  const { node, occupy } = useContext(DockContext);
  const beside = useDockBeside();
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [allowedDirs, setAllowedDirs] = useState<string[]>([]);
  // The dock closes it on Escape, or a click outside, while it is over the page.
  useEffect(() => occupy(onClose), [occupy, onClose]);
  // Nothing stays pointed at once the panel is gone.
  useEffect(() => () => onPoint(null), [onPoint]);
  const forget = useCallback(() => setChatId(null), [setChatId]);
  if (!node) return null;

  const start = async (message: string) => {
    setStarting(true);
    setStartError(null);
    try {
      setChatId((await api.createChat(message, { inbox: true, ...(allowedDirs.length > 0 ? { allowedDirs } : {}) })).id);
    } finally {
      setStarting(false);
    }
  };

  return createPortal(
    <>
      <header className="flex items-center gap-1 border-b border-steel/40 py-2.5 pr-2 pl-4 pt-[calc(10px+var(--safe-top))] md:pt-2.5">
        <h2 className="mr-auto text-[14px] font-bold text-bone">Ask about the inbox</h2>
        {chatId !== null && (
          <>
            <button type="button" className="icon-btn" aria-label="New chat" title="New chat" onClick={() => setChatId(null)}>
              <Plus aria-hidden className="size-4" />
            </button>
            <Link to={`/chats/${chatId}`} className="icon-btn" aria-label="Open in Chat" title="Open in Chat">
              <ExternalLink aria-hidden className="size-4" />
            </Link>
          </>
        )}
        <button type="button" className="icon-btn" aria-label="Close chat" title="Close chat" onClick={onClose}>
          <X aria-hidden className="size-4" />
        </button>
      </header>
      {chatId === null ? (
        <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-4">
          <p className="text-[13px] leading-relaxed text-fog">
            The agent sees what is waiting for you, reads the logs and reports, and proposes what to close, start or follow up. Nothing changes
            until you apply a card.
          </p>
          <Suggestions questions={questions} disabled={starting} onAsk={(q) => void start(q).catch((err: Error) => setStartError(err.message))} />
          {startError && <ErrorNote error={startError} />}
          <FolderAccessPicker compact dirs={allowedDirs} disabled={starting} onChange={setAllowedDirs} />
          {/* Beside the page the message box takes the focus; over it (a phone), that would raise the keyboard over the suggestions. */}
          <ChatComposer
            compact
            autoFocus={beside}
            busy={starting}
            placeholder="Ask about what's waiting, or say what to clean up…"
            hint={
              allowedDirs.length > 0
                ? "Inbox items carry outside payloads; the agent can edit files in granted folder(s) and proposes pi-jobs changes as cards."
                : undefined
            }
            onSend={start}
          />
        </div>
      ) : (
        <Conversation key={chatId} chatId={chatId} questions={questions} onGone={forget} onPoint={onPoint} />
      )}
    </>,
    node,
  );
}
