import { useCallback, useState } from "react";
import { dockIsBeside } from "./dock";

const CHAT_KEY = "pi-jobs-inbox-chat";
const OPEN_KEY = "pi-jobs-inbox-chat-open";

/**
 * The Inbox's chat: whether its panel is open, and which chat it continues. Both survive a reload,
 * except that a panel that would cover the Inbox (a narrow screen) starts closed.
 */
export function useInboxChat() {
  const [open, setOpenState] = useState(() => localStorage.getItem(OPEN_KEY) === "1" && dockIsBeside());
  const [chatId, setChatState] = useState<number | null>(() => Number(localStorage.getItem(CHAT_KEY)) || null);
  const setOpen = useCallback((value: boolean) => {
    if (value) localStorage.setItem(OPEN_KEY, "1");
    else localStorage.removeItem(OPEN_KEY);
    setOpenState(value);
  }, []);
  const setChatId = useCallback((id: number | null) => {
    if (id === null) localStorage.removeItem(CHAT_KEY);
    else localStorage.setItem(CHAT_KEY, String(id));
    setChatState(id);
  }, []);
  return { open, setOpen, chatId, setChatId };
}
