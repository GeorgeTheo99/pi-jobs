import { useState } from "react";
import { Link } from "react-router-dom";
import type { Product, Profile, TeamConfig, TeamPreview, TeamView } from "../../../shared/team";
import { AgentSelect } from "@/components/AgentSelect";
import { CopyButton, ErrorNote, Field, PageHeader, Skeleton } from "@/components/ui";
import { agentLabel, api, type Job } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";

type Edit = { type: "product"; product?: Product } | { type: "agent"; profile?: Profile } | { type: "file" };
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

function Editor({ team, edit, jobs, close }: { team: TeamView; edit: Edit; jobs: Job[]; close: (saved: boolean) => void }) {
  const { config } = team;
  const original = edit.type === "agent" ? edit.profile : edit.type === "product" ? edit.product : null;
  const [name, setName] = useState(original?.name ?? "");
  const [key, setKey] = useState(original?.key ?? "");
  const [brief, setBrief] = useState(original ? "brief" in original ? original.brief : original.remit : "");
  const [launcher, setLauncher] = useState(edit.type === "agent" ? edit.profile?.launcher ?? "pi" : "pi");
  const [products, setProducts] = useState(edit.type === "agent" ? edit.profile?.products ?? [] : []);
  const [assignments, setAssignments] = useState(config.jobs.filter(j => j.profile === original?.key));
  const [file, setFile] = useState(() => JSON.stringify(config, null, 2));
  const [preview, setPreview] = useState<TeamPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agent = edit.type === "agent";
  const title = edit.type === "file" ? "Team configuration" : `${original ? "Edit" : "Add"} ${agent ? "agent" : "project"}`;

  function draft(): TeamConfig {
    if (edit.type === "file") return JSON.parse(file);
    if (!original && (agent ? config.profiles : config.products).some(p => p.key === key)) throw new Error("That key is already in use.");
    if (!agent) {
      const product = { name, key, brief };
      return { ...config, products: original ? config.products.map(p => p.key === key ? product : p) : [...config.products, product] };
    }
    const profile = { name, key, launcher, remit: brief, products };
    return { ...config, profiles: original ? config.profiles.map(p => p.key === key ? profile : p) : [...config.profiles, profile],
      jobs: [...config.jobs.filter(j => j.profile !== key), ...assignments.map(j => ({ ...j, profile: key }))] };
  }
  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.reviewTeam(preview?.config ?? draft(), team.revision, preview?.revision);
      if (result.applied) close(true);
      else setPreview(result);
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  return <form className="grid max-w-2xl gap-5 py-3" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <h2 className="text-lg font-semibold">{title}</h2>
    <fieldset className="grid min-w-0 gap-4" disabled={busy || !!preview}>
      {edit.type === "file" ? <>
        <div className="flex items-center justify-between gap-3"><label htmlFor="team-json">Configuration (JSON)</label>
          <CopyButton value={file} label="Copy JSON" /></div>
        <textarea className="field font-mono text-sm" id="team-json" rows={15} spellCheck={false} value={file} onChange={e => setFile(e.target.value)} />
        <p className="text-sm text-fog">Replace the full configuration. Omitting a job unassigns it. Jobs and history are not deleted.</p>
      </> : <>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name">{p => <input {...p} className="field" required maxLength={80} value={name} onChange={e => setName(e.target.value)} />}</Field>
          <Field label="Key" hint={original ? undefined : "Lowercase, for configuration and Pi commands."}>{p => <input {...p} className="field" required readOnly={!!original} maxLength={48} value={key} onChange={e => setKey(e.target.value)} />}</Field>
        </div>
        <Field label={agent ? "Responsibilities" : "Shared project brief"}>{p => <textarea {...p} className="field" rows={4} required={agent} maxLength={4000} value={brief} onChange={e => setBrief(e.target.value)} />}</Field>
        {agent && <>
          <Field label="Pi launcher">{p => <AgentSelect id={p.id} ariaLabel="Pi launcher" piOnly value={launcher} defaultLabel="Choose launcher" onChange={v => setLauncher(v ?? "")} />}</Field>
          {!!config.products.length && <fieldset className="flex flex-wrap gap-x-5"><legend className="text-sm font-semibold">Projects (optional)</legend>
            {config.products.map(p => <label className="flex min-h-11 items-center gap-2 text-sm wrap-anywhere" key={p.key}>
              <input type="checkbox" checked={products.includes(p.key)} onChange={e => {
                setProducts(e.target.checked ? [...products, p.key] : products.filter(k => k !== p.key));
                if (!e.target.checked) setAssignments(assignments.filter(j => j.product !== p.key));
              }} />{p.name}</label>)}
          </fieldset>}
          {jobs.some(j => j.kind === "agent") && <details>
            <summary className="cursor-pointer py-2 text-sm font-semibold">Job assignments ({assignments.length})</summary>
            <p className="mb-2 text-sm text-fog">Pause jobs before reassigning them. An explicit job launcher overrides the profile.</p>
            {jobs.filter(j => j.kind === "agent" && !config.jobs.some(a => a.jobId === j.id && a.profile !== original?.key)).map(j => {
              const assignment = assignments.find(a => a.jobId === j.id);
              return <label key={j.id} className="grid min-w-0 items-center gap-2 py-2 text-sm sm:grid-cols-2">
                <span className="wrap-anywhere">{j.name} #{j.id}</span>
                <select className="field" disabled={j.enabled} value={assignment ? assignment.product ?? ":general" : ""} onChange={e => {
                  const rest = assignments.filter(a => a.jobId !== j.id);
                  const product = e.target.value === ":general" ? null : e.target.value;
                  setAssignments(product !== "" ? [...rest, { jobId: j.id, profile: key, product }] : rest);
                }}><option value="">{j.enabled ? "Pause to change" : "Not assigned"}</option>
                  <option value=":general">Assigned · No project</option>
                  {config.products.filter(p => products.includes(p.key)).map(p => <option key={p.key} value={p.key}>{p.name}</option>)}
                </select>
              </label>;
            })}
          </details>}
        </>}
      </>}
    </fieldset>
    {preview && <div role="status">
      {preview.changes.length ? <ul className="list-disc space-y-1 pl-5 text-sm wrap-anywhere">{preview.changes.map(c => <li key={c}>{c}</li>)}</ul> : "No changes."}
    </div>}
    <ErrorNote error={error} />
    <div className="flex flex-wrap gap-2">
      {(!preview || !!preview.changes.length) && <button className="btn btn-primary" disabled={busy}>{preview ? "Save changes" : "Review changes"}</button>}
      {preview && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => { setPreview(null); setError(null); }}>Back to edit</button>}
      <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => close(false)}>Cancel</button>
    </div>
  </form>;
}

function AgentRow({ profile, team, jobs, edit }: { profile: Profile; team: TeamView; jobs: Job[]; edit: () => void }) {
  const { config } = team;
  const [product, setProduct] = useState<string | null>(null);
  const [topic, setTopic] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function open() {
    setBusy(true);
    setError(null);
    setNotice(null);
    // Mobile browsers need a synchronous window open during the user gesture.
    const popup = team.hasTerminal ? window.open("", "_blank") : null;
    if (popup) popup.opener = null;
    try {
      const session = await api.openTopic(product, profile.key, topic.trim());
      const focused = await api.focusHandoff(session.id);
      setNotice(`Focused ${focused.currentTarget ?? focused.tmuxTarget} in tmux.`);
      if (focused.terminalUrl && popup) popup.location.href = focused.terminalUrl;
      else {
        popup?.close();
        if (focused.terminalUrl) setNotice("Pop-up blocked. Open this conversation from Sessions.");
      }
    } catch (e) { popup?.close(); setError(message(e)); }
    finally { setBusy(false); }
  }
  const links = config.jobs.filter(j => j.profile === profile.key);
  const [expanded, setExpanded] = useState(false);
  const lead = profile.remit.split(/\n|(?<=[.!?])\s/, 1)[0].slice(0, 180);
  return <li className="grid gap-3 py-5">
    <div className="flex items-center justify-between gap-3">
      <h2 className="min-w-0 font-semibold wrap-anywhere">{profile.name} <span className="ml-1 text-sm font-normal text-fog">{agentLabel(profile.launcher)}</span></h2>
      <button className="btn btn-ghost btn-sm" onClick={edit} aria-label={`Edit ${profile.name}`}>Edit</button>
    </div>
    <p className="max-w-prose text-sm leading-relaxed whitespace-pre-wrap text-fog wrap-anywhere">
      {expanded ? profile.remit : lead + (lead.length === 180 && profile.remit.length > 180 ? "…" : "")}
      {lead !== profile.remit && <button type="button" className="ml-1 cursor-pointer font-medium text-bone underline underline-offset-4 hover:text-amber"
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Show less" : "Read more"}
      </button>}
    </p>
    <form className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void open(); }}>
      {!!profile.products.length && <select className="field min-w-0 flex-[1_1_10rem]" aria-label={`Project for ${profile.name}`} value={product ?? ""} disabled={busy} onChange={e => { setProduct(e.target.value || null); setTopic(""); setNotice(null); setError(null); }}>
        <option value="">No project</option>
        {config.products.filter(p => profile.products.includes(p.key)).map(p => <option key={p.key} value={p.key}>{p.name}</option>)}
      </select>}
      <input className="field min-w-0 flex-[2_1_14rem]" aria-label={`Topic for ${profile.name}`} placeholder="New or existing topic" required maxLength={120} disabled={busy} value={topic} onChange={e => { setTopic(e.target.value); setError(null); setNotice(null); }} />
      <button className="btn btn-pi" disabled={busy || !topic.trim()}>{busy ? "Opening…" : "Open in Pi"}</button>
    </form>
    {links.length > 0 && <ul aria-label={`Jobs assigned to ${profile.name}`} className="grid gap-1 text-sm text-fog">
      {links.map(j => <li key={j.jobId} className="wrap-anywhere">
        <Link className="underline hover:text-bone" to={`/jobs/${j.jobId}`}>{jobs.find(job => job.id === j.jobId)?.name ?? `Job #${j.jobId}`}</Link>
        {j.product && <> · {config.products.find(p => p.key === j.product)?.name}</>}
      </li>)}
    </ul>}
    {notice && <p role="status" className="text-sm text-fog">{notice} <Link className="underline" to="/sessions">Sessions</Link></p>}
    <ErrorNote error={error} />
  </li>;
}

export function TeamPage() {
  const team = usePoll(api.team, null);
  const jobs = usePoll(api.jobs, null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const config = team.data?.config;
  return <>
    <PageHeader title="Agents" actions={!edit && config && <>
      <Link to="/sessions" className="btn btn-ghost">Sessions</Link>
      <button className="btn btn-ghost" onClick={() => setEdit({ type: "file" })}>Import / export</button>
      <button className="btn btn-ghost" onClick={() => setEdit({ type: "product" })}>Add project</button>
      <button className="btn btn-primary" onClick={() => setEdit({ type: "agent" })}>Add agent</button>
    </>} />
    <ErrorNote error={team.error ?? jobs.error} />
    {team.data && config ? edit ? <Editor team={team.data} jobs={jobs.data ?? []} edit={edit} close={saved => {
      setEdit(null);
      void team.refresh();
      if (saved) void jobs.refresh();
    }} /> : <>
      {!config.profiles.length && <p className="py-8 text-fog">Add an agent to start a dedicated Pi session. Projects are optional.</p>}
      <ul aria-label="Agents" className="divide-y divide-steel/40">{config.profiles.map(profile => <AgentRow key={`${profile.key}:${team.data!.revision}`} profile={profile} team={team.data!} jobs={jobs.data ?? []} edit={() => setEdit({ type: "agent", profile })} />)}</ul>
      {!!config.products.length && <section className="mt-6 border-t border-steel/40 pt-5"><h2 className="section-label">Projects</h2>
        <div className="mt-2 flex flex-wrap gap-2">{config.products.map(p => <button key={p.key} className="btn btn-ghost wrap-anywhere" aria-label={`Edit project ${p.name}`} onClick={() => setEdit({ type: "product", product: p })}>{p.name}</button>)}</div>
      </section>}
    </> : !team.error && <Skeleton />}
  </>;
}
