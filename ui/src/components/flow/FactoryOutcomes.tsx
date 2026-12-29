import { ArrowLeft, ArrowUpRight, ChevronRight, CircleCheck, MessageCircle, Plus, RotateCcw } from "lucide-react";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { linkedProgress, outcomeSignal, type Outcome, type OutcomeChange, type OutcomeDraft, type OutcomeItem } from "../../../../shared/outcomes";
import { api, type Job } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { itemTitle, type Item } from "@/lib/items";
import { inboxPages } from "@/lib/navigation";
import { ManagerName } from "@/lib/useManager";
import { usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { Markdown } from "../Markdown";
import { OpenInPi } from "../OpenInPi";
import { ErrorNote, PageHeader, Skeleton } from "../ui";

type Work = { items: Item[]; jobs: Map<number, Job> };
type Props = Work & { onAsk?: (prompt: string) => void; initialDraft?: OutcomeDraft; repo: string | null };
type Edit = { action: "create"; draft: OutcomeDraft } | { action: OutcomeChange["action"]; original: Outcome };
const statuses = { open: "Open", verified: "Owner verified", stopped: "Stopped" };
const submitLabels = { create: "Start tracking", edit: "Save changes", verify: "Confirm verification", stop: "Stop tracking", reopen: "Reopen outcome" };

function WorkPicker({ items, jobs, links, ids, onChange }: Work & {
  links: OutcomeItem[]; ids: number[]; onChange: (ids: number[]) => void;
}) {
  const [query, setQuery] = useState("");
  const labels = new Map(links.map(link => [link.itemId, [link.headline, link.jobName, `#${link.itemId}`].filter(Boolean).join(" · ")]));
  for (const item of items) {
    const job = jobs.get(item.root.jobId)?.name;
    const title = itemTitle(item, job);
    labels.set(item.id, [title, title !== job && job, `#${item.id}`].filter(Boolean).join(" · "));
  }
  const matches = items.filter(({ id }) => !ids.includes(id) && labels.get(id)!.toLowerCase().includes(query.trim().toLowerCase()));
  function option(id: number, selected: boolean) {
    return <label key={id} className="check-line wrap-anywhere">
      <input type="checkbox" checked={selected} disabled={!selected && ids.length >= 50}
        onChange={() => onChange(selected ? ids.filter(other => other !== id) : [...ids, id])} />
      {labels.get(id) ?? `Item #${id}`}
    </label>;
  }
  return <fieldset className="min-w-0 text-sm">
    <legend className="control-label">Linked work (optional) · {ids.length}/50</legend>
    {ids.length > 50 && <p role="alert" className="text-coral">Remove items to keep at most 50.</p>}
    <div className="max-h-44 overflow-auto">{ids.map(id => option(id, true))}</div>
    <input className="field my-1" type="search" aria-label="Search work" placeholder="Search by title, job or item number"
      value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} />
    <div className="max-h-36 overflow-auto">{matches.map(item => option(item.id, false))}</div>
    {!matches.length && <p className="text-fog">{query ? "No matching work" : "No other work available"}</p>}
  </fieldset>;
}

function Editor({ edit, latest, items, jobs, cancel, saved, refresh }: Work & {
  edit: Edit; latest?: Outcome; cancel: () => void; saved: (outcome: Outcome) => void; refresh: () => void;
}) {
  const manager = useContext(ManagerName);
  const original = edit.action === "create" ? edit.draft : edit.original;
  const [goal, setGoal] = useState(original.goal);
  const [success, setSuccess] = useState(original.success);
  const [ids, setIds] = useState(() => [...new Set(original.itemIds)]);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  // A poll must never silently retarget a decision or rebase an edit.
  const [revision, setRevision] = useState(edit.action === "create" ? "" : edit.original.revision);
  const stale = edit.action !== "create" && latest?.revision !== revision;
  const sameDraft = stale && latest && latest.status === edit.original.status && latest.goal === original.goal &&
    latest.success === original.success && latest.itemIds.join() === original.itemIds.join();
  const drafting = edit.action === "create" || edit.action === "edit";
  const valid = !stale && (drafting ? goal.trim() && success.trim() && ids.length <= 50 : note.trim());

  async function save() {
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    const draft = { goal: goal.trim(), success: success.trim(), itemIds: ids };
    try {
      if (edit.action === "create") saved(await api.createOutcome(draft));
      else saved(await api.changeOutcome(edit.original.id, edit.action === "edit" ? { revision, action: "edit", draft }
        : { revision, action: edit.action, note: note.trim() }));
    } catch (e) {
      setError(e as Error);
      setSaving(false);
      refresh();
    }
  }

  return <form onSubmit={event => { event.preventDefault(); void save(); }}>
    <fieldset className="grid min-w-0 gap-4" disabled={saving}>
      {drafting ? <>
        <p className="max-w-prose text-fog wrap-anywhere">{manager} and future agents on linked work receive the goal and criteria. Tracking doesn’t start work or grant permission.</p>
        <label className="control-label">Goal<input autoFocus required className="field mt-1.5" maxLength={240} value={goal} onChange={e => setGoal(e.target.value)} /></label>
        <label className="control-label">Success criteria<textarea required className="field mt-1.5" rows={3} maxLength={1500} value={success} onChange={e => setSuccess(e.target.value)} /></label>
        <WorkPicker items={items} jobs={jobs} links={edit.action === "create" ? [] : edit.original.items} ids={ids} onChange={setIds} />
      </> : <>
        <p className="text-fog">{edit.action === "verify" ? "Record what you verified against the criteria. Linked work stays unchanged."
          : edit.action === "stop" ? "Stopping tracking won’t cancel any runs." : "Reopening keeps earlier decisions and doesn’t restart work."}</p>
        <label className="control-label">{edit.action === "verify" ? "Evidence of success" : "Reason"}
          <textarea required autoFocus className="field mt-1.5" rows={3} maxLength={1500} value={note} onChange={e => setNote(e.target.value)} />
        </label>
      </>}
      {stale ? <div className="space-y-2">
        <p role="alert" className="text-amber">{sameDraft ? "The outcome or linked work changed. Review the latest details before continuing."
          : "This outcome changed. Copy any draft text you need, then cancel and review the latest version."}</p>
        {sameDraft && <button type="button" className="btn btn-ghost" onClick={() => { setRevision(latest.revision); setError(null); }}>I reviewed the changes</button>}
      </div> : <ErrorNote error={error} />}
      <div className="flex flex-wrap gap-2">
        <button className={`btn ${edit.action === "stop" ? "btn-danger" : "btn-primary"}`} disabled={!valid}>{saving ? "Saving…" : submitLabels[edit.action]}</button>
        <button type="button" className="btn btn-ghost" onClick={cancel}>Cancel</button>
      </div>
    </fieldset>
  </form>;
}

function OutcomeList({ rows, selected, choose }: { rows: Outcome[]; selected?: Outcome; choose: (id: number) => void }) {
  const open = rows.filter(row => row.status === "open");
  const closed = rows.filter(row => row.status !== "open");
  function entry(row: Outcome) {
    const count = row.items.length;
    const signal = outcomeSignal(row);
    return <li key={row.id}>
      <button type="button" data-outcome={row.id} aria-current={row.id === selected?.id || undefined} onClick={() => choose(row.id)}
        className="group flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-3 text-left hover:bg-inkwell @3xl:aria-current:bg-inkwell">
        <span className="min-w-0">
          <span className="line-clamp-3 font-semibold wrap-anywhere @3xl:group-aria-current:text-amber">{row.goal}</span>
          <span className="mt-1 block text-[13px] text-fog">#{row.id} · {row.status !== "open" ? statuses[row.status] : signal ?
              <span className={signal.failed ? "text-coral" : undefined}>{signal.label}</span> : count ? `${count} linked ${count === 1 ? "item" : "items"}` : "No linked work"}
          </span>
        </span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-fog @3xl:invisible @3xl:group-aria-current:visible @3xl:group-aria-current:text-amber" />
      </button>
    </li>;
  }
  return <>
    <h2 className="px-3 py-2 font-semibold">Open <span className="ml-1 font-normal text-fog tabular-nums">{open.length}</span></h2>
    <ul className="space-y-1">{open.map(entry)}</ul>
    {!!closed.length && <details className="mt-3 border-t border-steel/45" open={selected?.status !== "open"}>
      <summary className="cursor-pointer px-3 py-3 font-medium text-fog hover:text-bone">Verified &amp; stopped <span className="ml-1 tabular-nums">{closed.length}</span></summary>
      <ul className="space-y-1">{closed.map(entry)}</ul>
    </details>}
  </>;
}

function LinkedWork({ links, editing }: { links: OutcomeItem[]; editing: boolean }) {
  if (!links.length) return null;
  return <ul className="@container/links divide-y divide-steel/35">
    {links.map(link => {
      const { itemId, jobName, headline, batchId, runId, status } = link;
      const title = headline ?? jobName ?? `Item #${itemId}`;
      const meta = [headline && headline !== jobName && jobName, (headline || jobName) && itemId !== runId && `Item #${itemId}`, batchId && `Batch #${batchId}`, runId && `Run #${runId}`];
      const row = <>
        <span className="min-w-0">
          <span className="font-medium group-hover:text-amber">{title}</span>
          <span className="mt-0.5 block text-[13px] text-fog">{meta.filter(Boolean).join(" · ")}</span>
        </span>
        <span className={`text-[13px] @sm/links:shrink-0 ${status === "failed" || status === "timed_out" ? "text-coral" : "text-fog"}`}>
          {linkedProgress(link) ?? (status === "running" ? "In progress" : status ? `Run ${status.replaceAll("_", " ")}` : "Unavailable")}
        </span>
      </>;
      const style = "flex flex-col gap-x-3 py-3 @sm/links:flex-row @sm/links:items-center @sm/links:justify-between";
      return <li key={itemId}>{runId === null ? <div className={style}>{row}</div> :
        <Link className="group flex items-center gap-2" to={`/runs/${runId}`} target={editing ? "_blank" : undefined}>
          <span className={`${style} min-w-0 flex-1`}>{row}</span>
          <ArrowUpRight aria-hidden className="size-4 shrink-0 text-fog group-hover:text-amber" />
        </Link>}
      </li>;
    })}
  </ul>;
}

function History({ outcome, editing }: { outcome: Outcome; editing: boolean }) {
  return <details className="border-t border-steel/45">
    <summary className="cursor-pointer py-3 font-medium text-fog hover:text-bone">History</summary>
    <ol className="space-y-4 text-fog">{[...outcome.history].reverse().map((event, i) => <li key={i} className="max-w-prose space-y-1">
      <p className="text-[13px]">{statuses[event.status]} · <time dateTime={event.at}>{dateTime(event.at)}</time></p>
      {event.note && <p className="whitespace-pre-wrap text-bone">{event.note}</p>}
      {event.goal && event.goal !== outcome.goal && <p>Goal: {event.goal}</p>}
      {event.success && event.success !== outcome.success && <p className="whitespace-pre-wrap">Success criteria: {event.success}</p>}
      {!!event.runIds?.length && <p>Runs: {event.runIds.map(id => <Link key={id} className="mr-2 underline underline-offset-2 hover:text-amber" to={`/runs/${id}`} target={editing ? "_blank" : undefined}>#{id}</Link>)}</p>}
    </li>)}</ol>
  </details>;
}

function Overview({ outcome, start, editing }: {
  outcome: Outcome; start: (action: OutcomeChange["action"]) => void; editing: boolean;
}) {
  const open = outcome.status === "open";
  const latest = outcome.history.at(-1);
  return <>
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-fog">#{outcome.id} · {statuses[outcome.status]}</span>
        {!editing && open && <details className="text-fog">
          <summary className="cursor-pointer py-2 hover:text-bone">Manage outcome</summary>
          <div className="flex gap-2">
            <button type="button" className="btn btn-ghost" onClick={() => start("edit")}>Edit</button>
            <button type="button" className="btn btn-danger" onClick={() => start("stop")}>Stop</button>
          </div>
        </details>}
      </div>
      <h2 className="max-w-prose text-xl leading-snug font-semibold tracking-tight @4xl:text-2xl">{outcome.goal}</h2>
      <h3 className="mt-5 mb-1 font-medium text-fog">Success criteria</h3>
      <p className="max-w-prose text-[15px] leading-relaxed whitespace-pre-wrap">{outcome.success}</p>
      {!open && latest?.status === outcome.status && <>
        <h3 className="mt-5 mb-1 font-medium text-fog">{outcome.status === "verified" ? "Evidence of success" : "Reason for stopping"} · {dateTime(latest.at)}</h3>
        <p className="max-w-prose whitespace-pre-wrap">{latest.note}</p>
      </>}
    </div>
    {!editing && !open && <button type="button" className="btn btn-ghost" onClick={() => start("reopen")}><RotateCcw aria-hidden className="size-4" />Reopen</button>}
  </>;
}

function ScheduledChecks({ outcome, jobs, editing }: { outcome: Outcome; jobs: Work["jobs"]; editing: boolean }) {
  return outcome.schedules?.map(({ jobId, jobName, checks }) => {
    const next = jobs.get(jobId)?.nextRunAt;
    return <section key={jobId} className="mb-4 text-sm">
      <Link className="inline-flex min-h-10 items-center gap-1 font-medium hover:text-amber" to={`/jobs/${jobId}`} target={editing ? "_blank" : undefined}>
        {jobName}<ArrowUpRight aria-hidden className="size-4 shrink-0" />
      </Link>
      {checks.map(({ runId, at, status }) => <Link key={runId} to={`/runs/${runId}`} target={editing ? "_blank" : undefined}
        className="group flex min-h-11 flex-wrap items-center justify-between gap-x-4 border-t border-steel/35 py-2">
        <span className="group-hover:text-amber"><time dateTime={at}>{dateTime(at)}</time> <span className="text-amber underline underline-offset-2">#{runId}</span></span>
        <span className={status === "failed" || status === "timed_out" ? "text-coral" : "text-fog"}>{status.replaceAll("_", " ")}</span>
      </Link>)}
      <p className="py-2 text-fog">{next ? <>Next check: <time dateTime={next}>{dateTime(next)}</time></> : "No next check scheduled"}</p>
    </section>;
  });
}

function WorkSection({ outcome, jobs, onAsk, editing }: { outcome: Outcome; jobs: Work["jobs"]; onAsk: Props["onAsk"]; editing: boolean }) {
  const manager = useContext(ManagerName);
  const originals = outcome.items.filter(i => i.scheduled);
  const work = outcome.items.filter(i => !i.scheduled);
  const runIds = [...new Set([...outcome.items.flatMap(i => i.runId === null ? [] : [i.runId]),
    ...(outcome.schedules ?? []).flatMap(s => s.checks.map(c => c.runId))])];
  return <div className="pt-2">
    {outcome.discussion && <div className="mb-4 max-w-prose space-y-1">
      <h3 className="text-sm text-fog">{manager} · {dateTime(outcome.discussion.at)}</h3>
      <Markdown text={outcome.discussion.text} />
    </div>}
    <div className={`flex flex-wrap items-center justify-between gap-3 pb-2 ${outcome.items.length ? "border-b border-steel/45" : ""}`}>
      {originals.length ? <h3 className="font-semibold">Scheduled checks</h3> : outcome.items.length ? <h3 className="font-semibold">Linked work <span className="ml-1 font-normal text-fog tabular-nums">{outcome.items.length}</span></h3>
        : <p className="text-fog">No linked work</p>}
      {!editing && <div className="flex flex-wrap gap-2">
        {onAsk && <button type="button" className="btn btn-ghost whitespace-normal wrap-anywhere" onClick={() => onAsk(`Review outcome #${outcome.id} against its success criteria. What remains? Recommend only.`)}>
          <MessageCircle aria-hidden className="size-4 shrink-0" />Ask {manager}
        </button>}
        {!!runIds.length && <OpenInPi scope="inbox" runIds={runIds} title={outcome.goal} />}
      </div>}
    </div>
    <ScheduledChecks outcome={outcome} jobs={jobs} editing={editing} />
    {!!originals.length && !!work.length && <h3 className="font-semibold">Other linked work</h3>}
    <LinkedWork links={work} editing={editing} />
    {!!originals.length && <details className="border-t border-steel/45">
      <summary className="cursor-pointer py-3 font-medium text-fog hover:text-bone">Originally linked checks</summary>
      <LinkedWork links={originals} editing={editing} />
    </details>}
    <History outcome={outcome} editing={editing} />
  </div>;
}

export function FactoryOutcomes({ items, jobs, onAsk, initialDraft, repo }: Props) {
  const [params, setParams] = useSearchParams();
  const id = params.get("id");
  const [edit, setEdit] = useState<Edit | null>(() => initialDraft ? { action: "create", draft: initialDraft } : null);
  const [hidden, setHidden] = useState<string | null>(null);
  const matches = (outcome: Outcome) => repo === null || outcome.items.some(link => link.jobId !== null && jobs.get(link.jobId)?.repoPath === repo);
  const [preferred, setPreferred] = useState<number | undefined>(Number(id));
  const { data, error, refresh, setData } = usePoll<Outcome[]>(() => api.outcomes(true), 15_000, [], {
    onData: rows => setPreferred(previous => rows.find(row => row.id === previous && matches(row))?.id ?? rows.find(matches)?.id),
  });
  useRefreshOnChange(refresh);
  const visible = data?.filter(matches);
  const current = id === null ? visible?.find(row => row.id === preferred) ?? visible?.[0] : visible?.find(row => String(row.id) === id);
  const selected = !edit ? current : edit.action === "create" ? undefined : data?.find(row => row.id === edit.original.id);
  const editingGoal = edit?.action === "edit" && selected?.revision === edit.original.revision;
  const createButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLElement>(null);
  const detail = useRef<HTMLElement>(null);
  const previous = useRef<{ id: string | null; edit?: Edit["action"] }>({ id: null });
  const focused = id !== null || !!edit;

  useLayoutEffect(() => {
    if (!data && !edit) return;
    const last = previous.current;
    previous.current = { id, edit: edit?.action };
    if (edit) return;
    if (last.edit === "create" && last.id === id) createButton.current?.focus();
    else if (id === null && last.id) {
      const row = Array.from(list.current?.querySelectorAll<HTMLElement>("[data-outcome]") ?? []).find(el => el.dataset.outcome === last.id);
      (row ?? list.current)?.focus();
    } else if (last.edit || id !== last.id) {
      detail.current?.focus({ preventScroll: true });
      if (detail.current && detail.current.getBoundingClientRect().top < 0) detail.current.scrollIntoView?.({ block: "start" });
    }
  }, [id, edit, data]);

  function choose(next: number | null, replace = false) {
    const query = new URLSearchParams(params);
    if (next === null) query.delete("id");
    else {
      setPreferred(next);
      query.set("id", String(next));
    }
    setParams(query, { replace });
  }
  function saved(result: Outcome) {
    setEdit(null);
    setHidden(matches(result) ? null : repo);
    setData(previous => previous?.some(row => row.id === result.id)
      ? previous.map(row => row.id === result.id ? result : row) : [result, ...(previous ?? [])]);
    choose(matches(result) ? result.id : null, true);
    void refresh();
  }
  return <div className="@container min-w-0 text-sm">
    <PageHeader title="Outcomes" tabs={{ label: "Inbox views", pages: inboxPages }} actions={!edit && <button ref={createButton} type="button" className="btn btn-primary" onClick={() => setEdit({ action: "create", draft: { goal: "", success: "", itemIds: [] } })}>
      <Plus aria-hidden className="size-4" />New outcome
    </button>} />
    {hidden && repo === hidden && <p role="status" className="py-2 text-fog">Outcome saved outside this repository filter.</p>}
    {error && <div className="mb-4 flex flex-wrap items-center gap-2"><ErrorNote error={error} /><button className="btn btn-ghost" onClick={() => void refresh()}>Retry</button></div>}
    {!data && !error && !edit && <Skeleton />}
    {visible?.length === 0 && !focused && <div className="py-5">
      <h2 className="text-lg font-semibold">{repo ? "No outcomes linked to this repository" : "No outcomes tracked yet"}</h2>
      {!repo && <p className="mt-1 max-w-prose text-fog">Describe what success looks like. You can link work now or later.</p>}
    </div>}
    {(!!visible?.length || edit || (data && id !== null)) && <div className={`grid min-w-0 items-start ${visible?.length ? "@3xl:grid-cols-[minmax(15rem,31%)_minmax(0,1fr)]" : ""}`}>
      {!!visible?.length && <nav ref={list} tabIndex={-1} aria-label="Outcomes" inert={!!edit}
        className={`min-w-0 pb-3 inert:opacity-60 @3xl:sticky @3xl:top-2 @3xl:block @3xl:max-h-[calc(100dvh-9rem)] @3xl:overflow-y-auto @3xl:pr-4 ${focused ? "hidden" : ""}`}>
        <OutcomeList rows={visible} selected={selected} choose={choose} />
      </nav>}
      <article ref={detail} tabIndex={-1} aria-label="Outcome details"
        className={`min-w-0 scroll-mt-4 space-y-4 focus-visible:outline-none pb-4 wrap-anywhere @3xl:block ${focused ? "" : "hidden"} ${visible?.length ? "@3xl:border-l @3xl:border-steel/45 @3xl:pl-7 @5xl:pl-10" : "max-w-2xl"}`}>
        {id !== null && !edit && <button className={`flex min-h-10 cursor-pointer items-center gap-2 text-fog hover:text-bone ${selected ? "@3xl:hidden" : ""}`} type="button" onClick={() => choose(null, true)}>
          <ArrowLeft aria-hidden className="size-4" />Back to outcomes
        </button>}
        {edit?.action === "create" || editingGoal ? <h2 className="text-xl font-semibold">{editingGoal ? `Edit outcome #${selected?.id}` : "New outcome"}</h2> : selected ?
          <Overview key={selected.id} outcome={selected} editing={!!edit} start={action => setEdit({ action, original: selected })} /> :
          <p role="status" className="text-fog">This outcome isn’t available{repo ? " in this repository" : ""}.</p>}
        {edit && <Editor items={items} jobs={jobs} edit={edit} latest={selected} cancel={() => setEdit(null)} saved={saved} refresh={refresh} />}
        {selected && !editingGoal && <WorkSection key={`work-${selected.id}`} jobs={jobs} outcome={selected} onAsk={onAsk} editing={!!edit} />}
        {!edit && selected?.status === "open" && <button type="button" className="btn btn-ghost"
          onClick={() => setEdit({ action: "verify", original: selected })}><CircleCheck aria-hidden className="size-4" />Verify</button>}
      </article>
    </div>}
  </div>;
}
