import { Activity, ArrowDown, ArrowUp, ChevronDown, CirclePause, LoaderCircle, Square } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { ManagerAnswer, ManagerMessage, ManagerQuestion } from "../../../src/manager-types";
import { AgentSelect } from "@/components/AgentSelect";
import { Markdown } from "@/components/Markdown";
import { FactoryView } from "@/components/flow/FactoryView";
import { FlowProposalPreview } from "@/components/flow/FlowProposalPreview";
import { splitFlowProposal } from "@/lib/flowProposal";
import { ErrorNote, Skeleton } from "@/components/ui";
import { agentLabel, api } from "@/lib/api";
import { getChatDraft, setChatDraft } from "@/lib/chatState";
import { dateTime, relativeTime } from "@/lib/format";
import { useManager } from "@/lib/useManager";
import { useNow } from "@/lib/usePoll";

const Message = memo(function Message({ message }: { message: ManagerMessage }) {
  const { role, text, at } = message;
  const iso = new Date(at).toISOString();
  const owner = role === "user";
  const proposal = role === "assistant" ? splitFlowProposal(text) : null;
  if (role === "notice") return <p className="text-sm text-coral" role="status">{text}</p>;
  return (
    <article className={owner ? "ml-auto w-fit max-w-[90%] rounded-2xl rounded-br-md bg-channel px-4 py-3" : "max-w-[72ch]"}>
      <header className="mb-1.5 flex items-center gap-2 text-xs text-fog">
        {role === "review" && <Activity aria-hidden className="size-3.5 text-amber" />}
        <strong className={owner ? "sr-only" : "text-bone"}>{owner ? "You" : role === "review" ? "Inbox review" : "Pi"}</strong>
        <time dateTime={iso} title={dateTime(iso)}>{new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</time>
      </header>
      {owner ? <p className="text-[15px] leading-relaxed whitespace-pre-wrap wrap-anywhere">{text}</p> : <Markdown text={proposal?.message ?? text} />}
      {proposal && <FlowProposalPreview draft={proposal.draft} />}
    </article>
  );
});

function Question({ question, onAnswer, busy }: {
  question: ManagerQuestion;
  onAnswer: (answer: ManagerAnswer) => void;
  busy: boolean;
}) {
  return (
    <section aria-labelledby="manager-question" className="space-y-3 rounded-xl border border-steel/70 bg-inkwell p-4">
      <h2 id="manager-question" className="text-[15px] font-semibold whitespace-pre-wrap wrap-anywhere">{question.title}</h2>
      {question.message && <p className="text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere">
        {/* Keep confirmation text literal, including commands and newlines. Only link exact local IDs. */}
        {question.message.split(/(\[(?:Run|Job) #\d+\]\(\/(?:runs|jobs)\/\d+\))/).map((part, index) => {
          const target = /^\[(Run|Job) #(\d+)\]\(\/(runs|jobs)\/\2\)$/.exec(part);
          return target && target[3] === target[1].toLowerCase() + "s"
            ? <a key={index} href={`${target[3]}/${target[2]}`} className="text-amber underline" target="_blank" rel="noreferrer noopener">{target[1]} #{target[2]}</a>
            : part;
        })}
      </p>}
      <div className="flex flex-wrap gap-2">
        {question.method === "confirm" ? <>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => onAnswer({ confirmed: true })}>Confirm</button>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onAnswer({ confirmed: false })}>Decline</button>
        </> : <>
          {question.options?.map((option, index) => (
            <button key={index} type="button" className="btn btn-pi max-w-full text-left whitespace-pre-wrap wrap-anywhere"
              disabled={busy} onClick={() => onAnswer({ value: option })}>{option}</button>
          ))}
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onAnswer({ cancelled: true })}>Dismiss</button>
        </>}
      </div>
    </section>
  );
}

// Only an explicit, standalone yes/no answers the visible confirmation. A qualification
// ("yes, but …") is a new instruction, not permission for the original action.
function typedConfirmation(value: string) {
  if (/^(?:yes|confirm|proceed)[.!]?$/i.test(value.trim())) return true;
  if (/^(?:no|decline)[.!]?$/i.test(value.trim())) return false;
  return null;
}

const DRAFT = "job-manager";
const suggestions = ["What needs my attention?", "What’s ready to release?", "Find related failures"];

export function ManagerPage() {
  const { data, offline, loadEarlier } = useManager();
  const [params, setParams] = useSearchParams();
  const [draft, setDraft] = useState(() => getChatDraft(DRAFT));
  const [reply, setReply] = useState<{ id: string; text: string } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [away, setAway] = useState(false);
  const clock = useNow();
  const scroller = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const pin = useRef(true);
  const beforeLoad = useRef<{ top: number; height: number } | null>(null);
  const live = data?.live;
  const question = live?.question;
  const input = question?.allowCustom || question?.method === "input" || question?.method === "editor";
  const replyId = question ? `${live?.id}:${question.id}` : null;
  const text = question ? (reply?.id === replyId ? reply.text : question.prefill ?? "") : draft;
  const messages = data?.messages;
  const disabled = busy || offline;
  const working = live && !question && !live.review;
  const factory = params.get("view") === "factory" && !question;

  const focusAfterDraft = useRef(false);
  useEffect(() => {
    if (factory || !focusAfterDraft.current) return;
    focusAfterDraft.current = false;
    if (!question) editor.current?.focus();
  }, [factory, question]);

  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    if (beforeLoad.current) {
      node.scrollTop = beforeLoad.current.top + node.scrollHeight - beforeLoad.current.height;
      beforeLoad.current = null;
    } else if (pin.current) node.scrollTop = node.scrollHeight;
  }, [messages, live?.text, live?.activity, question?.id, factory]);

  useEffect(() => {
    if (input && !question?.allowCustom) editor.current?.focus({ preventScroll: true });
  }, [input, question?.allowCustom, question?.id]);

  async function perform(action: () => Promise<unknown>, success?: () => void) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await action(); success?.(); }
    catch (err) { setError(err as Error); }
    finally { setBusy(false); }
  }

  if (!data) return offline ? <p role="alert">Can't reach Job Manager. Reconnecting…</p> : <Skeleton rows={3} />;

  function updateDraft(value: string) {
    setDraft(value);
    setChatDraft(DRAFT, value);
  }
  function bottom() {
    pin.current = true;
    setAway(false);
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }
  function answer(result: ManagerAnswer) {
    if (live && question) void perform(() => api.answerManager(live.id, question.id, result), () => {
      setReply(null);
      bottom();
    });
  }
  function send(value: string) {
    if (!value.trim() || disabled || working) return;
    if (input) return answer({ value });
    const decision = question?.method === "confirm" ? typedConfirmation(value) : null;
    if (decision !== null) return answer({ confirmed: decision });
    if (question?.options?.includes(value.trim())) return answer({ value: value.trim() });
    const instead = live && question ? { turn: live.id, id: question.id } : undefined;
    void perform(() => api.tellManager(value.trim(), instead), () => {
      if (instead) setReply(null);
      else if (draft === value) updateDraft("");
      bottom();
      editor.current?.focus();
    });
  }
  const submit = (event: FormEvent) => { event.preventDefault(); send(text); };
  const empty = !data.messages.length && !live;
  const confirmation = question?.method === "confirm" ? typedConfirmation(text) : null;
  const Heart = data.heartbeat ? Activity : CirclePause;
  const latestReview = data.lastReview !== null ? new Date(data.lastReview).toISOString() : null;
  const now = Math.max(clock, data.lastCheck ?? 0, data.lastReview ?? 0);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="relative z-10 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-steel/40 pb-3 md:pb-5">
        <h1 className="page-heading mr-auto text-xl sm:text-2xl">Job Manager</h1>
        {!question && <nav aria-label="Manager view" className="order-last flex w-full items-baseline gap-5 text-[13px] font-semibold sm:order-none sm:mr-3 sm:w-auto">
          <Link to="/" aria-current={!factory ? "page" : undefined} className="py-2 text-fog hover:text-bone aria-[current=page]:text-amber">Conversation</Link>
          <Link to="/?view=factory" aria-current={factory ? "page" : undefined} className="py-2 text-fog hover:text-bone aria-[current=page]:text-amber">Factory</Link>
        </nav>}
        <details className="group">
          <summary className="btn btn-ghost list-none px-2.5 [&::-webkit-details-marker]:hidden">
            <Heart aria-hidden className={`size-4 ${data.heartbeat ? "text-green" : ""}`} />
            {data.heartbeat ? "Heartbeat" : "Heartbeat off"}
            <ChevronDown aria-hidden className="size-3 group-open:rotate-180" />
          </summary>
          <div className="absolute top-[calc(100%-4px)] right-0 z-10 w-80 max-w-full space-y-3 rounded-xl border border-steel bg-inkwell p-4 text-sm shadow-lg">
            <p>Checks the Inbox locally every 5 minutes. Pi reviews changes and checks in at least hourly, even with the tab closed. Reviews use model tokens.</p>
            {data.lastCheck !== null && <p className="text-fog">Last check: {relativeTime(new Date(data.lastCheck).toISOString(), now)}</p>}
            {latestReview && <p className="text-fog">Last review: <time dateTime={latestReview} title={dateTime(latestReview)}>{relativeTime(latestReview, now)}</time></p>}
            <button type="button" disabled={disabled} className="btn btn-pi" onClick={() => void perform(() => api.changeManager({ heartbeat: !data.heartbeat }))}>
              {data.heartbeat ? "Pause heartbeat" : "Start heartbeat"}
            </button>
          </div>
        </details>
      </header>
      {data.heartbeat && data.reviewError && <p className="py-2 text-sm text-coral" role="alert">{data.reviewError}</p>}
      {factory && <div className="min-h-0 flex-1 overflow-auto py-4">
        <FactoryView embedded onAsk={working || disabled ? undefined : (prompt) => {
          // Never send the question or discard a draft just because a stage was selected.
          const question = draft.trim() ? `${draft}\n\n${prompt}` : prompt;
          if (question.length > 20000) {
            setError(new Error("The question won’t fit alongside your draft. Shorten the draft or choose fewer items."));
          } else updateDraft(question);
          focusAfterDraft.current = true;
          setParams({});
        }} />
      </div>}
      <div ref={scroller} hidden={factory} aria-label="Conversation" role="region" tabIndex={0}
        onScroll={event => {
          const node = event.currentTarget;
          pin.current = node.scrollHeight - node.clientHeight - node.scrollTop < 64;
          setAway(!pin.current);
        }}
        className="-mx-1 min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 [overflow-anchor:none]">
        {empty ? (
          <div className="mx-auto flex min-h-full max-w-xl flex-col justify-center py-8">
            <h2 className="mb-2 text-[26px] leading-tight font-bold tracking-tight sm:text-[32px]">What should we work on?</h2>
            <p className="mb-6 text-sm leading-relaxed text-fog">Pi can manage jobs, run commands and edit files on this server.</p>
            <div className="flex flex-wrap gap-2">
              {suggestions.map(s => <button type="button" className="btn btn-ghost" disabled={disabled} key={s} onClick={() => send(s)}>{s}</button>)}
            </div>
          </div>
        ) : (
          <div className="space-y-6 py-5 md:py-7">
            {data.hasEarlier && <button className="btn btn-ghost" type="button" disabled={disabled} onClick={() => void perform(async () => {
              const node = scroller.current!;
              const previous = { height: node.scrollHeight, top: node.scrollTop };
              await loadEarlier(data.messages[0]!.id);
              beforeLoad.current = previous;
            })}>Earlier messages</button>}
            <div role="log" aria-label="Messages" aria-live="polite" className="space-y-6">
              {data.messages.map(message => <Message key={message.id} message={message} />)}
            </div>
            {live?.text && <Markdown text={live.text.split("```pi-jobs-flow")[0]} className="max-w-[72ch]" />}
            {question ? <Question question={question} onAnswer={answer} busy={disabled} /> : live && (
              <p role="status" className="flex items-center gap-2 text-sm text-fog">
                <LoaderCircle aria-hidden className="size-4 animate-spin text-amber motion-reduce:animate-none" />
                <span className="first-letter:uppercase">{live.activity}</span>
              </p>
            )}
          </div>
        )}
      </div>
      <div hidden={factory} className="relative shrink-0 pt-2">
        {away && <button type="button" className="btn btn-ghost absolute bottom-full left-1/2 mb-2 -translate-x-1/2 bg-inkwell" onClick={bottom}>
          <ArrowDown aria-hidden className="size-4" />Latest
        </button>}
        {offline && <p role="alert" className="mb-2 text-sm text-coral">Disconnected. Reconnecting…</p>}
        <ErrorNote error={error} />
        <form onSubmit={submit} className="rounded-2xl border border-steel/70 bg-inkwell px-3 pt-3 pb-2 focus-within:border-amber/70 sm:px-4 sm:pb-3">
          <textarea ref={editor} rows={2} maxLength={20000} value={text} readOnly={busy}
            onChange={e => replyId ? setReply({ id: replyId, text: e.target.value }) : updateDraft(e.target.value)}
            aria-label={question ? "Reply to Pi" : "Message Job Manager"}
            aria-describedby={question ? "manager-question" : undefined}
            placeholder={input ? question.placeholder || "Type your answer" : question?.method === "confirm" ? "Yes, no, or different instructions" : question ? "Type a different instruction" : "Ask Pi or give instructions"}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !working) {
                event.preventDefault();
                send(text);
              }
            }}
            className="block max-h-[25dvh] min-h-12 w-full resize-none bg-transparent text-base leading-relaxed placeholder:text-fog focus-visible:outline-none [field-sizing:content]" />
          <div className="mt-1 flex items-center justify-between gap-2">
            <AgentSelect value={data.agent} onChange={agent => void perform(() => api.changeManager({ agent }))}
              defaultLabel={`Default: ${agentLabel(data.defaultAgent)}`} ariaLabel="Job Manager agent" disabled={disabled || !!live} piOnly
              className="field w-auto max-w-[min(44vw,260px)] truncate border-transparent bg-transparent px-1 py-1 text-[13px] text-fog" />
            {working ? (
              <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => void perform(() => api.stopManager(live.id))}>
                <Square aria-hidden className="size-3 fill-current" /> Stop
              </button>
            ) : (
              <button type="submit" className="btn btn-primary" disabled={disabled || !text.trim()}>
                {confirmation !== null ? (confirmation ? "Confirm" : "Decline") : question && !input ? "Send instead" : "Send"} <ArrowUp aria-hidden className="size-4" />
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
