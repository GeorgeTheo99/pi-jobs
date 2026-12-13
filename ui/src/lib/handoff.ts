import { api, type HandoffRecord } from "./api";

type Session = Pick<HandoffRecord, "alive" | "sessionId" | "exitCode">;

export function handoffStatus(handoff: Session): string {
  if (!handoff.alive) return "Window closed";
  if (handoff.exitCode != null) return handoff.exitCode === 0 ? "Pi exited" : `Pi exited (${handoff.exitCode})`;
  return handoff.sessionId ? "Live" : "Window open";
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
): Promise<{ message: string | null }> {
  const url = handoff.terminalUrl;
  let popup: Window | null = null;
  if (url) {
    popup = window.open("", "_blank");
    if (popup) popup.opener = null;
  }
  try {
    const focused = await api.focusHandoff(handoff.id);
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
