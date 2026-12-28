import { Activity, CalendarClock, ChevronDown, Ellipsis, Inbox, MessageSquare, MessageSquarePlus, MessagesSquare, Search, Settings, Target, Terminal, Users, Workflow } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, Outlet, useLocation, useMatch } from "react-router-dom";
import type { AgentChannel } from "../../../shared/team";
import { api } from "@/lib/api";
import { WAITING_STATES } from "@/lib/items";
import { Feedback } from "./Feedback";
import { CommandPalette } from "./CommandPalette";
import { DockContext, useDockBeside, type Dock } from "@/lib/dock";
import { usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { withPi } from "@/lib/inbox";
import { seenKey } from "@/lib/useManager";

const manager = { to: "/", label: "Manager", icon: MessagesSquare };
const workspace = [
  { to: "/inbox", label: "Inbox", icon: Inbox },
  { to: "/outcomes", label: "Outcomes", icon: Target },
  { to: "/factory", label: "Factory", icon: Workflow },
];
const operations = [
  { to: "/team", label: "Agents", icon: Users },
  { to: "/jobs", label: "Jobs", icon: CalendarClock },
  { to: "/runs", label: "Activity", icon: Activity },
  { to: "/sessions", label: "Sessions", icon: Terminal },
];
const settings = { to: "/settings", label: "Settings", icon: Settings };
const more = [...operations, settings];

function Brand() {
  return <Link to="/" aria-label="pi-jobs home" className="inline-flex items-center gap-2.5 rounded-md">
    <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="size-7" />
    <span className="text-[18px] font-bold tracking-[-0.04em]">pi-jobs</span>
  </Link>;
}

function signal({ latest, waiting, key }: { latest: number; waiting: boolean; key?: string }) {
  if (waiting) return "question";
  return latest > Number(window.localStorage?.getItem?.(seenKey(key)) ?? 0) ? "new" : null;
}

function Signal({ notice }: { notice: ReturnType<typeof signal> }) {
  if (!notice) return null;
  return <span className="nav-signal shrink-0">
    <span aria-hidden>{notice === "new" ? "•" : "!"}</span>
    <span className="sr-only">: {notice === "new" ? "New message" : "Pi needs an answer"}</span>
  </span>;
}

function channelTabs(channels: AgentChannel[], profileKey?: string) {
  const counts = new Map([[manager.label, 1]]);
  for (const { name } of channels) counts.set(name, (counts.get(name) ?? 0) + 1);
  return channels.map(channel => ({
    key: channel.key, current: channel.key === profileKey,
    label: counts.get(channel.name)! > 1 ? `${channel.name} (${channel.key})` : channel.name,
    notice: channel.key === profileKey ? null : signal(channel),
  } as const));
}

function ChannelTabs({ tabs, mobile = false }: { tabs: ReturnType<typeof channelTabs>; mobile?: boolean }) {
  const menu = useRef<HTMLDivElement>(null);
  function link(tab: typeof tabs[number], compact = false) {
    return <Link key={tab.key} to={`/channels/${tab.key}`} aria-current={tab.current ? "page" : undefined}
      onClick={() => menu.current?.hidePopover?.()} title={tab.label} className={compact ? "rail-link min-w-0 flex-1 gap-1 px-2" : "rail-link"}>
      <MessageSquare aria-hidden className="size-[17px] shrink-0" />
      <span className={compact ? "truncate" : "wrap-anywhere"}>{tab.label}</span>
      <Signal notice={tab.notice} />
    </Link>;
  }
  if (!mobile) return <div role="group" aria-label="Agent messages" className="max-h-[32dvh] space-y-1 overflow-y-auto">
    {tabs.map(tab => link(tab))}
  </div>;
  const active = tabs.find(tab => tab.current);
  const visible = active && active !== tabs[0] ? [tabs[0], active] : tabs.slice(0, 2);
  const overflow = tabs.filter(tab => !visible.includes(tab));
  return <nav aria-label="Agent messages" className="flex w-full items-center gap-1">
    {visible.map(tab => link(tab, true))}
    {!!overflow.length && <>
      <button type="button" popoverTarget="all-channels" className="rail-link w-auto shrink-0 gap-1 px-2">
        <span aria-hidden>All</span><span className="sr-only">All agent conversations</span><ChevronDown aria-hidden className="size-4" />
        <Signal notice={overflow.some(t => t.notice === "question") ? "question" : overflow.some(t => t.notice) ? "new" : null} />
      </button>
      <div id="all-channels" popover="auto" ref={menu}
        className="fixed inset-auto top-[calc(100px+var(--safe-top))] inset-x-3 m-0 max-h-[calc(100dvh-180px-var(--safe-top)-var(--safe-bottom))] w-auto overflow-auto rounded-xl border border-steel/60 bg-inkwell p-2 text-bone shadow-xl md:hidden">
        {tabs.map(tab => link(tab))}
      </div>
    </>}
  </nav>;
}

/** Count findings separately: they can outlive every waiting run. Share one poll with the Inbox. */
function useWaiting(showWork: boolean) {
  // On wide Manager screens this one response also supplies the work beside the conversation.
  const { data, refresh, error } = usePoll(() => api.items(showWork ? {} : { waiting: true, limit: 200 }), 5000, [showWork]);
  useRefreshOnChange(refresh);
  const findings = usePoll(api.findings, 5000);
  const count = (data?.filter(item => WAITING_STATES.includes(item.state) && !withPi(item)).length ?? 0) + (findings.data?.length ?? 0);
  useEffect(() => {
    document.title = count > 0 ? `(${count}) pi-jobs` : "pi-jobs";
  }, [count]);
  return { count, findings: { ...findings, work: showWork ? { data, error } : null } };
}

export type InboxContext = ReturnType<typeof useWaiting>["findings"];

export function Layout() {
  const [feedback, setFeedback] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const { pathname } = useLocation();
  const home = pathname === "/";
  const profileKey = useMatch("/channels/:profileKey")?.params.profileKey;
  const conversation = home || !!profileKey;
  const beside = useDockBeside();
  const { count: waiting, findings } = useWaiting(home && beside);
  const current = pathname.split("/")[1];
  const section = current === "chats" ? "/sessions" : "/" + current;
  const menu = useRef<HTMLDivElement>(null);
  const attention = usePoll(() => home ? Promise.resolve(null) : api.managerAttention(), home ? null : 10_000, [home]);
  const channels = usePoll(api.channels, 10_000);
  useRefreshOnChange(channels.refresh);
  const tabs = useMemo(() => channelTabs(channels.data ?? [], profileKey), [channels.data, profileKey]);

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
    const count = to === "/inbox" && waiting > 0;
    return <Link key={to} to={to} aria-current={section === to ? "page" : undefined}
      onClick={() => menu.current?.hidePopover?.()} className={tab ? "tab-link" : "rail-link"}>
      <Icon aria-hidden className={tab ? "size-5" : "size-[17px]"} />
      {label}
      {count && <span className="nav-signal">{waiting}</span>}
      {to === "/" && !home && attention.data && <Signal notice={signal(attention.data)} />}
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
            {!!tabs.length && <ChannelTabs tabs={tabs} />}
            {workspace.map(entry => navLink(entry))}
            <div className="mx-3 my-4 border-t border-steel/35" />
            {operations.map(entry => navLink(entry))}
            <div className="mt-auto pt-8">{navLink(settings)}</div>
            {feedbackAction}
          </nav>
        </div>
      </aside>

      <header inert={over} className="flex shrink-0 flex-wrap items-center justify-between border-b border-steel/25 bg-abyss px-4 pt-[calc(4px+var(--safe-top))] pb-1 md:hidden">
        <Brand />
        <button type="button" aria-label="Quick find" className="icon-btn -mr-2 size-11" onClick={() => setSearchOpen(true)}>
          <Search aria-hidden className="size-[19px]" />
        </button>
        {!!tabs.length && <ChannelTabs tabs={tabs} mobile />}
      </header>
      {searchOpen && <CommandPalette onClose={() => setSearchOpen(false)} />}
      {feedback && <Feedback onClose={() => setFeedback(false)} />}

      <DockContext value={dock}>
        <main inert={over} className={`mx-auto w-full min-w-0 px-4 sm:px-6 lg:px-9 ${conversation
          ? "min-h-0 max-w-[1480px] flex-1 pt-2 pb-[calc(70px+var(--safe-bottom))] md:pt-6 md:pb-6"
          : "max-w-[1344px] pt-5 pb-[calc(88px+var(--safe-bottom))] md:pt-7 md:pb-12"}`}>
          <Outlet context={findings} />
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

      <nav inert={over} aria-label="Main" className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-5 border-t border-steel/40 bg-abyss pb-[var(--safe-bottom)] md:hidden">
        {navLink(manager, true)}
        {workspace.map(entry => navLink(entry, true))}
        <button type="button" popoverTarget="more-pages" className="tab-link" data-active={more.some(e => e.to === section)}>
          <Ellipsis aria-hidden className="size-5" />More
        </button>
        <div id="more-pages" popover="auto" ref={menu}
          className="fixed inset-auto right-3 bottom-[calc(68px+var(--safe-bottom))] m-0 max-h-[calc(100dvh-88px-var(--safe-bottom))] w-56 overflow-auto rounded-xl border border-steel/60 bg-inkwell p-2 text-bone shadow-xl md:hidden">
          {more.map(entry => navLink(entry))}
          {feedbackAction}
        </div>
      </nav>
    </div>
  );
}
