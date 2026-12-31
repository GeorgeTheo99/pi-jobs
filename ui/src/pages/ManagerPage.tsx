import { ArrowDown, ArrowRight, ArrowUp, ChevronDown, CircleHelp, FileCheck, LoaderCircle, Square, X } from "lucide-react";
import { memo, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { Link, useLocation, useOutletContext, useParams, useSearchParams } from "react-router-dom";
import type { ManagerAnswer, ManagerAssignment, ManagerLive, ManagerMessage, ManagerQuestion } from "../../../src/manager-types";
import { DEFAULT_MANAGER_NAME, type AgentMail } from "../../../shared/team";
import { AgentSelect } from "@/components/AgentSelect";
import { ManagerHeader } from "@/components/ManagerHeader";
import { ManagerNeeds } from "@/components/ManagerNeeds";
import { managerNeeds, messageNeed, type Need } from "@/lib/managerNeeds";
import { QuestionThread } from "@/components/QuestionThread";
import { MessageUpdate } from "@/components/RelatedWork";
import { DecisionBody } from "@/components/DecisionBody";
import { decisionLabel } from "@/lib/decisionLabel";
import { Markdown } from "@/components/Markdown";
import { LegacyFactory } from "./WorkspacePage";
import type { InboxContext } from "@/components/Layout";
import { AgentMessages, Report } from "@/components/AgentMessages";
import { FactoryPulse, ManagerBrief } from "@/components/ManagerBrief";
import { FlowProposalPreview } from "@/components/flow/FlowProposalPreview";
import { outcomeView, splitOutcomeProposal } from "@/lib/outcomeProposal";
import { splitFlowProposal } from "@/lib/flowProposal";
import { ErrorNote, Skeleton } from "@/components/ui";
import { agentLabel, api } from "@/lib/api";
import { getChatDraft, setChatDraft } from "@/lib/chatState";
import { dateTime } from "@/lib/format";
import { usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { ManagerName, useManager } from "@/lib/useManager";
import { useAgentTerminal } from "@/lib/useAgentTerminal";
import { activeAssignment, conversationThreads, useAssignmentSender } from "@/lib/managerAssignments";

function useWideBrief() {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window.matchMedia !== "function") return () => {};
      const query = window.matchMedia("(min-width: 80rem)");
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => (typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 80rem)").matches : true),
  );
}

const Message = memo(function Message({ message, name, profile, queued, onDraft, need }: {
  message: ManagerMessage; name: string; profile: boolean; queued?: boolean; onDraft?: (value: string) => void; need?: Need;
}) {
  const { role, text, at, suggestions } = message;
  const iso = new Date(at).toISOString();
  const owner = role === "user";
  const sender = owner ? "You" : name;
  const automated = !profile && (role === "review" || role === "report");
  const split = text.indexOf("\n\n");
  const recorded = role === "decision" && split > 0 ? { title: text.slice(0, split), body: text.slice(split + 2) } : null;
  const outcome = !profile && role === "assistant" ? splitOutcomeProposal(text) : null;
  const proposal = !profile && role === "assistant" ? splitFlowProposal(text) : null;
  if (role === "notice") return <p data-mail-id={profile ? message.id : undefined} className="text-sm text-coral" role="status">{text}</p>;
  return (
    <article
      data-mail-id={profile && !owner && role !== "decision" ? message.id : undefined}
      className={
        owner
          ? "ml-auto w-fit max-w-[90%] rounded-xl rounded-br-sm bg-channel/85 px-4 py-2.5"
          : need ? "max-w-[72ch] border-l-2 border-amber pl-3.5" : "max-w-[72ch]"
      }
    >
      <header className={`mb-1.5 flex items-center gap-2 text-xs text-fog ${owner ? "justify-end" : ""}`}>
        {!owner && !profile && !automated && <img alt="" src={`${import.meta.env.BASE_URL}favicon.svg`} className="size-[18px]" />}
        <strong className={owner ? "sr-only" : "truncate text-[13px] font-semibold text-bone"}>{sender}</strong>
        {need ? <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber"><CircleHelp aria-hidden className="size-3.5" />Needs you</span>
          : automated && <span className="text-xs text-fog">{role === "review" ? "Update" : "Run report"}</span>}
        {queued && <span role="status">Queued</span>}
        <time className="shrink-0" dateTime={iso} title={dateTime(iso)}>
          {new Date(at).toLocaleString(undefined, { ...(new Date(at).toDateString() !== new Date().toDateString() && { month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit" })}
        </time>
      </header>
      {profile && <MessageUpdate message={message} />}
      {role === "report" ? <Report text={text} /> : owner || role === "notification" ? <p className="text-[15px] leading-relaxed whitespace-pre-wrap wrap-anywhere">{text}</p>
        : recorded ? <><p className="mb-2 font-semibold">{recorded.title}</p><DecisionBody title={recorded.title} message={recorded.body} /></>
        : <Markdown text={outcome?.message ?? proposal?.message ?? text} />}
      {need && <Link className="btn btn-ghost btn-sm mt-2 text-amber" to={need.to}>{need.action}</Link>}
      {!!suggestions?.choices.length && onDraft && <div role="group" aria-label="Draft a reply" className="mt-3 flex flex-wrap gap-2">
        {suggestions.choices.map(choice => (
          <button type="button" key={choice} className="btn btn-ghost min-h-11 max-w-full whitespace-normal wrap-anywhere"
            onClick={() => onDraft(`For plan #${suggestions.planId}, my preference is: ${choice}`)}>{choice}</button>
        ))}
      </div>}
      {outcome && <div className="mt-4 space-y-2 rounded-lg border border-steel/60 bg-inkwell p-4 text-sm wrap-anywhere">
        <p className="font-semibold">{outcome.draft.goal}</p>
        <p className="whitespace-pre-wrap">{outcome.draft.success}</p>
        <Link className="btn btn-ghost" state={{ outcomeDraft: outcome.draft }} to={outcomeView}>Review outcome</Link>
      </div>}
      {proposal && <FlowProposalPreview draft={proposal.draft} />}
    </article>
  );
});

function acceptsText(question?: ManagerQuestion | null) {
  return question?.allowCustom || question?.method === "input" || question?.method === "editor";
}

function Question({ question, onAnswer, busy, assignmentId }: {
  question: ManagerQuestion;
  onAnswer: (answer: ManagerAnswer) => void;
  busy: boolean;
  assignmentId?: number;
}) {
  const id = assignmentId ? `assignment-question-${assignmentId}` : "manager-question";
  const [value, setValue] = useState(question.prefill ?? "");
  const inline = assignmentId && acceptsText(question);
  function submit() {
    if (!busy && value.trim()) onAnswer({ value });
  }
  return (
    <section aria-labelledby={id} className="space-y-4 rounded-xl border border-amber/45 bg-inkwell p-4 sm:p-5">
      <h2 id={id} className="flex items-start gap-2.5 text-[17px] font-semibold tracking-tight whitespace-pre-wrap wrap-anywhere">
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
          {inline && <>
            <textarea className="field min-h-11 text-base" rows={question.method === "editor" ? 4 : 1}
              aria-label={`Answer: ${question.title}`} placeholder={question.placeholder || "Type your answer"}
              maxLength={20000} value={value} readOnly={busy} onChange={e => setValue(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter" && question.method !== "editor" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }} />
            <button type="button" className="btn btn-pi" disabled={busy || !value.trim()} onClick={submit}>Answer</button>
          </>}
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

function ActiveRuns() {
  const { data, error, refresh } = usePoll(api.activeRuns, 5000);
  if (error) return <div><ErrorNote error={error} /><button className="btn btn-ghost" onClick={() => void refresh()}>Retry</button></div>;
  if (!data) return <Skeleton rows={1} />;
  if (!data.length) return <p>No active pi-jobs runs</p>;
  return <section aria-label="Active runs" className="max-h-56 overflow-y-auto">
    <h3 className="font-medium">Active pi-jobs runs</h3>
    {data.map(run => <Link key={run.id} to={`/runs/${run.id}`} className="flex min-h-11 items-center justify-between gap-3 hover:text-bone">
      <span className="text-amber underline underline-offset-2 wrap-anywhere">{`${run.jobName} #${run.id}`}</span>{" "}
      <span>{run.status === "running" ? "Running" : "Queued"}</span>
    </Link>)}
  </section>;
}

function LiveActivity({ live }: { live: ManagerLive }) {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = panel.current;
    if (!open || !node) return;
    const reveal = () => node.scrollIntoView?.({ block: "nearest" });
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(node);
    return () => observer.disconnect();
  }, [open]);
  const label = live.waitingSince ? "Waiting for background work" : live.activity;
  return <div ref={panel} className="min-w-0 max-w-full text-sm text-fog wrap-anywhere">
    <button type="button" aria-label={label} aria-expanded={open} onClick={() => setOpen(!open)}
      className="group flex min-h-11 items-center gap-2 text-left hover:text-bone">
      <LoaderCircle aria-hidden className="size-4 animate-spin text-amber motion-reduce:animate-none" />
      <span role="status" className="first-letter:uppercase">{label}</span>
      <ChevronDown aria-hidden className="size-4 group-aria-expanded:rotate-180" />
    </button>
    {open && <div className="space-y-2 pl-6">
      {live.step && <p className="text-bone wrap-anywhere">{live.step}</p>}
      {live.waitingSince && <p>Pi has been waiting since {dateTime(new Date(live.waitingSince).toISOString())}.</p>}
      <ActiveRuns />
    </div>}
  </div>;
}

function AssignmentIndex({ assignments }: { assignments: ManagerAssignment[] }) {
  const [open, setOpen] = useState(false);
  const active = assignments.filter(activeAssignment);
  const questions = assignments.filter(a => a.live?.question || a.decision).length;
  const recent = assignments.filter(a => !activeAssignment(a)).sort((a, b) => b.updatedAt - a.updatedAt);
  return <div className="shrink-0 py-1 text-[13px] text-fog">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="group inline-flex min-h-8 cursor-pointer flex-wrap items-center gap-x-2 rounded-md px-1 hover:text-bone">
      {active.length ? `Assignments (${active.length} active)` : "Recent assignments"}
      {!!questions && <span className="font-semibold text-amber">{questions === 1 ? "1 needs a reply" : `${questions} need a reply`}</span>}
      <ChevronDown aria-hidden className="size-3.5 group-aria-expanded:rotate-180" />
    </button>
    {open && <nav aria-label="Assignments" className="mt-1 max-h-[35cqh] divide-y divide-steel/35 overflow-y-auto overscroll-contain rounded-lg border border-steel/45 bg-inkwell/70 px-2.5 py-1">
      {[...active, ...recent].map(a => <a key={a.id} href={`#assignment-${a.id}`}
        className="flex min-h-9 items-center justify-between gap-3 py-1.5 hover:text-amber" onClick={event => {
          event.preventDefault();
          setOpen(false);
          const thread = document.getElementById(`assignment-${a.id}`);
          thread?.focus({ preventScroll: true });
          thread?.scrollIntoView?.({ block: "start" });
        }}>
        <span className="line-clamp-2 text-bone underline decoration-steel underline-offset-4 wrap-anywhere">{a.title}</span>
        <span className={`shrink-0 text-xs font-medium first-letter:uppercase ${a.live?.question || a.decision ? "text-amber" : ""}`}>{a.live?.question || a.decision ? "Needs reply" : a.status}</span>
      </a>)}
    </nav>}
  </div>;
}

function AssignmentActions({ assignment, messages, offline }: {
  assignment: ManagerAssignment; messages: ManagerMessage[]; offline: boolean;
}) {
  const { live, status, decision } = assignment;
  const question = live?.question;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [draft, setDraft] = useState("");
  const assign = useAssignmentSender();
  const disabled = busy || offline;
  const text = live?.text.split(/```pi-jobs-(?:flow|outcome|request)/)[0].trim();
  const showText = text && text !== question?.title && text !== question?.message &&
    text !== `${question?.title}\n\n${question?.message}` && !messages.some(m => m.text.trim() === text);
  async function perform(action: () => Promise<unknown>) {
    if (disabled) return;
    setBusy(true);
    setError(null);
    try { await action(); }
    catch (err) { setError(err as Error); }
    finally { setBusy(false); }
  }
  return <div className="space-y-2.5 text-sm">
    {showText && <div aria-live="off"><Markdown text={text} className="max-w-[72ch]" /></div>}
    {live && question && <Question assignmentId={assignment.id} question={question} busy={disabled}
      onAnswer={answer => void perform(() => api.answerManager(live.id, question.id, answer))} />}
    {decision ? <section aria-label="Review assignment" className="max-w-prose space-y-3 rounded-lg border border-amber/35 bg-inkwell/70 p-3.5">
      <h3 className="font-semibold">{decision.runId ? "Start a follow-up" : "Start work"} on <Link className="text-amber underline" to={`/jobs/${decision.jobId}`}>{decision.jobName}</Link>?</h3>
      {decision.runId && <Link className="text-amber underline" to={`/runs/${decision.runId}`}>Run #{decision.runId}</Link>}
      <p>{decision.push ? "May push the working branch." : "The branch stays local."} No automatic release.</p>
      {decision.instructions.length > 160 || decision.instructions.includes("\n")
        ? <details className="text-fog"><summary className="cursor-pointer font-medium text-amber">View instructions</summary>
            <p className="mt-1 whitespace-pre-wrap text-bone wrap-anywhere">{decision.instructions}</p>
          </details>
        : <p className="whitespace-pre-wrap wrap-anywhere">{decision.instructions}</p>}
      {decision.success && <p className="wrap-anywhere"><strong>How to verify:</strong> {decision.success}</p>}
      <details className="text-fog"><summary className="cursor-pointer">Execution details</summary>
        <p className="wrap-anywhere">{decision.repo} · {decision.agent}{decision.head && ` · ${decision.head}`}</p>
      </details>
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary" disabled={disabled} onClick={() => void perform(() => api.decideAssignment(assignment.id, decision.revision, true))}>
          {decision.runId ? "Start follow-up" : "Start work"}</button>
        <button className="btn btn-ghost" disabled={disabled} onClick={() => void perform(() => api.decideAssignment(assignment.id, decision.revision, false))}>Decline</button>
      </div>
    </section> : <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] text-fog">
      {!!assignment.runs?.length && <div aria-label="Dispatched runs" role="group" className="flex flex-wrap items-center gap-1.5">
        {assignment.runs.map(run => <Link key={run.id} to={`/runs/${run.id}`} className="inline-flex min-h-7 items-center rounded-md border border-amber/35 bg-amber/10 px-2.5 py-0.5 text-xs font-semibold text-amber hover:border-amber">
          Run #{run.id} · {run.status.replaceAll("_", " ")}
        </Link>)}
      </div>}
      {live && !question ? <LiveActivity live={live} /> : assignment.runs?.length ? null : assignment.runId ? <Link className="inline-flex min-h-7 items-center rounded-md border border-amber/35 bg-amber/10 px-2.5 py-0.5 text-xs font-semibold text-amber hover:border-amber" to={`/runs/${assignment.runId}`}>Run #{assignment.runId}</Link> : status !== "completed" ? <span className="rounded bg-channel px-2 py-0.5 text-xs font-medium first-letter:uppercase">{status}</span> : null}
      {live && <button type="button" className="btn btn-ghost btn-sm" disabled={disabled}
        onClick={() => void perform(() => api.stopManager(live.id))}>
        <Square aria-hidden className="size-3 fill-current" /> Stop
      </button>}
      {!activeAssignment(assignment) && <details className="min-w-0 flex-1">
        <summary className={`inline-flex min-h-7 w-fit cursor-pointer items-center hover:underline ${status === "interrupted" || status === "failed" ? "font-semibold text-amber" : "font-medium text-fog hover:text-bone"}`}>
          {status === "interrupted" || status === "failed" ? "Review and continue" : "Follow up"}
        </summary>
        <form className="mt-2 space-y-2" onSubmit={e => {
          e.preventDefault();
          const disclosure = e.currentTarget.closest("details")!;
          if (draft.trim()) void perform(async () => {
            await assign({ message: draft.trim(), followUpOf: assignment.id });
            setDraft("");
            disclosure.open = false;
          });
        }}>
          {(status === "interrupted" || status === "failed") && <p>Check what already ran. This sends new instructions without replaying the previous request.</p>}
          <textarea className="field text-base" aria-label={`Follow up on ${assignment.title}`} rows={2} readOnly={busy}
            placeholder="New instructions" maxLength={20000} value={draft} onChange={e => setDraft(e.target.value)} />
          <button className="btn btn-pi btn-sm" disabled={disabled || !draft.trim()}>Send follow-up</button>
        </form>
      </details>}
    </div>}
    <ErrorNote error={error} />
  </div>;
}

const suggestions = ["What needs my attention?", "What’s ready to release?", "Find related failures"];

function AssignmentThread({ id }: { id: number }) {
  const fromNeeds = useLocation().state?.fromNeeds;
  const { data, error, refresh } = usePoll(() => api.assignment(id), 3000, [id]);
  useRefreshOnChange(refresh);
  const name = useContext(ManagerName);
  const assignment = data?.assignment;
  return <div className="mx-auto flex h-full max-w-3xl flex-col">
    <nav className="flex min-h-11 shrink-0 items-center justify-between text-sm text-amber">
      <Link to={fromNeeds ? "/?view=needs-you" : "/work"}>{fromNeeds ? "← Needs you" : "← Work"}</Link>
      <Link to="/">{name}</Link>
    </nav>
    <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-1 pb-8" tabIndex={0} role="region" aria-label="Assignment">
      {error && <><ErrorNote error={error} /><button className="btn btn-ghost" onClick={() => void refresh()}>Retry</button></>}
      {!data && !error && <Skeleton />}
      {data && assignment && <>
        <h1 className="text-lg font-semibold">Assignment #{assignment.id}</h1>
        {data.messages.map(message => <Message key={message.id} message={message} name={name} profile={false} />)}
        {assignment.success && <p className="wrap-anywhere"><strong>How to verify:</strong> {assignment.success}</p>}
        {assignment.latestRun && <p className="text-sm text-fog">
          Latest {assignment.latestRun.mode} run #{assignment.latestRun.id}: {assignment.latestRun.status.replaceAll("_", " ")}
          {assignment.latestRun.check && ` · Checks: ${assignment.latestRun.check}`}
          {assignment.latestRun.pending && " · Partly released"}
        </p>}
        {assignment.runId && <div className="flex flex-wrap items-center gap-4 text-sm">
          <Link className="text-amber underline" to={`/runs/${assignment.latestRun?.id ?? assignment.runId}`}>Review evidence</Link>
          <Link className="btn btn-ghost" to={outcomeView} state={{ outcomeDraft: { goal: assignment.title, success: assignment.success ?? "",
            itemIds: [assignment.itemId ?? assignment.runId] } }}>Track verification</Link>
        </div>}
        <AssignmentActions assignment={assignment} messages={data.messages} offline={!!error}
          key={assignment.live?.question?.id ?? assignment.id} />
      </>}
    </div>
  </div>;
}

export function ManagerPage() {
  const { profileKey } = useParams();
  const [params] = useSearchParams();
  if (!profileKey && params.has("reply")) return <QuestionThread key={params.get("reply")} id={Number(params.get("reply"))} />;
  if (!profileKey && params.has("assignment")) return <AssignmentThread key={params.get("assignment")} id={Number(params.get("assignment"))} />;
  if (!profileKey && params.get("view") === "factory") return <LegacyFactory />;
  return <Conversation key={profileKey ?? ""} profileKey={profileKey} />;
}

function Conversation({ profileKey }: { profileKey?: string }) {
  const inbox = useOutletContext<InboxContext>();
  const [params, setParams] = useSearchParams();
  const hasWorkContext = !profileKey && !!inbox?.work;
  const wideBrief = useWideBrief();
  const showNeeds = !profileKey && params.get("view") === "needs-you";
  const showWork = hasWorkContext && wideBrief && !showNeeds;
  const channels = inbox?.channels ?? [];
  const view = params.get("view");
  const team = !profileKey && (!!channels.length || view === "messages");
  const showMail = team && view === "messages";
  const hideChat = showMail || showNeeds;
  const [quote, setQuote] = useState<AgentMail | null>(null);
  const { client, data, offline, unavailable, checkAccess, loadEarlier } = useManager(profileKey, !hideChat);
  const profile = profileKey ? data?.channel?.name ?? profileKey : undefined;
  const name = profile ?? data?.name ?? DEFAULT_MANAGER_NAME;
  const terminal = useAgentTerminal(profileKey ?? "", name, data?.channel?.hasTerminal);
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
  const assignments = profileKey ? undefined : data?.assignments;
  // A legacy API client can still have a live turn. Its dialog belongs to
  // that turn, never to the independent Main Chat composer on this device.
  const separate = assignments && !data?.live?.review ? data?.live : null;
  const live = separate ? null : data?.live;
  const question = live?.question;
  const assign = useAssignmentSender();
  const input = acceptsText(question);
  const replyId = question ? `${live?.id}:${question.id}` : null;
  const text = question ? (reply?.id === replyId ? reply.text : question.prefill ?? "") : draft;
  const messages = data?.messages;
  // A settled reply can arrive between badge polls, including just after the
  // final text. Refresh on conversation transitions, not on streamed tokens.
  const refreshAttention = inbox?.refreshAttention;
  const latestMessage = messages?.at(-1)?.id;
  const assignmentState = assignments?.map(a => [a.id, a.status, a.live?.question?.id, a.decision?.revision].join(":")).join(",");
  useEffect(() => {
    if (!profileKey && (latestMessage || assignmentState)) void refreshAttention?.();
  }, [profileKey, latestMessage, assignmentState, refreshAttention, question?.id, data?.live?.id]);
  const disabled = busy || offline;
  const working = live && !question && !live.review;
  const focusAfterDraft = useRef(!!state?.focusDraft);
  useEffect(() => {
    if (quote && !hideChat && !question) editor.current?.focus();
  }, [quote, hideChat, question]);
  // A direct conversation counts only incoming messages actually brought into view.
  // Background tabs, list previews and the shared feed never consume mail on load.
  const seen = useRef(new Set<number>());
  useEffect(() => {
    const root = scroller.current;
    if (!profileKey || !root || !messages?.length || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (document.hidden) return;
      const ids = entries.filter(e => e.isIntersecting).map(e => Number(e.target.getAttribute("data-mail-id")))
        .filter(id => id > 0 && !seen.current.has(id));
      if (!ids.length) return;
      ids.forEach(id => seen.current.add(id));
      void api.readMail(ids.map(id => ({ key: profileKey, id }))).catch(err => {
        ids.forEach(id => seen.current.delete(id));
        if (!checkAccess(err)) setError(err);
      });
    }, { root });
    const watch = () => {
      observer.disconnect();
      if (!document.hidden) root.querySelectorAll("[data-mail-id]").forEach(node => observer.observe(node));
    };
    watch();
    document.addEventListener("visibilitychange", watch);
    return () => { observer.disconnect(); document.removeEventListener("visibilitychange", watch); };
  }, [messages, profileKey, checkAccess]);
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
    } else if (pin.current && !node.querySelector("[data-assignment]:focus-within")) {
      // A long confirmation should open on the decision, not the last line and buttons.
      const decision = question?.method === "confirm" ? node.querySelector<HTMLElement>("#manager-question") :
        node.querySelector<HTMLElement>("[data-assignment]:last-child [id^='assignment-question-']");
      node.scrollTop = decision ? Math.max(0, decision.offsetTop - 24) : node.scrollHeight;
    }
  }, [messages, assignments, live?.text, live?.activity, question?.id, question?.method, hideChat]);

  // Channel activity can arrive after the transcript. Keep the newest reply in view
  // when the available height changes, unless the reader scrolled up or is reviewing a dialog.
  const hasConversation = !!messages?.length || !!assignments?.length || !!separate || !!live && !live.review;
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pin.current && !node.querySelector("#manager-question, [data-assignment]:focus-within, [data-assignment]:last-child [id^='assignment-question-']")) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasConversation, hideChat]);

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
    if (!value.trim() || disabled) return;
    if (input) return answer({ value });
    const decision = question?.method === "confirm" ? typedConfirmation(value) : null;
    if (decision !== null) return answer({ confirmed: decision });
    if (question?.options?.includes(value.trim())) return answer({ value: value.trim() });
    const instead = live && question ? { turn: live.id, id: question.id } : undefined;
    const from = quote ? { key: quote.key, id: quote.id } : undefined;
    void perform(() => working ? client.steerManager(live.id, value.trim(), from)
      : assignments && !instead ? assign({ message: value.trim(), from })
      : from && !instead ? api.discussMail(value.trim(), from)
      : client.tellManager(value.trim(), instead), () => {
      if (!instead) setQuote(null);
      if (instead) setReply(null);
      else if (draft === value) updateDraft("");
      bottom();
      editor.current?.focus();
    });
  }
  const submit = (event: FormEvent) => { event.preventDefault(); send(text); };
  const empty = !hasConversation;
  const unread = channels.reduce((n, c) => n + (c.unread ?? 0), 0);
  const waiting = channels.filter(c => c.waiting);
  const needs = profileKey ? [] : managerNeeds(data, inbox);
  const canDraft = !profileKey && !quote && !draft && !question && !working && !disabled;
  const tab = "-mb-px min-h-11 cursor-pointer border-b-2 border-transparent text-xs font-medium text-fog hover:text-bone aria-pressed:border-amber aria-pressed:text-bone sm:text-sm";
  const switcher = !profileKey && (team || showNeeds || !!needs.length) && <nav aria-label="Communication" className="flex shrink-0 flex-wrap items-center gap-x-3 border-b border-steel/40 sm:gap-x-5">
    <button className={tab} aria-pressed={!hideChat} onClick={() => setParams({})}>Conversation</button>
    <button className={tab} aria-pressed={showNeeds} aria-label={`Needs you (${needs.length})`} onClick={() => setParams({ view: "needs-you" })}>
      <span className={needs.length ? "font-semibold text-amber" : ""}>Needs you</span>
      {!!needs.length && <span className="ml-1.5 rounded-md bg-amber px-1.5 py-0.5 text-xs font-semibold text-inkwell tabular-nums">{needs.length}</span>}
    </button>
    {team && <button className={tab} aria-pressed={showMail} onClick={() => setParams({ view: "messages" })}
      aria-label={`Agent messages${waiting.length ? " · Needs an answer" : unread ? ` · ${unread} unread` : ""}`}>
      <span className="max-sm:hidden">Agent messages</span><span className="sm:hidden">Messages</span>{(unread > 0 || waiting.length > 0) && <span className="ml-1 font-semibold text-amber">
        {waiting.length ? "!" : unread}<span className="sr-only">{waiting.length ? " Needs an answer" : " unread"}</span>
      </span>}
    </button>}
  </nav>;
  const feed = showMail && <AgentMessages channels={channels} manager={name} blocked={!!question || busy} discuss={m => {
    setQuote(m);
    setParams({});
  }} />;
  const confirmation = question?.method === "confirm" ? typedConfirmation(text) : null;

  return (
    <div className={showWork ? "grid h-full min-h-0 grid-cols-[minmax(0,1fr)_minmax(21rem,34%)] gap-8" : "h-full min-h-0"}>
      <div className="@container-size/manager mx-auto flex h-full min-h-0 w-full max-w-[52rem] flex-col">
      {profile ? <header className="shrink-0 border-b border-steel/40 pt-1 pb-2 sm:pb-3">
        <nav className="flex items-center justify-between text-sm text-fog">
          <Link to="/?view=messages" className="py-2 hover:text-amber">← Agent messages</Link>
          <Link to={`/team#agent-${profileKey}`} className="py-2 hover:text-amber">Agents</Link>
        </nav>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="page-heading line-clamp-2 min-w-0 wrap-anywhere" title={profile}>{profile}</h1>
          {data.channel?.key === profileKey && terminal.button}
        </div>
        {terminal.feedback}
        {offline && <p role="alert" className="text-sm text-coral">Disconnected. Reconnecting…</p>}
      </header> : <ManagerHeader data={data} busy={busy} offline={offline} />}
      {!profile && <ErrorNote error={inbox?.channelError ?? null} />}
      {switcher}
      {showNeeds && <ManagerNeeds needs={needs} pending={!!inbox?.attentionPending || !!inbox?.work && !inbox.work.data}
        error={offline || !!inbox?.attentionError || !!inbox?.work?.error}
        onDraft={canDraft ? value => {
          updateDraft(value);
          setParams({});
          requestAnimationFrame(() => editor.current?.focus());
        } : undefined} />}
      {hasWorkContext && !wideBrief && !showNeeds && <FactoryPulse inbox={inbox} background={data.background} />}
      {!hideChat && !!waiting.length && <Link to="/?view=messages" className="flex min-h-10 items-center text-sm text-amber wrap-anywhere">
        {waiting.length === 1 ? `${waiting[0].name} needs an answer` : `${waiting.length} agents need an answer`} →
      </Link>}
      {hideChat && feed}
      {!hideChat && !!assignments?.length && <AssignmentIndex assignments={assignments} />}
      {!empty && <div hidden={hideChat} ref={scroller} aria-label="Conversation" role="region" tabIndex={0}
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
            {conversationThreads(data.messages, assignments).map(({ assignment, messages }) => {
              const entries = messages.map(message => {
                const need = messageNeed(message, needs);
                return <Message key={message.id} message={message} name={name} profile={!!profile} need={need}
                  queued={live?.queued?.includes(message.id)} onDraft={message.suggestions && canDraft && (!hasWorkContext || need?.planId)
                    ? value => { updateDraft(value); editor.current?.focus(); } : undefined} />;
              });
              if (!assignment) return entries[0];
              return <section key={`assignment-${assignment.id}`} id={`assignment-${assignment.id}`} data-assignment tabIndex={-1}
                aria-label={assignment.title} className="scroll-mt-4 space-y-4 focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber/60">
                {messages[0]?.role !== "user" && assignment.title !== assignment.live?.question?.title && <h2 className="font-medium wrap-anywhere">{assignment.title}</h2>}
                {entries}
                <AssignmentActions key={JSON.stringify([assignment.live?.id, assignment.live?.question?.id])}
                  assignment={assignment} messages={messages} offline={offline} />
              </section>;
            })}
          </div>
          {separate && <AssignmentActions key={separate.id} messages={data.messages} offline={offline}
            assignment={{ id: -1, title: "Earlier conversation", status: separate.question ? "waiting" : "running",
              createdAt: 0, updatedAt: 0, live: separate }} />}
          {live?.text && <Markdown text={profile ? live.text : live.text.split(/```pi-jobs-(?:flow|outcome)/)[0]} className="max-w-[72ch]" />}
          {question ? <Question key={replyId} question={question} onAnswer={answer} busy={disabled} /> : live && !live.review && <LiveActivity key={live.id} live={live} />}
        </div>
      </div>}
      <div hidden={hideChat} className={empty
        ? "my-auto min-h-0 w-full max-w-xl self-center overflow-y-auto overscroll-contain px-1 py-2"
        : "relative shrink-0 pt-2"}>
        {empty && !quote && <>
          {!profile && <h2 className="mb-2 text-2xl leading-tight font-semibold tracking-[-0.035em] sm:text-[32px]">What outcome are we aiming for?</h2>}
          <p className="mb-3 text-sm text-fog sm:mb-5">{profile ? "This agent can run commands and edit files on this server." : "This agent can manage jobs, run commands and edit files on this server."}</p>
        </>}
        {!empty && away && !question && <button type="button" className="btn btn-ghost absolute bottom-full left-1/2 mb-2 -translate-x-1/2 bg-inkwell" onClick={bottom}>
          <ArrowDown aria-hidden className="size-4" />Latest
        </button>}
        <ErrorNote error={error} />
        <form onSubmit={submit} className="manager-composer rounded-xl border border-steel/65 bg-inkwell px-3 pt-3 pb-2 transition-colors focus-within:border-amber/70 sm:px-4 sm:pb-3">
          {quote && !question && <div className="mb-2 flex items-start gap-2 rounded-lg border border-amber/35 bg-channel/65 px-3 py-2 text-sm">
            <div className="min-w-0 flex-1 wrap-anywhere">
              <strong>Share {quote.name}’s message with {name}</strong>
              <p className="line-clamp-2 text-fog wrap-anywhere">{quote.text}</p>
            </div>
            <button type="button" className="icon-btn" aria-label="Remove message" onClick={() => setQuote(null)}><X aria-hidden className="size-4" /></button>
          </div>}
          <textarea ref={editor} rows={1} maxLength={20000} value={text} readOnly={busy}
            onChange={e => replyId ? setReply({ id: replyId, text: e.target.value }) : updateDraft(e.target.value)}
            aria-label={question ? `Reply to ${name}` : `Message ${name}`}
            aria-describedby={question ? "manager-question" : undefined}
            placeholder={input ? question?.placeholder || "Type your answer" : question?.method === "confirm" ? "Yes, no, or different instructions" : question ? "Type a different instruction" : working ? `Steer ${name}` : profile ? "Write a message" : quote ? `Ask ${name} about this message` : `Message ${name}`}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                send(text);
              }
            }}
            className={`block max-h-[25dvh] w-full resize-none bg-transparent text-base leading-relaxed placeholder:text-fog focus-visible:outline-none [field-sizing:content] ${empty ? "min-h-6 sm:min-h-12" : "min-h-12"}`} />
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
            {profile ? <span className="truncate text-[13px] text-fog">{agentLabel(data.agent ?? data.defaultAgent)}</span> :
              <AgentSelect value={data.agent} onChange={agent => void perform(() => api.changeManager({ agent }))}
                defaultLabel={`Default: ${agentLabel(data.defaultAgent)}`} ariaLabel={`Pi launcher for ${name}`} disabled={disabled || !!live || assignments?.some(activeAssignment)} piOnly
                className="field w-auto max-w-[min(44vw,260px)] truncate border-transparent bg-transparent px-1 py-1 text-[13px] text-fog" />}
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {working && (
                <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => void perform(() => client.stopManager(live.id))}>
                  <Square aria-hidden className="size-3 fill-current" /> Stop
                </button>
              )}
              {(!working || text.trim()) && (
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={disabled || !text.trim()}
                  title={question && !input && confirmation === null ? "Cancels the pending question and sends new instructions" : undefined}
                >
                  {working ? "Steer" : confirmation !== null ? (confirmation ? decisionLabel(question!.title) : "Decline") : question && !input ? "Send instead" : "Send"} <ArrowUp aria-hidden className="size-4" />
                </button>
              )}
            </div>
          </div>
        </form>
        {empty && !profile && !quote && <div className="mt-1 divide-y divide-steel/40 sm:mt-3">
          {suggestions.map(s => <button type="button" disabled={disabled} key={s} onClick={() => send(s)}
            className="group flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 px-1 text-left text-sm font-medium hover:text-amber disabled:cursor-default disabled:opacity-50">
            {s}<ArrowRight aria-hidden className="size-4 shrink-0 text-fog group-hover:text-amber" />
          </button>)}
        </div>}
      </div>
      </div>
      {showWork && <div className="flex min-h-0 min-w-0 flex-col border-l border-steel/40 pl-6">
        <ManagerBrief inbox={inbox} background={data.background} />
      </div>}
    </div>
  );
}
