import { Activity, ArrowDown, ArrowRight, ArrowUp, CircleHelp, FileCheck, LoaderCircle, Square } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useOutletContext, useParams, useSearchParams } from "react-router-dom";
import type { ManagerAnswer, ManagerMessage, ManagerQuestion } from "../../../src/manager-types";
import { DEFAULT_MANAGER_NAME } from "../../../shared/team";
import { AgentSelect } from "@/components/AgentSelect";
import { ManagerHeader } from "@/components/ManagerHeader";
import { DecisionBody } from "@/components/DecisionBody";
import { decisionLabel } from "@/lib/decisionLabel";
import { Markdown } from "@/components/Markdown";
import { LegacyFactory } from "./WorkspacePage";
import type { InboxContext } from "@/components/Layout";
import { ManagerBrief } from "@/components/ManagerBrief";
import { FlowProposalPreview } from "@/components/flow/FlowProposalPreview";
import { outcomeView, splitOutcomeProposal } from "@/lib/outcomeProposal";
import { splitFlowProposal } from "@/lib/flowProposal";
import { ErrorNote, Skeleton } from "@/components/ui";
import { agentLabel, api } from "@/lib/api";
import { getChatDraft, setChatDraft } from "@/lib/chatState";
import { dateTime } from "@/lib/format";
import { useManager } from "@/lib/useManager";

const Message = memo(function Message({ message, name, profile }: { message: ManagerMessage; name: string; profile: boolean }) {
  const { role, text, at } = message;
  const iso = new Date(at).toISOString();
  const owner = role === "user";
  const sender = owner ? "You" : role === "review" ? "Inbox review" : role === "notification" ? "Notification" : name;
  const report = role === "report" ? /^Run #(\d+) · /.exec(text) : null;
  const split = text.indexOf("\n\n");
  const recorded = role === "decision" && split > 0 ? { title: text.slice(0, split), body: text.slice(split + 2) } : null;
  const outcome = !profile && role === "assistant" ? splitOutcomeProposal(text) : null;
  const proposal = !profile && role === "assistant" ? splitFlowProposal(text) : null;
  if (role === "notice") return <p className="text-sm text-coral" role="status">{text}</p>;
  return (
    <article className={owner ? "ml-auto w-fit max-w-[90%] rounded-xl rounded-br-sm bg-channel/85 px-4 py-3"
      : role === "review" ? "max-w-[72ch] border-y border-steel/40 py-3 text-bone/90" : "max-w-[72ch]"}>
      <header className={`mb-1.5 flex items-center gap-2 text-xs text-fog ${owner ? "justify-end" : ""}`}>
        {role === "review" && <Activity aria-hidden className="size-4" />}
        {role === "assistant" && <img alt="" src={`${import.meta.env.BASE_URL}favicon.svg`} className="size-[18px]" />}
        <strong className={owner ? "sr-only" : "truncate text-[13px] font-semibold text-bone"}>{sender}</strong>
        <time className="shrink-0" dateTime={iso} title={dateTime(iso)}>{new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</time>
      </header>
      {report ? <p className="text-[15px] leading-relaxed whitespace-pre-wrap wrap-anywhere">
        <Link className="font-medium text-amber underline" to={`/runs/${report[1]}`}>Run #{report[1]}</Link> · {text.slice(report[0].length)}
      </p> : owner || role === "notification" ? <p className="text-[15px] leading-relaxed whitespace-pre-wrap wrap-anywhere">{text}</p>
        : recorded ? <><p className="mb-2 font-semibold">{recorded.title}</p><DecisionBody title={recorded.title} message={recorded.body} /></>
        : <Markdown text={outcome?.message ?? proposal?.message ?? text} />}
      {outcome && <div className="mt-4 space-y-2 rounded-lg border border-steel/60 bg-inkwell p-4 text-sm wrap-anywhere">
        <p className="font-semibold">{outcome.draft.goal}</p>
        <p className="whitespace-pre-wrap">{outcome.draft.success}</p>
        <Link className="btn btn-ghost" state={{ outcomeDraft: outcome.draft }} to={outcomeView}>Review outcome</Link>
      </div>}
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
    <section aria-labelledby="manager-question" className="space-y-4 rounded-xl border border-amber/45 bg-inkwell p-4 sm:p-5">
      <h2 id="manager-question" className="flex items-start gap-2.5 text-[17px] font-semibold tracking-tight whitespace-pre-wrap wrap-anywhere">
        {question.method === "confirm" ? <FileCheck aria-hidden className="mt-0.5 size-5 shrink-0 text-amber" /> : <CircleHelp aria-hidden className="mt-0.5 size-5 shrink-0 text-amber" />}
        {question.title}
      </h2>
      {question.message && <DecisionBody title={question.method === "confirm" ? question.title : ""} message={question.message} />}
      <div className="flex flex-wrap gap-2 border-t border-steel/40 pt-4">
        {question.method === "confirm" ? <>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => onAnswer({ confirmed: true })}>{decisionLabel(question.title)}</button>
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

const suggestions = ["What needs my attention?", "What’s ready to release?", "Find related failures"];

export function ManagerPage() {
  const { profileKey } = useParams();
  const [params] = useSearchParams();
  if (!profileKey && params.get("view") === "factory") return <LegacyFactory />;
  return <Conversation key={profileKey ?? ""} profileKey={profileKey} />;
}

function Conversation({ profileKey }: { profileKey?: string }) {
  const { client, data, offline, unavailable, checkAccess, loadEarlier } = useManager(profileKey);
  const profile = profileKey ? data?.channel?.name ?? profileKey : undefined;
  const name = profile ?? data?.name ?? DEFAULT_MANAGER_NAME;
  const inbox = useOutletContext<InboxContext>();
  const showWork = !profile && inbox?.work;
  const { state } = useLocation();
  const draftKey = profileKey ? `channel:${profileKey}` : "job-manager";
  const [draft, setDraft] = useState(() => getChatDraft(draftKey));
  const [reply, setReply] = useState<{ id: string; text: string } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const [away, setAway] = useState(false);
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
  const focusAfterDraft = useRef(!!state?.focusDraft);
  useEffect(() => {
    if (!data || question || !focusAfterDraft.current) return;
    focusAfterDraft.current = false;
    editor.current?.focus();
  }, [data, question]);

  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node) return;
    if (beforeLoad.current) {
      node.scrollTop = beforeLoad.current.top + node.scrollHeight - beforeLoad.current.height;
      beforeLoad.current = null;
    } else if (pin.current) {
      // A long confirmation should open on the decision, not the last line and buttons.
      const decision = question?.method === "confirm" ? node.querySelector<HTMLElement>("#manager-question") : null;
      node.scrollTop = decision ? Math.max(0, decision.offsetTop - 24) : node.scrollHeight;
    }
  }, [messages, live?.text, live?.activity, question?.id, question?.method]);

  // The mobile channel tabs can arrive after the transcript. Keep the newest reply in view
  // when the available height changes, unless the reader scrolled up or is reviewing a dialog.
  const hasConversation = !!messages?.length || !!live && !live.review;
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pin.current && !node.querySelector("#manager-question")) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasConversation]);

  useEffect(() => {
    if (input && !question?.allowCustom) editor.current?.focus({ preventScroll: true });
  }, [input, question?.allowCustom, question?.id]);

  async function perform(action: () => Promise<unknown>, success?: () => void) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await action(); success?.(); }
    catch (err) { if (!checkAccess(err)) setError(err as Error); }
    finally { setBusy(false); }
  }

  if (unavailable) return <p role="alert" className="py-4">This conversation is unavailable. Check messaging permissions in <Link className="text-amber underline" to="/team">Agents</Link>.</p>;
  if (!data) return offline ? <p role="alert">Can't reach this agent. Reconnecting…</p> : <Skeleton rows={3} />;

  function updateDraft(value: string) {
    setDraft(value);
    setChatDraft(draftKey, value);
  }
  function bottom() {
    pin.current = true;
    setAway(false);
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }
  function answer(result: ManagerAnswer) {
    if (live && question) void perform(() => client.answerManager(live.id, question.id, result), () => {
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
    void perform(() => client.tellManager(value.trim(), instead), () => {
      if (instead) setReply(null);
      else if (draft === value) updateDraft("");
      bottom();
      editor.current?.focus();
    });
  }
  const submit = (event: FormEvent) => { event.preventDefault(); send(text); };
  const empty = !hasConversation;
  const confirmation = question?.method === "confirm" ? typedConfirmation(text) : null;

  return (
    <div className={showWork ? "grid h-full min-h-0 grid-cols-[minmax(0,1fr)_minmax(18rem,28%)] gap-9" : "h-full min-h-0"}>
      <div className="@container-size/manager mx-auto flex h-full min-h-0 w-full max-w-[52rem] flex-col">
      {profile ? <header className="shrink-0 border-b border-steel/40 pt-1 pb-2 sm:pb-3">
        <Link to="/team" className="inline-block py-1 text-sm text-fog hover:text-amber">← Agents</Link>
        <h1 className="page-heading line-clamp-2 wrap-anywhere" title={profile}>{profile}</h1>
        {offline && <p role="alert" className="text-sm text-coral">Disconnected. Reconnecting…</p>}
      </header> : <ManagerHeader data={data} busy={busy} offline={offline} />}
      {!empty && <div ref={scroller} aria-label="Conversation" role="region" tabIndex={0}
        onScroll={event => {
          const node = event.currentTarget;
          pin.current = node.scrollHeight - node.clientHeight - node.scrollTop < 64;
          setAway(!pin.current);
        }}
        className="relative -mx-1 min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 [overflow-anchor:none]">
        <div className="space-y-6 py-5 md:py-7">
          {data.hasEarlier && <button className="btn btn-ghost" type="button" disabled={disabled} onClick={() => void perform(async () => {
            const node = scroller.current!;
            const previous = { height: node.scrollHeight, top: node.scrollTop };
            await loadEarlier(data.messages[0]!.id);
            beforeLoad.current = previous;
          })}>Earlier messages</button>}
          <div role="log" aria-label="Messages" aria-live="polite" className="space-y-6">
            {data.messages.map(message => <Message key={message.id} message={message} name={name} profile={!!profile} />)}
          </div>
          {live?.text && <Markdown text={profile ? live.text : live.text.split(/```pi-jobs-(?:flow|outcome)/)[0]} className="max-w-[72ch]" />}
          {question ? <Question key={replyId} question={question} onAnswer={answer} busy={disabled} /> : live && !live.review && (
            <p role="status" className="flex items-center gap-2 text-sm text-fog">
              <LoaderCircle aria-hidden className="size-4 animate-spin text-amber motion-reduce:animate-none" />
              <span className="first-letter:uppercase">{live.activity}</span>
            </p>
          )}
        </div>
      </div>}
      <div className={empty
        ? "my-auto min-h-0 w-full max-w-xl self-center overflow-y-auto overscroll-contain px-1 py-2"
        : "relative shrink-0 pt-2"}>
        {empty && <>
          {!profile && <h2 className="mb-2 text-2xl leading-tight font-semibold tracking-[-0.035em] sm:text-[32px]">What outcome are we aiming for?</h2>}
          <p className="mb-3 text-sm text-fog sm:mb-5">{profile ? "This agent can run commands and edit files on this server." : "This agent can manage jobs, run commands and edit files on this server."}</p>
        </>}
        {!empty && away && !question && <button type="button" className="btn btn-ghost absolute bottom-full left-1/2 mb-2 -translate-x-1/2 bg-inkwell" onClick={bottom}>
          <ArrowDown aria-hidden className="size-4" />Latest
        </button>}
        <ErrorNote error={error} />
        <form onSubmit={submit} className="manager-composer rounded-xl border border-steel/65 bg-inkwell px-3 pt-3 pb-2 transition-colors focus-within:border-amber/70 sm:px-4 sm:pb-3">
          <textarea ref={editor} rows={1} maxLength={20000} value={text} readOnly={busy}
            onChange={e => replyId ? setReply({ id: replyId, text: e.target.value }) : updateDraft(e.target.value)}
            aria-label={question ? `Reply to ${name}` : `Message ${name}`}
            aria-describedby={question ? "manager-question" : undefined}
            placeholder={input ? question.placeholder || "Type your answer" : question?.method === "confirm" ? "Yes, no, or different instructions" : question ? "Type a different instruction" : profile ? "Write a message" : "Ask a question or describe a goal"}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !working) {
                event.preventDefault();
                send(text);
              }
            }}
            className={`block max-h-[25dvh] w-full resize-none bg-transparent text-base leading-relaxed placeholder:text-fog focus-visible:outline-none [field-sizing:content] ${empty ? "min-h-6 sm:min-h-12" : "min-h-12"}`} />
          <div className="mt-1 flex items-center justify-between gap-2">
            {profile ? <span className="truncate text-[13px] text-fog">{agentLabel(data.agent ?? data.defaultAgent)}</span> :
              <AgentSelect value={data.agent} onChange={agent => void perform(() => api.changeManager({ agent }))}
                defaultLabel={`Default: ${agentLabel(data.defaultAgent)}`} ariaLabel={`Pi launcher for ${name}`} disabled={disabled || !!live} piOnly
                className="field w-auto max-w-[min(44vw,260px)] truncate border-transparent bg-transparent px-1 py-1 text-[13px] text-fog" />}
            {working ? (
              <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => void perform(() => client.stopManager(live.id))}>
                <Square aria-hidden className="size-3 fill-current" /> Stop
              </button>
            ) : (
              <button type="submit" className="btn btn-primary" disabled={disabled || !text.trim()}>
                {confirmation !== null ? (confirmation ? decisionLabel(question!.title) : "Decline") : question && !input ? "Send instead" : "Send"} <ArrowUp aria-hidden className="size-4" />
              </button>
            )}
          </div>
        </form>
        {empty && !profile && <div className="mt-1 divide-y divide-steel/40 sm:mt-3">
          {suggestions.map(s => <button type="button" disabled={disabled} key={s} onClick={() => send(s)}
            className="group flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 px-1 text-left text-sm font-medium hover:text-amber disabled:cursor-default disabled:opacity-50">
            {s}<ArrowRight aria-hidden className="size-4 shrink-0 text-fog group-hover:text-amber" />
          </button>)}
        </div>}
      </div>
      </div>
      {showWork && <ManagerBrief inbox={inbox} />}
    </div>
  );
}
