import { useSyncExternalStore } from "react";
import type { ChatSummary, ChatWithTurns } from "./api";

const LAST_CHAT_KEY = "pi-jobs:last-chat-id";
const SCROLL_PREFIX = "pi-jobs:chat-scroll:";
const DRAFT_PREFIX = "pi-jobs:chat-draft:";

const chatCache = new Map<number, ChatWithTurns>();
let chatsListCache: ChatSummary[] | null = null;
const scrollCache = new Map<number, number>();
const draftCache = new Map<string, string>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function readSession(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSession(key: string, value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // Ignore storage errors (private mode / quota).
  }
}

let lastChatId: number | null = (() => {
  const raw = readSession(LAST_CHAT_KEY);
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
})();

/** Remembers the chat the user is viewing so returning to Chat from another tab lands back in it. */
export function setLastChatId(id: number | null): void {
  if (lastChatId === id) return;
  lastChatId = id;
  writeSession(LAST_CHAT_KEY, id === null ? null : String(id));
  notify();
}

export function getLastChatId(): number | null {
  return lastChatId;
}

export function useLastChatId(): number | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getLastChatId,
    () => null,
  );
}

/** Stale-while-revalidate caches so navigating back to a chat renders on the first frame without a skeleton flash. */
export function getCachedChat(id: number): ChatWithTurns | null {
  return chatCache.get(id) ?? null;
}

export function setCachedChat(chat: ChatWithTurns): void {
  chatCache.set(chat.id, chat);
}

export function clearCachedChat(id: number): void {
  chatCache.delete(id);
  scrollCache.delete(id);
  draftCache.delete(chatDraftKey(id));
  writeSession(`${SCROLL_PREFIX}${id}`, null);
  writeSession(`${DRAFT_PREFIX}${chatDraftKey(id)}`, null);
  if (lastChatId === id) setLastChatId(null);
}

export function getCachedChats(): ChatSummary[] | null {
  return chatsListCache;
}

export function setCachedChats(chats: ChatSummary[]): void {
  chatsListCache = chats;
}

export function getChatScroll(id: number): number | null {
  const inMemory = scrollCache.get(id);
  if (inMemory !== undefined) return inMemory;
  const raw = readSession(`${SCROLL_PREFIX}${id}`);
  if (raw === null) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  scrollCache.set(id, value);
  return value;
}

export function setChatScroll(id: number, y: number): void {
  const rounded = Math.max(0, Math.round(y));
  scrollCache.set(id, rounded);
  writeSession(`${SCROLL_PREFIX}${id}`, String(rounded));
}

export const chatDraftKey = (id: number) => `chat:${id}`;
export const newChatDraftKey = (jobId?: number, runId?: number) => `new:${jobId ?? ""}:${runId ?? ""}`;

export function getChatDraft(key: string): string {
  const inMemory = draftCache.get(key);
  if (inMemory !== undefined) return inMemory;
  const raw = readSession(`${DRAFT_PREFIX}${key}`) ?? "";
  draftCache.set(key, raw);
  return raw;
}

export function setChatDraft(key: string, text: string): void {
  if (!text) {
    draftCache.delete(key);
    writeSession(`${DRAFT_PREFIX}${key}`, null);
  } else {
    draftCache.set(key, text);
    writeSession(`${DRAFT_PREFIX}${key}`, text);
  }
}

/** Test helper to clear all in-memory and session chat state. */
export function resetChatStateForTests(): void {
  chatCache.clear();
  chatsListCache = null;
  scrollCache.clear();
  draftCache.clear();
  lastChatId = null;
  try {
    sessionStorage.clear();
  } catch {
    // Ignore.
  }
  notify();
}
