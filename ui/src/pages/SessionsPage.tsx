import { ExternalLink, MessagesSquare, Terminal } from "lucide-react";
import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ResumeInPi, ReturnToJobs } from "@/components/Handoff";
import { OpenInPi } from "@/components/OpenInPi";
import { ErrorNote, PageHeader, Skeleton } from "@/components/ui";
import { api, agentLabel, type HandoffRecord } from "@/lib/api";
import { canResume, focusLabel, handoffStatus, openHandoffSession } from "@/lib/handoff";
import { useLastChatId } from "@/lib/chatState";
import { flowUrl, relativeTime } from "@/lib/format";
import { inboxPages } from "@/lib/navigation";
import { useNow, usePoll, useRefreshOnChange } from "@/lib/usePoll";

const filters = ["All", "Live", "With Pi", "Needs review", "Interrupted", "Chats"];

function PiSession({ links, refresh, now }: { links: HandoffRecord[]; refresh: () => void; now: number }) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const h = links[0]!;
  const held = links.filter((link) => link.itemId && !link.returnedAt);
  const live = h.alive && h.exitCode == null;
  const title = h.profile?.topic
    ? `${[h.profile.profileName, h.profile.productName].filter(Boolean).join(" · ")}: ${h.profile.topic}`
    : links.length === 1 ? h.title ?? h.tmuxWindowName : h.tmuxWindowName;
  async function open() {
    setOpening(true);
    setError(null);
    try {
      setNotice((await openHandoffSession(h)).message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(false);
      refresh();
    }
  }
  return <li className="flex flex-col gap-3 py-4 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
    <div className="grid min-w-0 gap-1 sm:min-w-56 sm:flex-1">
      <div className="flex items-center gap-2">
        <Terminal aria-hidden className="size-4 shrink-0 text-amber" />
        <strong className="text-sm wrap-anywhere" title={h.tmuxWindowName}>{title}</strong>
      </div>
      <p className="text-xs text-fog">
        <span className={live ? "text-green" : ""}>{handoffStatus(h)}</span> · {agentLabel(h.agent)} · {relativeTime(h.createdAt, now)}
        {held.length > 0 && <span className="text-amber"> · {held.length} {held.length === 1 ? "item" : "items"} held by Pi</span>}
      </p>
      {links.some((r) => r.jobId !== null) && <details className="text-xs text-fog">
        <summary className="cursor-pointer py-1 hover:text-bone">{links.length} linked {h.itemId ? "item" : "job"}{links.length !== 1 && "s"}</summary>
        <div className="flex flex-wrap gap-2">
          {links.map((link) => <span key={link.id} className="flex flex-wrap items-baseline gap-2">
            <Link className="underline hover:text-bone" to={link.runId ? `/runs/${link.runId}` : `/jobs/${link.jobId}`}>
              {links.length > 1 && link.title && `${link.title} · `}{link.itemId ? `Item #${link.itemId}${link.returnedAt ? " · returned" : ""}` : `Job #${link.jobId}`}
            </Link>
            {link.flow && link.jobId && <Link className="underline hover:text-bone"
              to={flowUrl(link.jobId, link.flow === "run" && link.runId ? link.runId : undefined)}>
              {link.flow === "run" ? `Run #${link.runId} flow` : "Job flow"}
            </Link>}
          </span>)}
        </div>
      </details>}
      {h.resumeBlocked && !!held.length && !live && <p className="text-xs text-fog">This group changed. Return the remaining items or open them in a new session.</p>}
      {notice && <p role="status" className="text-xs text-fog">{notice}</p>}
      <ErrorNote error={error} />
    </div>
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {held.length > 0 && <ReturnToJobs ids={held.map((r) => r.id)} bulk={held.length > 1} onReturned={refresh} />}
      {links.every(canResume) ? <ResumeInPi handoff={h} onResumed={(message) => { setNotice(message); refresh(); }} /> : h.alive && (
        <button className="btn btn-pi btn-sm" type="button" disabled={opening} onClick={() => void open()}>
          <ExternalLink aria-hidden className="size-3.5" />{opening ? "Opening…" : focusLabel(h)}
        </button>
      )}
    </div>
  </li>;
}

export function SessionsPage() {
  const lastChatId = useLastChatId();
  const pi = usePoll(api.handoffs, 6000);
  const chats = usePoll(api.chats, 8000);
  useRefreshOnChange(pi.refresh);
  useRefreshOnChange(chats.refresh);
  const now = useNow();
  const [params, setParams] = useSearchParams();
  const filter = filters.find((f) => f === params.get("filter")) ?? "All";
  const grouped = new Map<string, HandoffRecord[]>();
  for (const h of pi.data ?? []) {
    const key = h.sessionId ?? `link:${h.id}`;
    const links = grouped.get(key) ?? [];
    links.push(h);
    grouped.set(key, links);
  }
  const entries = [
    ...Array.from(grouped, ([id, links]) => {
      const h = links[0]!;
      return { id: "pi:" + id, time: h.createdAt, live: h.alive && h.exitCode == null,
        held: links.some((r) => r.itemId && !r.returnedAt), interrupted: links.every(canResume) && h.exitCode != null && h.exitCode !== 0,
        links, chat: null };
    }),
    ...(chats.data ?? []).map((chat) => ({
      id: "chat:" + chat.id, time: chat.updatedAt, live: chat.busy, held: false,
      interrupted: chat.lastTurn?.status === "failed" || chat.lastTurn?.status === "canceled", chat, links: null,
    })),
  ].filter((e) => filter === "All" || (filter === "Chats" && e.chat) || (filter === "Live" && e.live) ||
    (filter === "With Pi" && e.held) || (filter === "Needs review" && e.chat?.lastTurn?.actions.some((a) => a.status === "proposed")) ||
    (filter === "Interrupted" && e.interrupted))
    .sort((a, b) => Number(b.live) - Number(a.live) || b.time.localeCompare(a.time));
  return <>
    <PageHeader title="Sessions" tabs={{ label: "Inbox views", pages: inboxPages }} actions={<>
      <OpenInPi scope="sessions" />
      {lastChatId !== null && <Link className="btn btn-ghost" to={`/chats/${lastChatId}`}>Resume chat</Link>}
      <Link className="btn btn-ghost" to="/chats"><MessagesSquare aria-hidden className="size-4" /> New chat</Link>
    </>} />
    <div className="segmented max-w-full flex-wrap" role="group" aria-label="Filter sessions">
      {filters.map((f) => <button key={f} type="button" aria-pressed={filter === f}
        onClick={() => setParams(f === "All" ? {} : { filter: f }, { replace: true })}>{f}</button>)}
    </div>
    <ErrorNote error={pi.error ?? chats.error} />
    {entries.length ? <ul aria-label="Recent sessions" className="mt-4 divide-y divide-steel/40 border-y border-steel/40">
      {entries.map(({ id, chat, links }) => {
        if (links) return <PiSession key={id} links={links} now={now} refresh={() => void pi.refresh()} />;
        const pending = chat.lastTurn?.actions.filter((a) => a.status === "proposed").length ?? 0;
        return <li key={id}>
          <Link to={`/chats/${chat.id}`} className="grid min-w-0 gap-1 py-4 text-sm hover:text-amber">
            <span className="flex items-center gap-2 font-semibold">
              <MessagesSquare aria-hidden className="size-4 shrink-0 text-fog" />
              <span className="truncate">{chat.title || "Chat"}</span>
            </span>
            <span className="text-xs text-fog">
              {chat.busy ? "Replying" : chat.lastTurn?.status === "failed" ? "Failed" : chat.lastTurn?.status === "canceled" ? "Stopped" : "Chat"}
              {" · "}{agentLabel(chat.agent)} · {relativeTime(chat.updatedAt, now)}
              {pending > 0 && <span className="text-amber"> · {pending} to review</span>}
            </span>
          </Link>
        </li>;
      })}
    </ul> : (pi.data === null && !pi.error) || (chats.data === null && !chats.error) ? <Skeleton /> :
      <p className="py-12 text-center text-sm text-fog">{filter === "All" ? "No sessions yet." : "No matching sessions."}</p>}
  </>;
}
