import { ArrowUp, LoaderCircle, Square } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { DecisionDiscussion } from "../../../src/manager-types";
import { api } from "@/lib/api";
import { getChatDraft, setChatDraft } from "@/lib/chatState";
import type { Need } from "@/lib/managerNeeds";
import { usePoll } from "@/lib/usePoll";
import { Markdown } from "./Markdown";
import { ErrorNote, Skeleton } from "./ui";

/** Deliberately separate from the reply/confirmation composer. A draft, its
 * delivery key and its history belong to just this decision. */
export function BlockerDiscussion({ need }: { need: Need }) {
  // Manual refresh after Ask doesn't replace an existing polling timer.
  // Stay responsive for the first reply as well as subsequent questions.
  const { data, error, refresh } = usePoll(() => api.decisionDiscussion(need.target), 1500, [need.target]);
  return <section aria-label="Discussion" className="flex min-h-0 flex-1 flex-col">
    <nav className="flex min-h-11 shrink-0 items-center justify-between gap-4 text-sm text-amber">
      <Link to="/?view=needs-you">← Needs you</Link>
      <Link className="font-medium hover:underline" to={need.to} state={{ fromNeeds: true }}>{need.action} →</Link>
    </nav>
    <div className="shrink-0 border-b border-steel/40 pb-3">
      <h2 className="max-h-[25cqh] overflow-y-auto font-semibold text-bone wrap-anywhere">{need.title}</h2>
      <p className="mt-1 text-sm text-fog">Asking a question won’t answer this request or approve work.</p>
    </div>
    {error && <div className="flex items-center gap-2 py-2"><ErrorNote error={error} />
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refresh()}>Retry</button></div>}
    {!data ? !error && <Skeleton rows={3} /> : <DiscussionThread key={data.revision} need={need} data={data} offline={!!error} refresh={refresh} />}
  </section>;
}

function DiscussionThread({ need, data, offline, refresh }: {
  need: Need; data: DecisionDiscussion; offline: boolean; refresh: () => Promise<DecisionDiscussion | null>;
}) {
  const key = `discuss:${need.target}:${data.revision}`;
  const [text, setText] = useState(() => getChatDraft(key));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const delivery = `${key}:request`;
  const log = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const last = data.turns.at(-1);
  const running = last?.status === "running";
  useLayoutEffect(() => {
    const node = log.current;
    if (node && pinned.current) node.scrollTop = node.scrollHeight;
  }, [last?.id, last?.status]);
  function draft(value: string) {
    if (getChatDraft(key).trim() !== value.trim()) setChatDraft(delivery, "");
    setText(value);
    setChatDraft(key, value);
  }
  async function send() {
    if (busy || offline) return;
    setBusy(true);
    setError(null);
    try {
      if (running) await api.stopDiscussion(need.target, last.id);
      else {
        const question = text.trim();
        if (!question) return;
        const requestId = getChatDraft(delivery) || crypto.randomUUID();
        setChatDraft(delivery, requestId);
        await api.discussDecision(need.target, { question, requestId, revision: data.revision });
        // A late acknowledgement can't erase a new draft after navigation.
        if (getChatDraft(delivery) === requestId && getChatDraft(key).trim() === question) draft("");
        pinned.current = true;
      }
      await refresh();
    } catch (err) { setError(err as Error); }
    finally { setBusy(false); }
  }
  return <>
    <div role="log" ref={log} aria-label="Discussion messages" aria-live="polite" className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain py-4"
      onScroll={e => { const node = e.currentTarget; pinned.current = node.scrollHeight - node.clientHeight - node.scrollTop < 64; }}>
      {need.detail && <p className="text-sm leading-relaxed text-fog wrap-anywhere">{need.detail}</p>}
      {data.turns.map(turn => <div className="space-y-4" key={turn.id}>
        <p className="ml-auto w-fit max-w-[90%] rounded-xl rounded-br-sm bg-channel/85 px-4 py-2.5 text-[15px] whitespace-pre-wrap wrap-anywhere">{turn.question}</p>
        <div className="max-w-[72ch] space-y-1">
          <h3 className="text-sm font-semibold">{data.agent}</h3>
          {turn.status === "completed" && turn.answer ? <Markdown text={turn.answer} />
            : turn.status === "running" ? <p className="flex items-center gap-2 text-sm text-fog"><LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />Thinking…</p>
              : <p className="text-sm text-fog">{turn.status === "stopped" ? "Stopped." : turn.answer || "The answer was interrupted. Ask again to continue."}</p>}
        </div>
      </div>)}
    </div>
    <ErrorNote error={error} />
    <form className="flex shrink-0 items-end gap-2 py-2" onSubmit={e => { e.preventDefault(); if (!running) void send(); }}>
      <textarea className="field max-h-36 min-w-0 grow resize-none text-base" rows={2} maxLength={20000} value={text}
        aria-label={`Ask ${data.agent}`} placeholder={`Ask ${data.agent}…`} readOnly={busy}
        onChange={e => draft(e.target.value)} onKeyDown={e => {
          if (!running && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
        }} />
      {running ? <button type="button" className="btn btn-ghost" disabled={offline || busy} onClick={() => void send()}><Square className="size-4" aria-hidden />Stop</button>
        : <button type="submit" className="btn btn-primary" disabled={offline || busy || !text.trim()}>Ask <ArrowUp className="size-4" aria-hidden /></button>}
    </form>
  </>;
}
