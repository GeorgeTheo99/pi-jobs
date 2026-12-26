import { useState } from "react";
import { api, ApiError, type ChatTurn, type ChatWithTurns } from "./api";
import { getCachedChat, setCachedChat } from "./chatState";
import { usePoll } from "./usePoll";

/** One chat, polled while a reply is being written, and applying or dismissing its proposed changes. */
export function useChat(chatId: number) {
  const { data: chat, error, refresh, setData } = usePoll(
    () => api.chat(chatId),
    (latest) => (latest?.busy ? 2000 : 15_000),
    [chatId],
    {
      initialData: () => getCachedChat(chatId),
      onData: setCachedChat,
    },
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<string | null>(null);
  // Tokens an action created, by "turn:index": shown once, kept only in this page's memory.
  const [secrets, setSecrets] = useState<Record<string, string>>({});

  /** Decides the turn's actions in order, stopping at the first that fails. */
  const decide = async (turn: ChatTurn, indexes: number[], decision: "apply" | "dismiss") => {
    setActionError(null);
    try {
      for (const index of indexes) {
        setDeciding(`${turn.id}:${index}`);
        const result = await api.decideAction(chatId, turn.id, index, decision).catch((error: unknown) => {
          if (decision !== "apply" || !(error instanceof ApiError) || error.status !== 409 || !error.message.includes("reviewWorkspace")) throw error;
          if (!window.confirm("Keep this job’s private memory, specification and history with the proposed flow?")) return null;
          return api.decideAction(chatId, turn.id, index, decision, true);
        });
        if (!result) return;
        const { action, secret } = result;
        if (secret) setSecrets((current) => ({ ...current, [`${turn.id}:${index}`]: secret }));
        setData((current) => {
          if (!current) return current;
          const updated: ChatWithTurns = {
            ...current,
            turns: current.turns.map((t) =>
              t.id === turn.id ? { ...t, actions: t.actions.map((a, i) => (i === index ? action : a)) } : t,
            ),
          };
          setCachedChat(updated);
          return updated;
        });
        if (action.status === "failed") break;
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeciding(null);
      void refresh();
    }
  };

  return { chat, error, refresh, setData, actionError, setActionError, deciding, secrets, decide };
}
