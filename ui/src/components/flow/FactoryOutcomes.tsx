import { useState } from "react";
import { Link } from "react-router-dom";
import type { Outcome, OutcomeChange, OutcomeDraft, OutcomeItem } from "../../../../shared/outcomes";
import { api, type Job } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { itemTitle, type Item } from "@/lib/items";
import { usePoll, useRefreshOnChange } from "@/lib/usePoll";
import { OpenInPi } from "../OpenInPi";
import { ErrorNote, Skeleton } from "../ui";

type Work = { items: Item[]; jobs: Map<number, Job> };
type Props = Work & { onAsk?: (prompt: string) => void; initialDraft?: OutcomeDraft; repo: string | null };
type Edit = { action: "create"; draft: OutcomeDraft } | { action: OutcomeChange["action"]; original: Outcome };
const statuses = { open: "Open", verified: "Owner verified", stopped: "Stopped" };
const submitLabels = { create: "Start tracking", edit: "Save changes", verify: "Confirm verification", stop: "Stop tracking", reopen: "Reopen outcome" };

function workName(link: OutcomeItem) {
  return [link.headline, link.jobName, `#${link.itemId}`].filter(Boolean).join(" · ");
}

function WorkPicker({ items, jobs, links, ids, onChange }: Work & {
  links: OutcomeItem[]; ids: number[]; onChange: (ids: number[]) => void;
}) {
  const [query, setQuery] = useState("");
  const labels = new Map(links.map(link => [link.itemId, workName(link)]));
  for (const item of items) {
    const job = jobs.get(item.root.jobId)?.name;
    const title = itemTitle(item, job);
    labels.set(item.id, [title, title !== job && job, `#${item.id}`].filter(Boolean).join(" · "));
  }
  const matches = items.filter(({ id }) => !ids.includes(id) && labels.get(id)!.toLowerCase().includes(query.trim().toLowerCase()));
  function option(id: number, selected: boolean) {
    return <label key={id} className="flex min-h-9 cursor-pointer items-center gap-2 wrap-anywhere">
      <input type="checkbox" className="shrink-0 accent-amber" checked={selected} disabled={!selected && ids.length >= 50}
        onChange={() => onChange(selected ? ids.filter(other => other !== id) : [...ids, id])} />
      {labels.get(id) ?? `Item #${id}`}
    </label>;
  }
  return <fieldset className="min-w-0 text-sm">
    <legend className="control-label">Linked work (optional) · {ids.length}/50</legend>
    {ids.length > 50 && <p role="alert" className="text-coral">Remove items to keep at most 50.</p>}
    <div className="max-h-44 overflow-auto">{ids.map(id => option(id, true))}</div>
    <input className="field my-1" type="search" aria-label="Search work" placeholder="Search work by title, job or item number"
      value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} />
    <div className="max-h-36 overflow-auto">{matches.map(item => option(item.id, false))}</div>
    {!matches.length && <p className="text-fog">{query ? "No matching work" : "No other work available"}</p>}
  </fieldset>;
}

function Editor({ edit, items, jobs, cancel, saved }: Work & {
  edit: Edit; cancel: () => void; saved: (outcome: Outcome) => void;
}) {
  const original = edit.action === "create" ? edit.draft : edit.original;
  const [goal, setGoal] = useState(original.goal);
  const [success, setSuccess] = useState(original.success);
  const [ids, setIds] = useState(() => [...new Set(original.itemIds)]);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const drafting = edit.action === "create" || edit.action === "edit";
  const valid = drafting ? goal.trim() && success.trim() && ids.length <= 50 : note.trim();

  async function save() {
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    const draft = { goal: goal.trim(), success: success.trim(), itemIds: ids };
    try {
      if (edit.action === "create") saved(await api.createOutcome(draft));
      else {
        const { id, revision } = edit.original;
        saved(await api.changeOutcome(id, edit.action === "edit" ? { revision, action: "edit", draft }
          : { revision, action: edit.action, note: note.trim() }));
      }
    } catch (e) {
      setError(e as Error);
      setSaving(false);
    }
  }

  return <form className="py-3" onSubmit={event => { event.preventDefault(); void save(); }}>
    <fieldset className="grid min-w-0 gap-3" disabled={saving}>
      {drafting ? <>
        <p className="text-sm text-fog">Job Manager and future agents on linked work receive the goal and criteria. Tracking doesn’t start work or grant permission.</p>
        <label className="control-label">Goal<input autoFocus required className="field mt-1" maxLength={240} value={goal} onChange={e => setGoal(e.target.value)} /></label>
        <label className="control-label">Success criteria<textarea required className="field mt-1" rows={3} maxLength={1500} value={success} onChange={e => setSuccess(e.target.value)} /></label>
        <WorkPicker items={items} jobs={jobs} links={edit.action === "create" ? [] : edit.original.items} ids={ids} onChange={setIds} />
      </> : <>
        {edit.action === "verify" && <p className="text-sm text-fog">Record what you verified against the criteria. Linked work stays unchanged.</p>}
        {edit.action === "stop" && <p className="text-sm text-fog">Stopping tracking won’t cancel any runs.</p>}
        <label className="control-label">{edit.action === "verify" ? "Evidence of success" : "Reason"}
          <textarea required autoFocus className="field mt-1" rows={3} maxLength={1500} value={note} onChange={e => setNote(e.target.value)} />
        </label>
      </>}
      {error && <ErrorNote error={error} />}
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary" disabled={!valid}>{saving ? "Saving…" : submitLabels[edit.action]}</button>
        <button type="button" className="btn btn-ghost" onClick={cancel}>Cancel</button>
      </div>
    </fieldset>
  </form>;
}

function OutcomeRow({ outcome, items, jobs, onAsk, saved }: Work & {
  outcome: Outcome; onAsk: Props["onAsk"]; saved: (outcome: Outcome) => void;
}) {
  // Keep the revision the owner saw when opening the editor, even across polls.
  const [edit, setEdit] = useState<Edit | null>(null);
  const runIds = [...new Set(outcome.items.flatMap(link => link.runId === null ? [] : [link.runId]))];
  const action = (action: OutcomeChange["action"], label: string) => <button type="button" className="btn btn-ghost"
    onClick={() => setEdit({ action, original: outcome })}>{label}</button>;
  return <article className="space-y-2 py-4 text-sm wrap-anywhere">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="font-semibold">{outcome.goal}</h3>
      <span className="text-xs text-fog">{statuses[outcome.status]} · #{outcome.id}</span>
    </div>
    <p className="max-w-prose whitespace-pre-wrap"><span className="text-fog">Success criteria: </span>{outcome.success}</p>
    <ul>{outcome.items.map(link => <li key={link.itemId} className="flex flex-wrap items-baseline justify-between gap-x-2 py-1">
      {link.runId === null ? workName(link) : <Link className="hover:text-amber underline underline-offset-2" to={`/runs/${link.runId}`}>{workName(link)}</Link>}
      <span className="text-xs text-fog">{link.batchId && <>Batch #{link.batchId} · </>}{link.status ? `Run ${link.status.replaceAll("_", " ")}` : "Unavailable"}</span>
    </li>)}</ul>
    <details className="text-fog">
      <summary className="cursor-pointer py-1 hover:text-bone">History</summary>
      <ol>{outcome.history.map((event, i) => <li className="py-1" key={i}>
        {statuses[event.status]} · {dateTime(event.at)}
        {event.note && <p className="whitespace-pre-wrap text-bone">{event.note}</p>}
        {event.goal && event.goal !== outcome.goal && <p>Goal: {event.goal}</p>}
        {event.success && event.success !== outcome.success && <p className="whitespace-pre-wrap">Success criteria: {event.success}</p>}
        {!!event.runIds?.length && <p>Runs: {event.runIds.map(id => `#${id}`).join(", ")}</p>}
      </li>)}</ol>
    </details>
    {edit ? <Editor edit={edit} items={items} jobs={jobs} cancel={() => setEdit(null)} saved={result => { setEdit(null); saved(result); }} /> :
      <div className="flex flex-wrap gap-2">
        {onAsk && <button type="button" className="btn btn-ghost" onClick={() => onAsk(`Review outcome #${outcome.id} against its success criteria. What remains? Recommend only.`)}>Ask Manager</button>}
        {!!runIds.length && <OpenInPi scope="inbox" runIds={runIds} title={outcome.goal} />}
        {outcome.status === "open" ? <>{action("edit", "Edit")}{action("verify", "Verify")}{action("stop", "Stop")}</> : action("reopen", "Reopen")}
      </div>}
  </article>;
}

export function FactoryOutcomes({ items, jobs, onAsk, initialDraft, repo }: Props) {
  const { data, error, refresh, setData } = usePoll<Outcome[]>(api.outcomes, 15_000);
  useRefreshOnChange(refresh);
  const [draft, setDraft] = useState<Edit | null>(() => initialDraft ? { action: "create", draft: initialDraft } : null);
  const [hidden, setHidden] = useState<string | null>(null);
  const matches = (outcome: Outcome) => repo === null || outcome.items.some(link => link.jobId !== null && jobs.get(link.jobId)?.repoPath === repo);
  const visible = data?.filter(matches);
  function saved(result: Outcome) {
    setHidden(matches(result) ? null : repo);
    setData(previous => previous?.some(row => row.id === result.id)
      ? previous.map(row => row.id === result.id ? result : row) : [result, ...(previous ?? [])]);
    void refresh();
  }
  return <>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-semibold">Outcomes</h2>
      {!draft && <button type="button" className="btn btn-ghost" onClick={() => setDraft({ action: "create", draft: { goal: "", success: "", itemIds: [] } })}>New outcome</button>}
    </div>
    {draft && <Editor edit={draft} items={items} jobs={jobs} cancel={() => setDraft(null)} saved={result => { setDraft(null); saved(result); }} />}
    {hidden && repo === hidden && <p role="status" className="py-2 text-sm text-fog">Outcome saved outside this repository filter.</p>}
    {error && <><ErrorNote error={error} /><button className="btn btn-ghost" onClick={() => void refresh()}>Retry</button></>}
    {!visible && !error && <Skeleton />}
    {visible?.length === 0 && !draft && <p className="py-5 text-sm text-fog">{repo ? "No outcomes linked to this repository" : "No outcomes tracked yet"}</p>}
    <div className="divide-y divide-steel/55">{visible?.map(outcome => <OutcomeRow key={outcome.id} outcome={outcome} items={items} jobs={jobs} onAsk={onAsk} saved={saved} />)}</div>
  </>;
}
