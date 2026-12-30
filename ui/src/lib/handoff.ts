import { api, ApiError, type HandoffRecord } from "./api";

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

export type FreshHomeRetry = NonNullable<Parameters<typeof api.openTopic>[3]>;

/** Offer only the reviewed replacement returned by an incompatible, stopped Home. */
export function freshHomeRetry(error: unknown): FreshHomeRetry | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const { freshHome, revision } = error.fields;
  return typeof freshHome === "string" && /^[1-9]\d*$/.test(freshHome) && typeof revision === "string" && /^[1-9]\d*$/.test(revision)
    ? { freshHome, revision } : null;
}

function terminalUrl(value: unknown): string | null {
  if (typeof value !== "string" || !/^(?:https?:\/\/|\/)(?!\/)[^\s\\]+$/.test(value)) return null;
  const url = URL.parse(value, window.location.origin);
  return url && !url.username && !url.password ? url.href : null;
}

/** Open synchronously for mobile Safari. Only a confirmed focus may navigate this tab. */
async function focusTerminal(hasTerminal: boolean, start: () => Promise<Pick<HandoffRecord, "id">>) {
  const popup = hasTerminal ? window.open("", "_blank") : null;
  if (popup) popup.opener = null;
  let target: Pick<HandoffRecord, "id"> | undefined;
  try {
    target = await start();
    const focused = await api.focusHandoff(target.id);
    const url = terminalUrl(focused.terminalUrl);
    if (focused.terminalUrl && !url) throw new Error("Check the web terminal address in Settings.");
    if (!url) popup?.close();
    else if (popup) popup.location.href = url;
    return { focused, blocked: !!url && !popup };
  } catch (error) {
    // Keep the 409 visible. This lets the owner exit the old Pi, not renew its lease.
    const url = error instanceof ApiError && error.status === 409 && /^[1-9]\d*$/.test(error.fields.expiredTopic) &&
      (!target || error.fields.expiredTopic === String(target.id)) ? terminalUrl(error.fields.terminalUrl) : null;
    if (popup && url) popup.location.href = url;
    else popup?.close();
    throw error;
  }
}

export async function openAgentTopic(product: string | null, profile: string, topic: string, hasTerminal?: boolean, retry?: FreshHomeRetry): Promise<string> {
  const { focused, blocked } = await focusTerminal(!!hasTerminal, () => retry
    ? api.openTopic(product, profile, topic, retry) : api.openTopic(product, profile, topic));
  return blocked ? "Pop-up blocked. Open this conversation from Sessions." : `Focused ${focused.currentTarget ?? focused.tmuxTarget} in tmux.`;
}

export async function openHandoffSession(
  handoff: Pick<HandoffRecord, "id" | "terminalUrl" | "tmuxTarget" | "tmuxWindowName">,
  resume = false,
): Promise<{ message: string | null }> {
  const { focused, blocked } = await focusTerminal(!!handoff.terminalUrl, async () => resume ? api.resumeHandoff(handoff.id) : handoff);
  if (blocked) return { message: "Allow pop-ups to open the terminal." };
  return { message: focused.terminalUrl ? null : `Focused ${focused.tmuxWindowName} (${focused.currentTarget ?? focused.tmuxTarget}) in tmux.` };
}
