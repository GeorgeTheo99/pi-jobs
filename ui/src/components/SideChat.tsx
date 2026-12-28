import { ExternalLink, Layers, Plus, Sparkles, Square, X } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { AgentSelect } from "@/components/AgentSelect";
import { ChatComposer, ChatTurnView } from "@/components/Chat";
import { FolderAccessPicker } from "@/components/FolderAccessPicker";
import { ErrorNote, Skeleton } from "@/components/ui";
import { ApiError, agentLabel, api, type AgentId, type ChatIntent, type Finding } from "@/lib/api";
import { chatDraftKey, newChatDraftKey } from "@/lib/chatState";
import { DockContext, OpenChatContext, useDockBeside } from "@/lib/dock";
import { useChat } from "@/lib/useChat";
import { usePoll } from "@/lib/usePoll";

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

type Scope =
  | { runId: number; jobId?: never; jobs?: never }
  | { jobId: number; runId?: never; jobs?: never }
  | { jobs: true; jobId?: never; runId?: never };
const ignorePoint = () => {};
function Conversation({
  chatId,
  questions,
  intent,
  placeholder = "Ask a follow-up, or give a command…",
  readOnlyHint,
  onGone,
  openChat,
  suggestedDir,
  onPoint,
  onItemsChanged,
}: {
  chatId: number;
  questions: string[];
  intent?: ChatIntent;
  placeholder?: string;
  readOnlyHint?: string;
  /** The chat was deleted elsewhere. */
  onGone: () => void;
  openChat?: (id: number) => void;
  suggestedDir?: string;
  onPoint: (runIds: number[] | null) => void;
  onItemsChanged?: () => void;
}) {
  const { chat, error, setData, actionError, setActionError, deciding, secrets, decide } = useChat(chatId);
  const endRef = useRef<HTMLDivElement>(null);
  const wasBusyRef = useRef(false);
  const turnCount = chat?.turns.length ?? 0;
  const isBusy = Boolean(chat?.busy);
  const gone = error instanceof ApiError && error.status === 404;
  useEffect(() => {
    if (gone) onGone();
  }, [gone, onGone]);
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [turnCount]);
  useEffect(() => {
    if (wasBusyRef.current && !isBusy) onItemsChanged?.();
    wasBusyRef.current = isBusy;
  }, [isBusy, onItemsChanged]);

  if (!chat) return <div className="p-4">{error && !gone ? <ErrorNote error={error} /> : <Skeleton rows={2} />}</div>;
  const dirs = chat.allowedDirs ?? (chat.cwd ? [chat.cwd] : []);
  const focusedRunIds = chat.runIds ?? [];
  const linkedRun = chat.runId ?? chat.origin?.runId;
  const parentChat = chat.origin?.chatId;
  const send = async (message: string) => setData(await api.sendChat(chat.id, message, intent));
  return (
    <>
      {openChat && (
        <div className="grid gap-1 border-b border-steel/35 px-4 py-2 text-[12px] text-fog">
          <span className="line-clamp-2 wrap-anywhere text-bone">{chat.title}</span>
          <div className="flex flex-wrap gap-x-2">
            {parentChat && <button type="button" className="hover:text-amber" onClick={() => openChat(parentChat)}>← Chat #{parentChat}</button>}
            {linkedRun && <Link className="hover:text-amber" to={`/runs/${linkedRun}`}>Run #{linkedRun}</Link>}
            {chat.jobId && <Link className="hover:text-amber" to={`/jobs/${chat.jobId}`}>Job #{chat.jobId}</Link>}
            {chat.inbox && <span>Inbox</span>}
          </div>
        </div>
      )}
      {focusedRunIds.length > 0 && (
        <div
          onMouseEnter={() => onPoint(focusedRunIds)}
          onMouseLeave={() => onPoint(null)}
          className="flex flex-wrap items-center gap-2 border-b border-steel/35 bg-inkwell/55 px-4 py-2 text-[12px] text-fog"
        >
          <Layers aria-hidden className="size-3.5 shrink-0 text-amber" />
          <span className="font-semibold text-bone">
            {focusedRunIds.length} selected item{focusedRunIds.length === 1 ? "" : "s"}
          </span>
          <span className="truncate font-mono text-[11.5px]">{focusedRunIds.map((id) => `#${id}`).join(", ")}</span>
        </div>
      )}
      <div className="grid min-h-0 flex-1 grid-cols-1 content-start gap-6 overflow-y-auto overscroll-contain p-4 wrap-anywhere">
        {chat.turns.map((turn) => (
          <ChatTurnView
            key={turn.id}
            chat={chat}
            turn={turn}
            secrets={secrets}
            deciding={deciding}
            onDecide={(t, i, d) => void decide(t, i, d).then(() => onItemsChanged?.())}
            onPoint={onPoint}
          />
        ))}
        <div ref={endRef} />
      </div>
      <div className="grid max-h-[55dvh] shrink-0 grid-cols-1 gap-3 overflow-y-auto border-t border-steel/40 p-4 pb-[calc(16px+var(--safe-bottom))]">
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
          focusedRunIds.length === 0 && (
            <Suggestions questions={questions.slice(0, 2)} disabled={false} onAsk={(q) => void send(q).catch((err: Error) => setActionError(err.message))} />
          )
        )}
        <details className="min-w-0 text-[12px] text-bone/80">
          <summary className="cursor-pointer wrap-anywhere py-2 font-medium hover:text-amber">
            Settings · {agentLabel(chat.agent)} · {dirs.length || "No"} {dirs.length === 1 ? "folder" : "folders"}
          </summary>
          <div className="grid gap-2 pt-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11.5px] font-semibold text-fog">Agent</span>
              <AgentSelect
                ariaLabel="Chat agent"
                className="field w-auto max-w-[240px] py-1 text-[12px]"
                value={chat.agent}
                defaultLabel={agentLabel(chat.agent)}
                disabled={chat.busy}
                onChange={(next) => {
                  if (!next || next === chat.agent) return;
                  void api.updateChat(chat.id, { agent: next }).then(setData, (err: Error) => setActionError(err.message));
                }}
              />
            </div>
            <FolderAccessPicker
              compact
              dirs={dirs}
              suggestedDir={suggestedDir}
              disabled={chat.busy}
              onChange={async (next) => {
                setData(await api.updateChat(chat.id, { allowedDirs: next }));
              }}
            />
          </div>
        </details>
        <ChatComposer
          compact
          draftKey={chatDraftKey(chat.id)}
          busy={chat.busy}
          placeholder={placeholder}
          hint={
            readOnlyHint ??
            (dirs.length > 0
              ? "Has pi-jobs CLI access and direct folder access; can also propose action cards."
              : "Has pi-jobs CLI access and proposes action cards; grant folder access above to edit repo files.")
          }
          onSend={send}
        />
      </div>
    </>
  );
}

/** Open a chat beside its source without changing the chat's scope or the page URL. */
export function SideChat({
  scope,
  suggestedDir,
  chatId,
  setChatId,
  questions = [],
  finding,
  onClose,
  onPoint = ignorePoint,
  onItemsChanged,
}: {
  scope?: Scope;
  suggestedDir?: string;
  chatId: number | null;
  setChatId: (id: number | null) => void;
  questions?: string[];
  finding?: Finding;
  onClose: () => void;
  onPoint?: (runIds: number[] | null) => void;
  onItemsChanged?: () => void;
}) {
  const isJobs = Boolean(scope && "jobs" in scope && scope.jobs);
  const itemScope = scope && !isJobs ? scope : undefined;
  const subject = itemScope && (itemScope.runId ? `run #${itemScope.runId}` : `job #${itemScope.jobId}`);
  const { node, occupy } = useContext(DockContext);
  const beside = useDockBeside();
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [allowedDirs, setAllowedDirs] = useState<string[]>([]);
  const [agent, setAgent] = useState<AgentId | null>(null);
  const { data: settings } = usePoll(api.settings, null);
  const { data: piModels } = usePoll(api.piModels, null);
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
      setChatId(
        (
          await api.createChat(message, {
            ...(isJobs ? { intent: "triage" as const } : itemScope ?? { inbox: true }),
            ...(allowedDirs.length > 0 ? { allowedDirs } : {}),
            ...(agent ? { agent } : {}),
          })
        ).id,
      );
      if (itemScope) onItemsChanged?.();
    } finally {
      setStarting(false);
    }
  };

  return createPortal(
    <>
      <header className="flex items-center gap-1 border-b border-steel/40 py-2.5 pr-2 pl-4 pt-[calc(10px+var(--safe-top))] md:pt-2.5">
        <h2 className="mr-auto text-[14px] font-bold text-bone">
          {isJobs ? (chatId ? `Folder chat #${chatId}` : "Folder chat") : itemScope ? (chatId ? `Chat #${chatId}` : `New chat · ${subject}`) : "Inbox chat"}
        </h2>
        {chatId !== null && (
          <>
            <button
              type="button"
              className="icon-btn"
              aria-label={isJobs ? "New AI organize chat" : itemScope ? `New chat about ${subject}` : "New chat"}
              title={isJobs ? "New AI organize chat" : itemScope ? `New chat about ${subject}` : "New chat"}
              onClick={() => setChatId(null)}
            >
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
        <>
          <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-4">
            <div className="grid gap-1">
              <h3 className="text-[16px] font-semibold text-bone">
                {isJobs ? "Organize jobs with AI" : itemScope ? `Ask about ${subject}` : "Ask about the whole Inbox"}
              </h3>
              <p className="text-[13px] leading-relaxed text-bone/75">
                {isJobs
                  ? "Reviews your jobs read-only and proposes folder moves as cards. Nothing changes until you click Apply."
                  : itemScope
                    ? "The agent gets the current context. To work on repository files, grant folder access in Settings."
                    : "For one report, open the item. For a group, select items in the Inbox and choose Get suggestions."}
              </p>
            </div>
            <Suggestions questions={finding ? [
              `Investigate finding #${finding.id} (${finding.key}) from run #${finding.lastRunId} read-only. What does the evidence show? Recommend next steps without making changes or starting work.`,
            ] : questions} disabled={starting} onAsk={(q) => void start(q).catch((err: Error) => setStartError(err.message))} />
          </div>
          <div className="grid max-h-[65dvh] shrink-0 grid-cols-1 gap-2 overflow-y-auto border-t border-steel/40 p-4 pb-[calc(16px+var(--safe-bottom))]">
            {startError && <ErrorNote error={startError} />}
            <details className="min-w-0 text-[12px] text-bone/80">
              <summary className="cursor-pointer wrap-anywhere py-2 font-medium hover:text-amber">
                Settings · {agentLabel(agent ?? settings?.defaultAgent ?? "pi")} · {allowedDirs.length || "No"} {allowedDirs.length === 1 ? "folder" : "folders"}
              </summary>
              <div className="grid gap-2 pt-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor="inbox-chat-agent" className="text-[12px] font-semibold text-fog">
                    Agent
                  </label>
                  <AgentSelect
                    id="inbox-chat-agent"
                    ariaLabel={isJobs ? "AI organize agent" : "Inbox chat agent"}
                    className="field w-auto max-w-[240px] py-1 text-[12px]"
                    value={agent}
                    defaultLabel={settings ? `Default (${agentLabel(settings.defaultAgent)})` : "Default agent"}
                    settings={settings}
                    piModels={piModels}
                    disabled={starting}
                    onChange={setAgent}
                  />
                </div>
                <FolderAccessPicker compact suggestedDir={suggestedDir} dirs={allowedDirs} disabled={starting} onChange={setAllowedDirs} />
              </div>
            </details>
            {/* Beside the page the message box takes the focus; over it (a phone), that would raise the keyboard over the suggestions. */}
            <ChatComposer
              compact
              autoFocus={beside}
              busy={starting}
              draftKey={itemScope ? newChatDraftKey(itemScope.jobId, itemScope.runId) : undefined}
              placeholder={
                isJobs
                  ? "Describe how to group your jobs (e.g. by repo, by purpose, archive paused)…"
                  : itemScope
                    ? `Ask about ${subject}…`
                    : "Ask about what's waiting, or say what to fix or clean up…"
              }
              hint={
                isJobs
                  ? "Read-only — proposes folder cards; nothing changes until you click Apply."
                  : allowedDirs.length > 0
                    ? "Has pi-jobs CLI access and direct folder access; can also propose action cards."
                    : "Has pi-jobs CLI access and proposes action cards; grant folder access above to edit repo files."
              }
              onSend={start}
            />
          </div>
        </>
      ) : (
        <OpenChatContext value={itemScope ? setChatId : null}>
          <Conversation
            key={chatId}
            chatId={chatId}
            questions={isJobs ? [] : questions}
            intent={isJobs ? "triage" : undefined}
            placeholder={isJobs ? "Ask to adjust folders or moves…" : undefined}
            readOnlyHint={isJobs ? "Read-only — proposes updated folder cards; nothing changes until you click Apply." : undefined}
            onGone={itemScope ? onClose : forget}
            openChat={itemScope ? setChatId : undefined}
            suggestedDir={suggestedDir}
            onPoint={onPoint}
            onItemsChanged={onItemsChanged}
          />
        </OpenChatContext>
      )}
    </>,
    node,
  );
}
