import { useCallback, useState } from "react";

/** Closed, drafting a new chat (null), or reading a specific conversation. */
export function useSideChat() {
  const [chatId, setChatId] = useState<number | null>();
  const onClose = useCallback(() => setChatId(undefined), []);
  return { chatId, setChatId, onClose };
}
