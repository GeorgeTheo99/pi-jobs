import { createContext, useSyncExternalStore } from "react";

/**
 * Where a page's side panel (chat) renders: a column beside the page on wide screens, a
 * dialog over it on narrow ones, where the rest of the app is out of reach until it closes.
 */
export interface Dock {
  node: HTMLElement | null;
  /** Says the panel is showing, and how to close it (Escape, or a click outside, when it is over the page); returns its release. */
  occupy: (dismiss: () => void) => () => void;
}

export const DockContext = createContext<Dock>({ node: null, occupy: () => () => {} });

/** Within a job or item, child session links can stay in the same panel. */
export const OpenChatContext = createContext<((id: number) => void) | null>(null);

/** The width from which the dock sits beside the page instead of over it; `dock:` in class names. */
const DOCK_BESIDE = "(min-width: 80rem)";

export const dockIsBeside = () => window.matchMedia(DOCK_BESIDE).matches;

/** Whether the dock sits beside the page (a wide screen) or over it. */
export function useDockBeside(): boolean {
  return useSyncExternalStore((onChange) => {
    const query = window.matchMedia(DOCK_BESIDE);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, dockIsBeside);
}
