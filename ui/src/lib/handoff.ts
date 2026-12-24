import { api, type HandoffRecord } from "./api";

type Session = Pick<HandoffRecord, "alive" | "sessionId" | "exitCode">;

export function handoffStatus(handoff: Session): string {
  if (!handoff.alive) return "Window closed";
  if (handoff.exitCode != null) return handoff.exitCode === 0 ? "Pi exited" : `Pi exited (${handoff.exitCode})`;
  return handoff.sessionId ? "Live" : "Window open";
}

/** Turns raw tmux coordinates like "0:4" into a readable label ("tmux session 0, window 4"). */
export function formatTmuxTarget(target: string | null | undefined): string {
  const trimmed = target?.trim();
  if (!trimmed) return "tmux session";
  const match = /^([^:]+):([^.]+)(?:\.(.+))?$/.exec(trimmed);
  if (!match) return `tmux ${trimmed}`;
  const [, session, win, pane] = match;
  return pane ? `tmux session ${session}, window ${win}, pane ${pane}` : `tmux session ${session}, window ${win}`;
}

export function canResume(handoff: Session & Pick<HandoffRecord, "returnedAt" | "resumeBlocked">): boolean {
  return !!handoff.sessionId && !handoff.resumeBlocked && !handoff.returnedAt && (!handoff.alive || handoff.exitCode != null);
}

export function focusLabel(handoff: Session & Pick<HandoffRecord, "terminalUrl">): string {
  if (!handoff.terminalUrl) return "Focus in tmux";
  return handoff.exitCode == null && handoff.sessionId ? "Open Pi session" : "Open terminal";
}

/**
 * Focuses the handoff's tmux window and, when a web terminal URL is configured, opens it in a new
 * tab (opening synchronously first so mobile/Safari popup blockers don't drop it).
 */
export async function openHandoffSession(
  handoff: Pick<HandoffRecord, "id" | "terminalUrl" | "tmuxTarget" | "tmuxWindowName">,
  resume = false,
): Promise<{ message: string | null }> {
  const url = handoff.terminalUrl;
  let popup: Window | null = null;
  if (url) {
    popup = window.open("", "_blank");
    if (popup) popup.opener = null;
  }
  try {
    const target = resume ? await api.resumeHandoff(handoff.id) : handoff;
    const focused = await api.focusHandoff(target.id);
    const targetUrl = focused.terminalUrl ?? url;
    if (targetUrl) {
      if (popup) popup.location.href = targetUrl;
      else window.open(targetUrl, "_blank", "noopener,noreferrer");
      return { message: null };
    }
    return { message: `Focused ${focused.tmuxWindowName} (${focused.currentTarget ?? focused.tmuxTarget}) in tmux.` };
  } catch (err) {
    popup?.close();
    throw err;
  }
}
