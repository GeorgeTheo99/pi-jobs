import { Ellipsis, MessageSquarePlus, MessagesSquare, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Outlet, useLocation, useMatch } from "react-router-dom";
import { DEFAULT_MANAGER_NAME, type AgentChannel } from "../../../shared/team";
import { api, type ManagerAttention } from "@/lib/api";
import { WAITING_STATES } from "@/lib/items";
import { Feedback } from "./Feedback";
import { CommandPalette } from "./CommandPalette";
import { DockContext, useDockBeside, type Dock } from "@/lib/dock";
import { usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { withPi } from "@/lib/inbox";
import { replyLinks, type InboxDecision } from "@/lib/attention";
import { inboxVisit } from "@/lib/inboxVisit";
import { ManagerName, seenKey } from "@/lib/useManager";
import { inboxPages, settings, workspace } from "@/lib/navigation";

function Brand() {
  return <Link to="/" aria-label="pi-jobs home" className="inline-flex items-center gap-2.5 rounded-md">
    <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="size-7" />
    <span className="text-[18px] font-bold tracking-[-0.04em]">pi-jobs</span>
  </Link>;
}

function signal({ latest, waiting, key, unread }: { latest: number; waiting: boolean; key?: string; unread?: number }) {
  if (waiting) return "question";
  if (unread !== undefined) return unread > 0 ? "new" : null;
  return latest > Number(window.localStorage?.getItem?.(seenKey(key)) ?? 0) ? "new" : null;
}

function Signal({ notice }: { notice: ReturnType<typeof signal> }) {
  if (!notice) return null;
  return <span className="nav-signal shrink-0">
    <span aria-hidden>{notice === "new" ? "•" : "!"}</span>
    <span className="sr-only">: {notice === "new" ? "New message" : "Pi needs an answer"}</span>
  </span>;
}

/** Count findings separately: they can outlive every waiting run. Share one poll with the Inbox. */
function useWaiting(showWork: boolean) {
  // Both queries include every waiting item. Retain just the total while a
  // route change reloads the rows; findings alone aren't the Inbox count.
  const [waiting, setWaiting] = useState<number | null>(null);
  const { data, refresh, error } = usePoll(() => api.items(showWork ? {} : { waiting: true }), 5000, [showWork], {
    onData: rows => setWaiting(rows.filter(item => WAITING_STATES.includes(item.state) && !withPi(item)).length),
  });
  useRefreshOnChange(refresh);
  const findings = usePoll(api.findings, 5000);
  useRefreshOnChange(findings.refresh);
  const count = waiting !== null && findings.data ? waiting + findings.data.length : null;
  return { count, findings: { ...findings, work: showWork ? { data, refresh, error } : null } };
}

export type InboxContext = ReturnType<typeof useWaiting>["findings"] & {
  channels?: AgentChannel[];
  channelError?: Error | null;
  visit: ReturnType<typeof inboxVisit>;
  decisions?: InboxDecision[];
  handling?: ManagerAttention["handling"];
  plans?: ManagerAttention["plans"];
  refreshAttention?: () => Promise<ManagerAttention | null>;
  attentionPending?: boolean;
  attentionError?: Error | null;
  ownerTotal?: number;
  runningTotal?: number;
};
export type TeamContext = {
  work: InboxContext["work"];
  channels: (AgentChannel & { notice: ReturnType<typeof signal> })[];
  manager: ManagerAttention | null;
  managerNotice: ReturnType<typeof signal>;
  error: Error | null;
};

export function Layout() {
  const [feedback, setFeedback] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const { pathname } = useLocation();
  const home = pathname === "/";
  const profileKey = useMatch("/channels/:profileKey")?.params.profileKey;
  const conversation = home || !!profileKey;
  const beside = useDockBeside();
  const current = "/" + pathname.split("/")[1];
  const team = current === "/team" || current === "/projects";
  const inboxHub = current === "/chats" || inboxPages.some(page => page.to === current);
  const { count: waiting, findings } = useWaiting(current === "/inbox" || current === "/work" || current === "/runs" || team || conversation);
  const section = profileKey || team ? "/team"
    : current === "/factory" || current === "/jobs" ? "/jobs"
    : inboxHub ? "/inbox"
    : current;
  const menu = useRef<HTMLDivElement>(null);
  const attention = usePoll(api.managerAttention, 10_000);
  useRefreshOnChange(attention.refresh);
  const manager = { to: "/", label: attention.data?.name ?? DEFAULT_MANAGER_NAME, icon: MessagesSquare };
  const channels = usePoll(api.channels, 10_000);
  useRefreshOnChange(channels.refresh);
  const decisions = replyLinks(attention.data, channels.data);
  const attentionError = attention.error ?? channels.error;
  const attentionPending = (!attention.data || !channels.data) && !attentionError;
  const ownerTotal = waiting === null || attentionPending || attentionError || findings.error || findings.work?.error
    ? undefined : waiting + decisions.length;
  const handling = attention.data?.handling ?? [];
  const runningTotal = findings.work?.data ? findings.work.data.filter(row => row.state === "running").length + handling.length : undefined;
  const [visit] = useState(inboxVisit);
  const inbox: InboxContext = { ...findings, visit, decisions, handling, plans: attention.data?.plans,
    refreshAttention: attention.refresh, ownerTotal, runningTotal, attentionPending, attentionError,
    channels: channels.data ?? undefined, channelError: channels.error };
  useEffect(() => {
    document.title = ownerTotal ? `(${ownerTotal}) pi-jobs` : "pi-jobs";
  }, [ownerTotal]);
  const activity: TeamContext["channels"] = (channels.data ?? []).map(channel => ({ ...channel, notice: signal(channel) }));
  const managerNotice = !home && attention.data ? signal(attention.data) : null;
  const unread = activity.reduce((n, channel) => n + (channel.unread ?? Number(channel.notice === "new")), 0);
  const questions = activity.some(c => c.waiting);
  const communication = managerNotice === "question" || questions ? "question" : managerNotice;
  const teamContext: TeamContext = { work: findings.work, channels: activity, manager: attention.data, managerNotice, error: channels.error ?? attention.error };

  const [node, setNode] = useState<HTMLElement | null>(null);
  // How to close the panel in the dock; null while the dock is empty.
  const [dismiss, setDismiss] = useState<(() => void) | null>(null);
  // Over the page, the panel is a dialog: the rest of the app is out of reach until it closes.
  const over = dismiss !== null && !beside;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey) ||
          event.key.toLowerCase() !== "k" || over || feedback || document.querySelector('dialog[open], [role="dialog"]')) return;
      event.preventDefault();
      menu.current?.hidePopover?.();
      setSearchOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [over, feedback]);
  const dock = useMemo<Dock>(
    () => ({
      node,
      occupy: (onDismiss) => {
        setDismiss(() => onDismiss);
        return () => setDismiss(null);
      },
    }),
    [node],
  );
  useEffect(() => {
    if (!over || !node) return;
    // Focus moves into the dialog, and back to what opened it (if it is still there) when it closes.
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    node.focus();
    const onKey = (event: KeyboardEvent) => {
      // Escape that ended an input method's composition, or that something else handled, isn't a close.
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) dismiss();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (opener?.isConnected) opener.focus();
    };
  }, [over, node, dismiss]);
  function navLink({ to, label, icon: Icon }: typeof workspace[number], tab = false) {
    const count = to === "/inbox" && !!ownerTotal;
    return <Link key={to} to={to} aria-current={section === to ? "page" : undefined}
      onClick={() => menu.current?.hidePopover?.()} className={tab ? "tab-link" : "rail-link"}>
      <Icon aria-hidden className={tab ? "size-5" : "size-[17px] shrink-0"} />
      {to !== manager.to ? label : <span className="max-w-full truncate" title={label}>{label}</span>}
      {count && <span className="nav-signal">{ownerTotal}</span>}
      {to === manager.to && (communication === "question" || !unread ? <Signal notice={communication} /> :
        <span className="nav-signal"><span aria-hidden>{unread}</span><span className="sr-only">{unread} unread agent {unread === 1 ? "message" : "messages"}</span></span>)}
    </Link>;
  }
  const feedbackAction = <button type="button" className="rail-link" onClick={() => { menu.current?.hidePopover?.(); setFeedback(true); }}>
    <MessageSquarePlus aria-hidden className="size-[17px]" />Feedback
  </button>;
  return (
    <div className={`${conversation ? "flex h-dvh flex-col md:grid-rows-[minmax(0,1fr)]" : "min-h-dvh"} md:grid md:grid-cols-[12.5rem_minmax(0,1fr)] lg:grid-cols-[14rem_minmax(0,1fr)] dock:grid-cols-[14rem_minmax(0,1fr)_auto]`}>
      <aside inert={over} className="sticky top-0 hidden h-dvh self-start border-r border-steel/30 bg-abyss md:block">
        <div className="flex h-full flex-col gap-6 overflow-y-auto px-3 py-6">
          <div className="flex items-center px-2.5"><Brand /></div>
          <button type="button" aria-keyshortcuts="Meta+k Control+k" onClick={() => setSearchOpen(true)}
            className="mx-0.5 flex min-h-10 cursor-pointer items-center gap-2 rounded-lg border border-steel/45 bg-inkwell/45 px-2.5 text-[13px] text-fog transition-colors hover:border-steel hover:text-bone">
            <Search aria-hidden className="size-4" /> Quick find <kbd className="ml-auto font-sans text-xs">⌘ K</kbd>
          </button>
          <nav aria-label="Main" className="flex flex-1 flex-col gap-1">
            {navLink(manager)}
            {workspace.map(entry => navLink(entry))}
            <div className="mt-auto pt-8">{navLink(settings)}</div>
            {feedbackAction}
          </nav>
        </div>
      </aside>

      <header inert={over} className="flex shrink-0 flex-wrap items-center justify-between border-b border-steel/25 bg-abyss px-4 pt-[calc(4px+var(--safe-top))] pb-1 md:hidden">
        <Brand />
        <div className="-mr-2 flex">
          <button type="button" aria-label="Quick find" className="icon-btn size-11" onClick={() => setSearchOpen(true)}>
            <Search aria-hidden className="size-[19px]" />
          </button>
          <button type="button" aria-label="More" popoverTarget="more-pages" className="icon-btn size-11">
            <Ellipsis aria-hidden className="size-5" />
          </button>
          <div id="more-pages" popover="auto" ref={menu}
            className="fixed inset-auto top-[calc(52px+var(--safe-top))] right-3 m-0 max-h-[calc(100dvh-68px-var(--safe-top))] w-56 overflow-auto rounded-xl border border-steel/60 bg-inkwell p-2 text-bone shadow-xl md:hidden">
            {navLink(settings)}
            {feedbackAction}
          </div>
        </div>
      </header>
      {searchOpen && <CommandPalette channels={activity} managerName={manager.label} onClose={() => setSearchOpen(false)} />}
      {feedback && <Feedback onClose={() => setFeedback(false)} />}

      <DockContext value={dock}>
        <main inert={over} className={`mx-auto w-full min-w-0 px-4 sm:px-6 lg:px-9 ${conversation
          ? "min-h-0 max-w-[1480px] flex-1 pt-2 pb-[calc(70px+var(--safe-bottom))] md:pt-6 md:pb-6"
          : "max-w-[1344px] pt-5 pb-[calc(88px+var(--safe-bottom))] md:pt-7 md:pb-12"}`}>
          <ManagerName value={manager.label}>
            <Outlet context={team ? teamContext : inbox} />
          </ManagerName>
        </main>
      </DockContext>

      {over && <div aria-hidden className="fixed inset-0 z-20 hidden bg-abyss/60 md:block" onClick={dismiss} />}
      {/* Filled by a page's side panel: a dialog over the page on narrow screens, a column beside it on wide ones. */}
      <aside
        ref={setNode}
        tabIndex={-1}
        role={over ? "dialog" : undefined}
        aria-modal={over || undefined}
        aria-label="Chat"
        className="fixed inset-0 z-30 flex flex-col bg-midnight outline-none empty:hidden md:left-auto md:w-[min(440px,100vw)] md:border-l md:border-steel/40 md:shadow-[-16px_0_40px_rgb(0_0_0/0.35)] dock:sticky dock:inset-auto dock:top-0 dock:z-auto dock:h-dvh dock:w-[400px] dock:bg-inkwell/40 dock:shadow-none"
      />

      <nav inert={over} aria-label="Main" className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-4 border-t border-steel/40 bg-abyss pb-[var(--safe-bottom)] md:hidden">
        {navLink(manager, true)}
        {workspace.map(entry => navLink(entry, true))}
      </nav>
    </div>
  );
}
