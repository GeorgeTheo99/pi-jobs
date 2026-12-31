import { ArrowUpRight, Check, CircleHelp } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { AgentChannel, AgentMail } from "../../../shared/team";
import { api } from "@/lib/api";
import { dateTime, relativeTime } from "@/lib/format";
import { useNow, usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { ErrorNote, Skeleton } from "./ui";
import { Markdown } from "./Markdown";
import { MessageUpdate } from "./RelatedWork";

export function Report({ text }: { text: string }) {
  const run = /^Run #(\d+) · ([^\n]+)(?:\n([\s\S]+))?$/.exec(text);
  if (!run) return <p className="whitespace-pre-wrap wrap-anywhere">{text}</p>;
  return <div className="space-y-1.5">
    {run[3] && <p className="whitespace-pre-wrap wrap-anywhere">{run[3]}</p>}
    <Link className="inline-flex items-start gap-1 text-[13px] text-fog underline decoration-steel underline-offset-4 hover:text-bone"
      to={`/runs/${run[1]}`}><ArrowUpRight aria-hidden className="mt-0.5 size-4 shrink-0" />{run[2]}</Link>
  </div>;
}

export function AgentMessages({ channels, manager, discuss, blocked }: {
  channels: AgentChannel[];
  manager: string;
  discuss: (message: AgentMail) => void;
  blocked: boolean;
}) {
  const [pages, setPages] = useState(1);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const now = useNow();
  const mail = usePoll(async () => {
    const page = await api.mail();
    const messages = [...page.messages];
    let before = page.nextBefore;
    for (let i = 1; i < pages && before; i++) {
      const next = await api.mail(before);
      messages.push(...next.messages);
      before = next.nextBefore;
    }
    return { messages, before };
  }, 15_000);
  useRefreshOnChange(mail.refresh);
  const refresh = mail.refresh;
  useEffect(() => { if (pages > 1) void refresh(); }, [pages, refresh]);
  const enabled = new Map(channels.map(c => [c.key, c]));
  const messages = mail.data?.messages.filter(m => enabled.has(m.key)) ?? [];
  const unread = messages.filter(m => !m.read);
  const waiting = channels.filter(c => c.waiting);
  const label = (c: Pick<AgentChannel, "key" | "name">) => channels.some(other => other.name === c.name && other.key !== c.key)
    ? `${c.name} (${c.key})` : c.name;

  async function mark(items: AgentMail[]) {
    setSaving(true);
    setError(null);
    try {
      // Only the IDs on screen at click time. No question, newer arrival or unseen page is consumed.
      for (let i = 0; i < items.length; i += 300) {
        await api.readMail(items.slice(i, i + 300).map(({ key, id }) => ({ key, id })));
      }
    } catch (e) { setError(e as Error); }
    finally { setSaving(false); }
  }

  return <section aria-label="Agent messages" className="flex min-h-0 flex-1 flex-col text-sm">
    {unread.length > 1 && <div className="flex shrink-0 items-center justify-between gap-2 py-1 text-[13px]">
      <span className="text-fog">{unread.length} unread here</span>
      <button className="btn btn-ghost btn-sm" disabled={saving} onClick={() => void mark(unread)}>Mark these read</button>
    </div>}
    <ErrorNote error={error ?? mail.error} />
    <div tabIndex={0} className="min-h-0 flex-1 divide-y divide-steel/40 overflow-y-auto overscroll-contain pr-1">
      {waiting.map(c => <Link key={c.key} to={`/channels/${c.key}`} className="block space-y-1 py-4 hover:text-amber">
        <span className="flex items-center gap-2 text-amber"><CircleHelp aria-hidden className="size-4 shrink-0" />
          <strong className="wrap-anywhere">{label(c)} needs an answer</strong></span>
        {c.question && <span className="block wrap-anywhere">{c.question}</span>}
      </Link>)}
      {!mail.data && !mail.error && <Skeleton rows={3} />}
      {mail.data && !messages.length && !waiting.length && <p className="py-5 text-fog">No messages from your agents yet.</p>}
      {messages.map(m => {
        const name = label(m);
        const iso = new Date(m.at).toISOString();
        return <article key={`${m.key}:${m.id}`} className="pt-4 pb-2 wrap-anywhere">
          <header className="mb-2 flex items-center gap-2">
            {!m.read && <span className="size-2 shrink-0 rounded-full bg-amber"><span className="sr-only">Unread</span></span>}
            <strong className="font-semibold">{name}</strong>
            <time className="ml-auto shrink-0 text-xs text-fog" dateTime={iso} title={dateTime(iso)}>{relativeTime(iso, now)}</time>
          </header>
          <MessageUpdate message={m} />
          <div className="leading-relaxed text-bone/90">
            {m.role === "report" ? <Report text={m.text} /> : m.role === "assistant" ? <Markdown text={m.text} /> :
              <p className="whitespace-pre-wrap">{m.text}</p>}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-4 text-[13px] font-medium">
            {!blocked && <button type="button" className="min-h-11 cursor-pointer text-left text-amber hover:underline" onClick={() => discuss(m)}>Ask {manager}</button>}
            <Link to={`/channels/${m.key}`} aria-label={`Reply to ${name}`} className="inline-flex min-h-11 items-center text-fog hover:text-bone">Reply</Link>
            {!m.read && <button type="button" className="ml-auto inline-flex min-h-11 cursor-pointer items-center gap-1 text-fog hover:text-bone" disabled={saving}
              aria-label={`Mark message from ${name} read`} onClick={() => void mark([m])}><Check aria-hidden className="size-4" />Mark read</button>}
          </div>
        </article>;
      })}
      {mail.data?.before && <button type="button" className="btn btn-ghost my-2" onClick={() => { setPages(pages + 1); }}>Earlier messages</button>}
    </div>
  </section>;
}
