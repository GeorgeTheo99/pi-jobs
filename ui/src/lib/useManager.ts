import { useCallback, useEffect, useState } from "react";
import type { ManagerFrame } from "../../../src/manager-types";
import { api } from "./api";

export const MANAGER_SEEN = "pi-jobs-manager-seen";

/** Each connection starts with a fresh tail. Keep older pages unless we missed an entire page. */
function merge(previous: ManagerFrame | null, frame: ManagerFrame): ManagerFrame {
  if (!previous?.messages.length) return frame;
  const first = frame.messages.at(0)?.id;
  const last = previous.messages.at(-1)!.id;
  if (first && first > last + 1) return frame;
  const added = frame.messages.filter(m => m.id > last);
  return { ...frame, hasEarlier: previous.hasEarlier, messages: added.length ? [...previous.messages, ...added] : previous.messages };
}

export async function readFrames(res: Response, onFrame: (frame: ManagerFrame) => void, onData: () => void) {
  if (!res.body || !res.headers.get("content-type")?.startsWith("text/event-stream")) throw new Error("Live updates are unavailable.");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      onData();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) if (line.startsWith("data: ")) onFrame(JSON.parse(line.slice(6)));
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export function useManager() {
  const [data, setData] = useState<ManagerFrame | null>(null);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let closed = false;
    let channel: AbortController;
    let retry: number;
    let timeout: number;
    const show = (frame: ManagerFrame) => {
      if (closed) return;
      setData(prev => merge(prev, frame));
      setOffline(false);
    };
    async function connect() {
      channel = new AbortController();
      const refreshDeadline = () => {
        window.clearTimeout(timeout);
        timeout = window.setTimeout(() => channel.abort(), 40_000);
      };
      refreshDeadline();
      try {
        await readFrames(await api.managerStream(channel.signal), show, refreshDeadline);
      } catch {
        // A proxy that cannot stream can still serve an authenticated snapshot.
      } finally {
        window.clearTimeout(timeout);
      }
      if (closed) return;
      channel = new AbortController();
      timeout = window.setTimeout(() => channel.abort(), 10_000);
      await api.manager(undefined, channel.signal).then(show, () => { if (!closed) setOffline(true); });
      window.clearTimeout(timeout);
      if (!closed) retry = window.setTimeout(() => void connect(), 2_000);
    }
    void connect();
    return () => { closed = true; window.clearTimeout(retry); window.clearTimeout(timeout); channel.abort(); };
  }, []);

  const latest = data?.messages.at(-1)?.id;
  useEffect(() => {
    const seen = () => { if (latest && !document.hidden) window.localStorage?.setItem?.(MANAGER_SEEN, String(latest)); };
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [latest]);

  const loadEarlier = useCallback(async (before: number) => {
    const page = await api.manager(before);
    setData(current => current?.messages[0]?.id === before
      ? { ...current, messages: [...page.messages, ...current.messages], hasEarlier: page.hasEarlier }
      : current);
  }, []);
  return { data, offline, loadEarlier };
}
