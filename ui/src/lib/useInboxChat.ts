import { useCallback, useState } from "react";

const CHAT_KEY = "pi-jobs-inbox-chat";

/** Remember the conversation, but open the panel only when asked. */
export function useInboxChat() {
  const [open, setOpen] = useState(false);
  const [chatId, setChatState] = useState<number | null>(() => Number(localStorage.getItem(CHAT_KEY)) || null);
  const setChatId = useCallback((id: number | null) => {
    if (id === null) localStorage.removeItem(CHAT_KEY);
    else localStorage.setItem(CHAT_KEY, String(id));
    setChatState(id);
  }, []);
  return { open, setOpen, chatId, setChatId };
}
