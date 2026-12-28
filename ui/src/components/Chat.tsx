import { CheckCheck, Send } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { ActionCard } from "@/components/ActionCard";
import { LiveActivity } from "@/components/LiveActivity";
import { Markdown } from "@/components/Markdown";
import { ErrorNote } from "@/components/ui";
import { ApiError, agentLabel, api, type ChatAction, type ChatTurn, type ChatWithTurns } from "@/lib/api";
import { getChatDraft, setChatDraft } from "@/lib/chatState";
import { duration, relativeTime } from "@/lib/format";
import { actionRunIds } from "@/lib/inbox";
import { useNow } from "@/lib/usePoll";

const MAX_LOG_CHARS = 200_000;
const ACTIONS_FENCE_START = /^```pi-jobs-actions\b/m;

/** The message box: Enter with ⌘ or Ctrl sends. `compact` is for a narrow column beside a page. */
export function ChatComposer({
  draftKey,
  initialText,
  busy,
  disabled = false,
  placeholder,
  hint = "The agent proposes changes as cards; nothing runs until you click Apply.",
  onSend,
  autoFocus = false,
  compact = false,
}: {
  /** When set, persists unsent text across route changes. Pass `key={draftKey}` when it can change. */
  draftKey?: string;
  /** Optional prefilled message when no unsent draft exists for `draftKey`. */
  initialText?: string;
  busy: boolean;
  /** Disables sending without claiming a reply is in progress (e.g. while a required directory isn't chosen yet). */
  disabled?: boolean;
  placeholder: string;
  hint?: string;
  onSend: (message: string) => Promise<void>;
  autoFocus?: boolean;
  compact?: boolean;
}) {
  const id = useId();
  const [text, setText] = useState(() => (draftKey ? getChatDraft(draftKey) : "") || initialText || "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateText = (next: string) => {
    setText(next);
    if (draftKey) setChatDraft(draftKey, next);
  };

  const send = async () => {
    const message = text.trim();
    if (!message || sending || busy || disabled) return;
    setSending(true);
    setError(null);
    try {
      await onSend(message);
      updateText("");
    } catch (err) {
      if (err instanceof ApiError) {
        const details = Object.values(err.fields).filter(Boolean);
        setError(err.fields.message ?? (details.length > 0 && err.message === "Fix the highlighted fields" ? details.join("; ") : err.message));
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSending(false);
    }
  };
  return (
    <section aria-label="Message" className={compact ? "grid min-w-0 grid-cols-1 gap-2" : "grid min-w-0 grid-cols-1 gap-3 rounded-[12px] border border-steel/30 bg-inkwell/40 p-4"}>
      <label htmlFor={id} className="sr-only">
        Message
      </label>
      <textarea
        id={id}
        autoFocus={autoFocus}
        className={`field resize-y leading-relaxed ${compact ? "min-h-[64px]" : "min-h-[88px]"}`}
        value={text}
        onChange={(e) => updateText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder={placeholder}
      />
      <ErrorNote error={error} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-[56ch] flex-1 text-[12px] leading-snug text-fog">
          {busy ? "The agent is replying. You can send the next message when it finishes." : hint}
        </p>
        <button type="button" className="btn btn-primary" disabled={sending || busy || disabled || !text.trim()} onClick={() => void send()}>
          <Send aria-hidden className="size-3.5" />
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
    </section>
  );
}

/** Hides an in-progress pi-jobs-actions JSON block from live streaming output so raw JSON doesn't flash by. */
function cleanLiveText(raw: string): { body: string; preparingActions: boolean } {
  const match = ACTIONS_FENCE_START.exec(raw);
  if (!match) return { body: raw.trimEnd(), preparingActions: false };
  return { body: raw.slice(0, match.index).trimEnd(), preparingActions: true };
}

/** A reply being written: the agent's output so far. */
function LiveLog({ chatId, turnId, parseActions = true }: { chatId: number; turnId: number; parseActions?: boolean }) {
  const [text, setText] = useState("");
  const offsetRef = useRef(0);
  const boxRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    offsetRef.current = 0;
    const tick = async () => {
      let done = false;
      try {
        const chunk = await api.chatLog(chatId, turnId, offsetRef.current);
        if (stopped) return;
        offsetRef.current = chunk.offset;
        done = chunk.done;
        if (chunk.text) setText((current) => (current + chunk.text).slice(-MAX_LOG_CHARS));
      } catch {
        // Try again on the next tick.
      }
      if (!stopped && !done) timer = window.setTimeout(() => void tick(), 1500);
    };
    void tick();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [chatId, turnId]);
  const { body, preparingActions } = parseActions ? cleanLiveText(text) : { body: text.trimEnd(), preparingActions: false };
  useEffect(() => {
    if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight;
  }, [body]);
  if (!body && !preparingActions) return null;
  return (
    <div className="grid gap-1.5">
      {body && (
        <pre ref={boxRef} className="log-view max-h-60 overflow-auto rounded-[10px] border border-steel/25 px-3 py-2 text-[12px] whitespace-pre-wrap break-words text-fog">
          {body}
        </pre>
      )}
      {preparingActions && <p className="text-[12px] text-fog">Preparing proposed changes…</p>}
    </div>
  );
}

/** One exchange: the owner's message, the agent's reply, and the changes it proposed as cards. */
export function ChatTurnView({
  chat,
  turn,
  secrets,
  deciding,
  onDecide,
  onPoint,
}: {
  chat: ChatWithTurns;
  turn: ChatTurn;
  secrets: Record<string, string>;
  deciding: string | null;
  onDecide: (turn: ChatTurn, indexes: number[], decision: "apply" | "dismiss") => void;
  /** The runs the card under the pointer (or with focus) names, so a page beside the chat can show them; null when it leaves. */
  onPoint?: (runIds: number[] | null) => void;
}) {
  const running = turn.status === "running";
  // Only tick every second while the turn is actively running.
  const now = useNow(running ? 1000 : 30_000);
  const plain = turn.actions
    .map((action, index) => [action, index] as [ChatAction, number])
    .filter(([a]) => a.status === "proposed" && !a.risky);
  return (
    <div className="grid gap-3">
      <div className="turn-you">
        <div className="turn-label">You · {relativeTime(turn.createdAt, now)}</div>
        <p className="text-[15px] leading-relaxed whitespace-pre-wrap text-bone">{turn.message}</p>
      </div>
      <div className="turn-agent">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[12px] text-fog">
          <span className="turn-label">{agentLabel(chat.agent)}</span>
          {turn.status === "failed" && <span className="pill pill-red">Failed</span>}
          {turn.status === "canceled" && <span className="pill pill-muted">Stopped</span>}
          {turn.startedAt && <span>{duration(turn.startedAt, turn.finishedAt, now)}</span>}
        </div>
        {running ? (
          turn.live ? (
            <LiveActivity
              live={turn.live}
              fallback={
                (chat.allowedDirs?.length ?? (chat.cwd ? 1 : 0)) > 0
                  ? "Working… the agent is running in the granted folder(s)."
                  : "Thinking… it can take a minute or two while the agent reads."
              }
              now={now}
            />
          ) : (
            <div className="grid gap-2">
              <p className="text-[14px] text-fog">
                {(chat.allowedDirs?.length ?? (chat.cwd ? 1 : 0)) > 0
                  ? "Working… the agent is running in the granted folder(s)."
                  : "Thinking… it can take a minute or two while the agent reads."}
              </p>
              <LiveLog chatId={chat.id} turnId={turn.id} parseActions={(chat.mode ?? (chat.cwd ? "directory" : "manage")) !== "directory"} />
            </div>
          )
        ) : (
          <>
            {turn.reply && <Markdown text={turn.reply} />}
            {turn.error && <p className="text-[14px] text-red">{turn.error}</p>}
            {!turn.reply && !turn.error && turn.status === "succeeded" && (
              <p className="text-[14px] text-fog">The agent printed no reply.</p>
            )}
          </>
        )}
        {turn.actions.length > 0 && (
          <div className="grid gap-2.5 pt-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="section-label">Proposed changes</h3>
              {plain.length > 1 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={deciding !== null}
                  onClick={() =>
                    onDecide(
                      turn,
                      plain.map(([, index]) => index),
                      "apply",
                    )
                  }
                  title="Applies the ones not marked Review carefully, in order"
                >
                  <CheckCheck aria-hidden className="size-3.5" />
                  Apply all {plain.length}
                </button>
              )}
            </div>
            {turn.actions.map((action, index) => (
              <div
                key={index}
                onMouseEnter={onPoint && (() => onPoint(actionRunIds(action)))}
                onMouseLeave={onPoint && (() => onPoint(null))}
                onFocus={onPoint && (() => onPoint(actionRunIds(action)))}
                onBlur={onPoint && (() => onPoint(null))}
              >
                <ActionCard
                  action={action}
                  secret={secrets[`${turn.id}:${index}`]}
                  busy={deciding !== null}
                  onDecide={(decision) => onDecide(turn, [index], decision)}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
