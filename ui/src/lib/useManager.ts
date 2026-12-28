import { createContext, useCallback, useEffect, useMemo, useState } from "react";
import { DEFAULT_MANAGER_NAME } from "../../../shared/team";
import type { ManagerFrame } from "../../../src/manager-types";
import { api, ApiError, CHANGED_EVENT } from "./api";

export const ManagerName = createContext(DEFAULT_MANAGER_NAME);
export const seenKey = (key?: string) => key ? `pi-jobs-channel-seen:${key}` : "pi-jobs-manager-seen";

/** Each connection starts with a fresh tail. Keep older pages unless we missed an entire page. */
function merge(previous: ManagerFrame | null, frame: ManagerFrame): ManagerFrame {
  if (!previous?.messages.length) return frame;
  const first = frame.messages.at(0)?.id;
  const last = previous.messages.at(-1)!.id;
  // Message IDs can skip over another profile’s messages. Only a fresh tail
  // (not a stream delta) can indicate we missed an entire page.
  if (frame.hasEarlier && first && first > last + 1) return frame;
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

/** The conversation mounts fresh for each profile key, including its draft and pending question. */
export function useManager(key?: string, reading = true) {
  const client = useMemo(() => key ? api.channel(key) : api, [key]);
  const [data, setData] = useState<ManagerFrame | null>(null);
  const [offline, setOffline] = useState(false);
  const [unavailable, setUnavailable] = useState(!!key && !/^[a-z][a-z0-9_-]{0,47}$/.test(key));
  const checkAccess = useCallback((err: unknown) => {
    if (!key || !(err instanceof ApiError) || (err.status !== 403 && err.status !== 404)) return false;
    setData(null);
    setUnavailable(true);
    // Access may have changed in another session. Refresh the channel list now.
    window.dispatchEvent(new Event(CHANGED_EVENT));
    return true;
  }, [key]);
  useEffect(() => {
    if (unavailable) return;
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
        await readFrames(await client.managerStream(channel.signal), show, refreshDeadline);
      } catch (err) {
        if (closed || checkAccess(err)) return;
        // A proxy that cannot stream can still serve an authenticated snapshot.
      } finally {
        window.clearTimeout(timeout);
      }
      if (closed) return;
      channel = new AbortController();
      timeout = window.setTimeout(() => channel.abort(), 10_000);
      try { show(await client.manager(undefined, channel.signal)); }
      catch (err) {
        if (closed || checkAccess(err)) return;
        setOffline(true);
      } finally { window.clearTimeout(timeout); }
      if (!closed) retry = window.setTimeout(() => void connect(), 2_000);
    }
    void connect();
    return () => { closed = true; window.clearTimeout(retry); window.clearTimeout(timeout); channel.abort(); };
  }, [client, checkAccess, unavailable]);

  const latest = data?.messages.at(-1)?.id;
  useEffect(() => {
    if (!reading) return;
    const seen = () => { if (latest && !document.hidden) window.localStorage?.setItem?.(seenKey(key), String(latest)); };
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [key, latest, reading]);

  const loadEarlier = useCallback(async (before: number) => {
    const page = await client.manager(before);
    setData(current => current?.messages[0]?.id === before
      ? { ...current, messages: [...page.messages, ...current.messages], hasEarlier: page.hasEarlier }
      : current);
  }, [client]);
  return { client, data, offline, unavailable, checkAccess, loadEarlier };
}
