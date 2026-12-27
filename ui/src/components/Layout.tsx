import { Activity, CalendarClock, Inbox, MessagesSquare, MessageSquarePlus, Search, Settings, Terminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { api } from "@/lib/api";
import { Feedback } from "./Feedback";
import { CommandPalette } from "./CommandPalette";
import { DockContext, useDockBeside, type Dock } from "@/lib/dock";
import { usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { MANAGER_SEEN } from "@/lib/useManager";

const NAV = [
  { to: "/", label: "Job Manager", icon: MessagesSquare, end: true, badge: false },
  { to: "/inbox", label: "Inbox", icon: Inbox, end: true, badge: true },
  { to: "/jobs", label: "Jobs", icon: CalendarClock, end: false, badge: false },
  { to: "/sessions", label: "Sessions", icon: Terminal, end: false, badge: false },
  { to: "/runs", label: "Activity", icon: Activity, end: false, badge: false },
  { to: "/settings", label: "Settings", icon: Settings, end: false, badge: false },
];

function Brand() {
  return (
    <div className="flex items-center gap-2.5">
      <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="size-7" />
      <span className="text-[15px] font-extrabold tracking-[-0.02em]">pi-jobs</span>
    </div>
  );
}

/** Count findings separately: they can outlive every waiting run. Share one poll with the Inbox. */
function useWaiting() {
  const { data, refresh } = usePoll(() => api.items({ waiting: true, limit: 200 }), 5000);
  useRefreshOnChange(refresh);
  const findings = usePoll(api.findings, 5000);
  const count = (data?.length ?? 0) + (findings.data?.length ?? 0);
  useEffect(() => {
    document.title = count > 0 ? `(${count}) pi-jobs` : "pi-jobs";
  }, [count]);
  return { count, findings };
}

export type InboxContext = ReturnType<typeof useWaiting>["findings"];

function Badge({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className="ml-auto inline-flex min-w-5 items-center justify-center rounded-full bg-amber px-1.5 text-[11px] leading-5 font-bold text-midnight tabular-nums">
      {count}
    </span>
  );
}

export function Layout() {
  const { count: waiting, findings } = useWaiting();
  const [feedback, setFeedback] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const { pathname } = useLocation();
  const inChats = pathname === "/chats" || pathname.startsWith("/chats/");
  const home = pathname === "/";
  const attention = usePoll(() => home ? Promise.resolve(null) : api.managerAttention(), home ? null : 10_000, [home]);
  const alert = !home && attention.data && (attention.data.waiting || attention.data.latest > Number(window.localStorage?.getItem?.(MANAGER_SEEN) ?? 0))
    ? <span className="ml-auto text-xs font-bold text-amber" role="status">
        <span aria-hidden>{attention.data.waiting ? "!" : "●"}</span>
        <span className="sr-only">{attention.data.waiting ? "Pi needs an answer" : "New message"}</span>
      </span>
    : null;

  const [node, setNode] = useState<HTMLElement | null>(null);
  // How to close the panel in the dock; null while the dock is empty.
  const [dismiss, setDismiss] = useState<(() => void) | null>(null);
  const beside = useDockBeside();
  // Over the page, the panel is a dialog: the rest of the app is out of reach until it closes.
  const over = dismiss !== null && !beside;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey) ||
          event.key.toLowerCase() !== "k" || over || feedback || document.querySelector('dialog[open], [role="dialog"]')) return;
      event.preventDefault();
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
  return (
    <div className={`${home ? "flex h-dvh flex-col md:grid-rows-[minmax(0,1fr)]" : "min-h-dvh"} md:grid md:grid-cols-[210px_minmax(0,1fr)] dock:grid-cols-[210px_minmax(0,1fr)_auto]`}>
      <aside inert={over} className="sticky top-0 hidden h-dvh self-start border-r border-steel/30 bg-inkwell/70 md:block">
        <div className="flex h-full flex-col gap-6 overflow-y-auto px-3 py-5">
          <div className="px-2">
            <Brand />
          </div>
          <nav aria-label="Main" className="flex flex-1 flex-col gap-1">
            <button type="button" aria-keyshortcuts="Meta+k Control+k" onClick={() => setSearchOpen(true)}
              className="mb-3 flex min-h-10 cursor-pointer items-center gap-2 rounded-lg border border-steel/50 px-3 text-[13px] text-fog hover:bg-channel">
              <Search aria-hidden className="size-4" /> Quick find <kbd className="ml-auto text-xs">⌘ K</kbd>
            </button>
            {NAV.map(({ to, label, icon: Icon, end, badge }) => {
              return (
                <NavLink
                  key={to}
                  to={to}
                  end={end}
                  aria-current={to === "/sessions" && inChats ? "page" : undefined}
                  className={({ isActive }) => {
                    const active = isActive || (to === "/sessions" && inChats);
                    return `${to === "/settings" ? "mt-auto" : ""} flex min-h-10 items-center gap-2.5 rounded-[10px] px-3 text-[13px] font-semibold transition-colors duration-150 ${
                      active ? "bg-channel text-bone" : "text-fog hover:bg-channel/60 hover:text-bone"
                    }`;
                  }}
                >
                  <Icon aria-hidden className="size-4" />
                  {label}
                  {to === "/" && alert}
                  {badge && <Badge count={waiting} />}
                </NavLink>
              );
            })}
            <button type="button" onClick={() => setFeedback(true)} className="flex min-h-10 cursor-pointer items-center gap-2.5 rounded-[10px] px-3 text-[13px] font-semibold text-fog hover:bg-channel/60 hover:text-bone">
              <MessageSquarePlus aria-hidden className="size-4" />
              Feedback
            </button>
          </nav>
        </div>
      </aside>

      <header inert={over} className="flex items-center px-4 pt-[calc(12px+var(--safe-top))] pb-1 md:hidden">
        <Brand />
        <button type="button" aria-label="Quick find" className="icon-btn ml-auto" onClick={() => setSearchOpen(true)}>
          <Search aria-hidden className="size-4" />
        </button>
        <NavLink to="/settings" aria-label="Settings" className="icon-btn"><Settings aria-hidden className="size-4" /></NavLink>
        <button type="button" className="btn text-bone hover:bg-channel" onClick={() => setFeedback(true)}>
          <MessageSquarePlus aria-hidden className="size-4" />
          Feedback
        </button>
      </header>
      {searchOpen && <CommandPalette onClose={() => setSearchOpen(false)} />}
      {feedback && <Feedback onClose={() => setFeedback(false)} />}

      {/* The page's side panel portals into the dock, so the page itself can be inert under a dialog. */}
      <DockContext value={dock}>
        <main inert={over} className={`mx-auto w-full min-w-0 px-4 sm:px-8 ${home
          ? "min-h-0 max-w-[1216px] flex-1 pt-3 pb-[calc(68px+var(--safe-bottom))] md:pt-8 md:pb-6"
          : "max-w-[1216px] pt-5 pb-[calc(88px+var(--safe-bottom))] md:pt-9 md:pb-12"}`}>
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

      <nav
        inert={over}
        aria-label="Main"
        className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-5 border-t border-steel/40 bg-abyss/95 pb-[var(--safe-bottom)] backdrop-blur md:hidden"
      >
        {NAV.filter(entry => entry.to !== "/settings").map(({ to, label, icon: Icon, end, badge }) => {
          return (
            <NavLink
              key={to}
              to={to}
              aria-label={to === "/" ? label : undefined}
              end={end}
              className={({ isActive }) => {
                const active = isActive || (to === "/sessions" && inChats);
                return `relative flex h-14 flex-col items-center justify-center gap-0.5 text-[11px] font-semibold ${active ? "text-amber" : "text-fog"}`;
              }}
            >
              <span className="relative">
                <Icon aria-hidden className="size-5" />
                {to === "/" && alert && <span className="absolute -top-1 -right-2.5">{alert}</span>}
                {badge && waiting > 0 && (
                  <span className="absolute -top-1.5 -right-2.5 min-w-4 rounded-full bg-amber px-1 text-center text-[10px] leading-4 font-bold text-midnight">
                    {waiting}
                  </span>
                )}
              </span>
              {to === "/" ? "Manager" : label}
            </NavLink>
          );
        })}
      </nav>
    </div>
  );
}
