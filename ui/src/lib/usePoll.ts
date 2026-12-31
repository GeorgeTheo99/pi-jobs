import { useCallback, useEffect, useRef, useState } from "react";
import { CHANGED_EVENT } from "./api";

type Interval<T> = number | null | ((latest: T | null) => number | null);

interface PollOptions<T> {
  /** Cached value to show on the first frame while the background fetch runs. */
  initialData?: T | null | (() => T | null);
  /** Called whenever a fetch succeeds with fresh data. */
  onData?: (data: T) => void;
}

function resolveInitial<T>(value: PollOptions<T>["initialData"]): T | null {
  if (typeof value === "function") return (value as () => T | null)();
  return value ?? null;
}

/**
 * Loads data now, then again after each interval while the page is visible.
 * `interval` may be null (load once) or a function of the latest data, so polling can stop
 * once there is nothing left to watch.
 */
export function usePoll<T>(load: () => Promise<T>, interval: Interval<T>, deps: unknown[] = [], options?: PollOptions<T>) {
  const [data, setData] = useState<T | null>(() => resolveInitial(options?.initialData));
  const [error, setError] = useState<Error | null>(null);
  const loadRef = useRef(load);
  const intervalRef = useRef(interval);
  const onDataRef = useRef(options?.onData);
  const initialRef = useRef(options?.initialData);
  const mountedDepsRef = useRef(false);
  const versionRef = useRef(0);
  useEffect(() => {
    loadRef.current = load;
    intervalRef.current = interval;
    onDataRef.current = options?.onData;
    initialRef.current = options?.initialData;
  });

  const fetchOnce = useCallback(async (): Promise<T | null> => {
    // A background request started before an action must not overwrite the
    // newer refresh (for example, resurrect a question after its reply).
    const version = ++versionRef.current;
    try {
      const latest = await loadRef.current();
      if (version !== versionRef.current) return null;
      setData(latest);
      setError(null);
      onDataRef.current?.(latest);
      return latest;
    } catch (err) {
      if (version !== versionRef.current) return null;
      setError(err instanceof Error ? err : new Error(String(err)));
      return null;
    }
  }, []);

  useEffect(() => {
    versionRef.current += 1;
    if (mountedDepsRef.current) {
      setData(resolveInitial(initialRef.current));
      setError(null);
    } else {
      mountedDepsRef.current = true;
    }
    let stopped = false;
    let timer: number | undefined;
    const scheduleNext = (latest: T | null) => {
      if (stopped) return;
      window.clearTimeout(timer);
      const current = intervalRef.current;
      const ms = typeof current === "function" ? current(latest) : current;
      if (ms === null) return;
      timer = window.setTimeout(() => void loop(document.visibilityState === "visible", latest), ms);
    };
    const loop = async (fetch: boolean, previous: T | null) => {
      const latest = fetch ? await fetchOnce() : previous;
      scheduleNext(latest);
    };
    const onVisibility = () => {
      if (!stopped && document.visibilityState === "visible" && intervalRef.current !== null) {
        window.clearTimeout(timer);
        void loop(true, null);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    void loop(true, null);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchOnce, ...deps]);

  const setLatest = useCallback((value: Parameters<typeof setData>[0]) => {
    versionRef.current += 1;
    setData(value);
  }, []);

  return { data, error, refresh: fetchOnce, setData: setLatest };
}

/** Calls `refresh` whenever the app changes something on the server. */
export function useRefreshOnChange(refresh: () => unknown) {
  useEffect(() => {
    const onChange = () => void refresh();
    window.addEventListener(CHANGED_EVENT, onChange);
    return () => window.removeEventListener(CHANGED_EVENT, onChange);
  }, [refresh]);
}

/** Re-renders every `ms` so relative times stay fresh. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(timer);
  }, [ms]);
  return now;
}
