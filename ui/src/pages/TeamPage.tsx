import { MessageSquare } from "lucide-react";
import { useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import { DEFAULT_MANAGER_NAME, managerName, noPermissions, ownerChannel, type AgentPermissions, type Communication, type Product, type Profile, type TeamConfig, type TeamPreview, type TeamView } from "../../../shared/team";
import { AgentSelect } from "@/components/AgentSelect";
import type { TeamContext } from "@/components/Layout";
import { CopyButton, ErrorNote, Field, PageHeader, Skeleton, StatusPill } from "@/components/ui";
import { agentLabel, api, type Job, type Run } from "@/lib/api";
import { dateTime, relativeTime } from "@/lib/format";
import { usePoll } from "@/lib/usePoll";

type Edit = { type: "product"; product?: Product } | { type: "agent"; profile?: Profile } | { type: "manager" } | { type: "file" };
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const audiences = { owner: "Me only", agents: "Agents only", both: "Me and agents", none: "Neither" };

function Editor({ team: snapshot, edit, jobs, close }: { team: TeamView; edit: Edit; jobs: Job[]; close: (saved: boolean) => void }) {
  // Background refreshes must not rebase an unsaved change onto a newer revision.
  const [team] = useState(snapshot);
  const { config } = team;
  const original = edit.type === "agent" ? edit.profile : edit.type === "product" ? edit.product : null;
  const [name, setName] = useState(edit.type === "manager" ? managerName(config) : original?.name ?? "");
  const [key, setKey] = useState(original?.key ?? "");
  const [brief, setBrief] = useState(original ? "brief" in original ? original.brief : original.remit : "");
  const existingAgent = edit.type === "agent" ? edit.profile : undefined;
  const [launcher, setLauncher] = useState(existingAgent?.launcher ?? "pi");
  const [products, setProducts] = useState(existingAgent?.products ?? []);
  const [managerPeers, setManagerPeers] = useState(!!config.managerPeers);
  const [permissions, setPermissions] = useState<AgentPermissions>(existingAgent
    ? existingAgent.permissions ?? noPermissions : { ...noPermissions, messages: "owner" });
  const [assignments, setAssignments] = useState(config.jobs.filter(j => j.profile === original?.key));
  const [file, setFile] = useState(() => JSON.stringify(config, null, 2));
  const [preview, setPreview] = useState<TeamPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agent = edit.type === "agent";
  const title = edit.type === "file" ? "Team configuration" : edit.type === "manager" ? `Edit ${DEFAULT_MANAGER_NAME}`
    : `${original ? "Edit" : "Add"} ${agent ? "agent" : "project"}`;

  function draft(): TeamConfig {
    if (edit.type === "file") return JSON.parse(file);
    if (edit.type === "manager") return { ...config, managerPeers, ...(name !== managerName(config) && { managerName: name }) };
    if (!original && (agent ? config.profiles : config.products).some(p => p.key === key)) throw new Error("That key is already in use.");
    if (!agent) {
      const product = { name, key, brief };
      return { ...config, products: original ? config.products.map(p => p.key === key ? product : p) : [...config.products, product] };
    }
    const profile: Profile = { name, key, launcher, remit: brief, products };
    if (edit.profile?.permissions || permissions.messages !== "none" || permissions.approve || permissions.release) profile.permissions = permissions;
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
      {edit.type === "manager" ? <>
        <Field label="Name">{p => <input {...p} className="field" required maxLength={80} value={name} onChange={e => setName(e.target.value)} />}</Field>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" checked={managerPeers} onChange={e => setManagerPeers(e.target.checked)} />
          Allow messages with participating agents
        </label>
      </> : edit.type === "file" ? <>
        <div className="flex items-center justify-between gap-3"><label htmlFor="team-json">Configuration (JSON)</label>
          <CopyButton value={file} label="Copy JSON" /></div>
        <textarea className="field font-mono text-sm" id="team-json" rows={15} spellCheck={false} value={file} onChange={e => setFile(e.target.value)} />
        <p className="text-sm text-fog">This replaces the full configuration. Omitted assignments and permissions are removed. Jobs and history are kept.</p>
      </> : <>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name">{p => <input {...p} className="field" required maxLength={80} value={name} onChange={e => setName(e.target.value)} />}</Field>
          <Field label="Key" hint={original ? undefined : "Lowercase, for configuration and Pi commands."}>{p => <input {...p} className="field" required readOnly={!!original} maxLength={48} value={key} onChange={e => setKey(e.target.value)} />}</Field>
        </div>
        <Field label={agent ? "Responsibilities" : "Shared project brief"}>{p => <textarea {...p} className="field" rows={4} required={agent} maxLength={4000} value={brief} onChange={e => setBrief(e.target.value)} />}</Field>
        {agent && <>
          <Field label="Pi launcher">{p => <AgentSelect id={p.id} ariaLabel="Pi launcher" piOnly value={launcher} defaultLabel="Choose launcher" onChange={v => setLauncher(v ?? "")} />}</Field>
          <Field label="Messages" hint="Include me to enable chat and notifications. Agents can exchange messages only if both allow it.">
            {p => <select {...p} className="field" value={permissions.messages} onChange={e => setPermissions({ ...permissions, messages: e.target.value as Communication })}>
              {Object.entries(audiences).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
            </select>}
          </Field>
          <fieldset className="flex min-w-0 flex-wrap gap-x-5 text-sm" aria-describedby="decision-scope">
            <legend className="font-semibold">Without asking me</legend>
            <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={permissions.approve}
              onChange={e => setPermissions({ ...permissions, approve: e.target.checked })} />Approve runs</label>
            <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={permissions.release}
              onChange={e => setPermissions({ ...permissions, release: e.target.checked })} />Release changes</label>
            <p id="decision-scope" className="w-full text-fog">Assigned jobs only. Approving a run can’t trigger an automatic release without release permission.</p>
          </fieldset>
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

function ChatLink({ to, name, notice, busy }: { to: string; name: string; notice?: TeamContext["managerNotice"]; busy?: boolean }) {
  return <Link to={to} className="group inline-flex min-h-11 max-w-full flex-wrap items-center gap-x-2 rounded-md hover:text-amber">
    <span className="inline-flex min-w-0 items-center gap-2 underline decoration-steel underline-offset-4 group-hover:decoration-current">
      <MessageSquare aria-hidden className="size-4 shrink-0" />{name}
    </span>{" "}
    {notice && <span className="text-sm text-amber">{notice === "question" ? "Needs an answer" : "New message"}</span>}{" "}
    {busy && notice !== "question" && <span className="text-sm font-normal text-fog">Working in chat</span>}
  </Link>;
}

function AgentHeading({ name, to, detail, messages, busy, notice, edit }: {
  name: string; to?: string; detail?: string; messages: Communication; busy?: boolean; notice?: TeamContext["managerNotice"]; edit: () => void;
}) {
  return <div className="flex items-center justify-between gap-3">
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-sm text-fog wrap-anywhere">
      <h2 className="min-w-0 text-base font-semibold text-bone">{to
        ? <ChatLink to={to} name={name} notice={notice} busy={busy} /> : name}</h2>
      {detail && <span>{detail}</span>}
      <span>Messages: {messages === "none" ? "Off" : audiences[messages]}</span>
    </div>
    <button className="btn btn-ghost btn-sm shrink-0" onClick={edit} aria-label={`Edit ${name}`}>Edit</button>
  </div>;
}

function ManagerRow({ config, edit }: { config: TeamConfig; edit: () => void }) {
  const activity = useOutletContext<TeamContext | null>();
  const manager = activity?.manager;
  const name = managerName(config);
  const checked = manager?.lastCheck != null ? new Date(manager.lastCheck).toISOString() : null;
  return <li className="grid grid-cols-1 gap-3 py-5">
    <AgentHeading name={name} to="/" detail={name === DEFAULT_MANAGER_NAME ? undefined : DEFAULT_MANAGER_NAME}
      messages={config.managerPeers ? "both" : "owner"} busy={manager?.busy} notice={activity?.managerNotice} edit={edit} />
    <p className="text-sm text-fog">{manager?.heartbeat && manager.autonomous
      ? manager.fixReleaseJobs?.length
        ? "Can start work, retry failures and deploy low-risk UI fixes on selected jobs. You approve other releases."
        : "Can start work and retry failures on enabled agent jobs. You approve releases."
      : "Coordinates work across jobs and brings decisions to you."}</p>
    {manager && <p className="text-[13px] text-fog">
      Inbox reviews: {!manager.heartbeat ? "On demand" : manager.autonomous ? "Autonomous" : "Automatic"}
      {checked && <> · Last check <time dateTime={checked} title={dateTime(checked)}>{relativeTime(checked)}</time></>}
    </p>}
  </li>;
}

function JobActivity({ job, runs }: { job: Job; runs: Run[] }) {
  // A newer run can finish while an earlier item is still queued or running.
  const recent = runs.filter(run => run.jobId === job.id);
  const latest = job.lastRun;
  if (latest && !recent.some(run => run.id === latest.id)) recent.push(latest);
  const finished = recent.reduce<Run | null>((last, run) =>
    run.finishedAt && run.finishedAt > (last?.finishedAt ?? "") ? run : last, null);
  return <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
    {(["running", "queued", "awaiting_approval"] as const).map(status => {
      const group = recent.filter(run => run.status === status);
      if (!group.length) return null;
      return <Link key={status} className="inline-flex items-center gap-1 hover:text-bone" to={group.length > 1 ? `/jobs/${job.id}?view=history` : `/runs/${group[0].id}`}>
        <StatusPill run={group[0]} />{group.length > 1 && ` × ${group.length}`}
      </Link>;
    })}
    {finished?.finishedAt ? <Link to={`/runs/${finished.id}`} className="inline-flex flex-wrap items-center gap-2 hover:text-bone">
      <span className="sr-only">Last result:</span> <StatusPill run={finished} />{" "}
      <time dateTime={finished.finishedAt} title={dateTime(finished.finishedAt)}>{relativeTime(finished.finishedAt)}</time>
    </Link> : !recent.length && <span>Never run</span>}
    <span>{job.archived ? "Archived" : !job.enabled ? "Paused" : job.nextRunAt ? <>
      {job.watchCommand ? "Next check" : "Next"} <time dateTime={job.nextRunAt}>{dateTime(job.nextRunAt)}</time>
    </> : job.schedule ? "Next time unavailable" : "On demand"}</span>
  </div>;
}

function AgentRow({ profile, team, jobs, runs, edit }: { profile: Profile; team: TeamView; jobs: Job[]; runs: Run[]; edit: () => void }) {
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
  const activity = useOutletContext<TeamContext | null>()?.channels.find(c => c.key === profile.key);
  const duplicate = profile.name === managerName(config) || config.profiles.some(p => p.name === profile.name && p.key !== profile.key);
  const name = duplicate ? `${profile.name} (${profile.key})` : profile.name;
  const missingProject = !!product && !profile.products.includes(product);
  const { messages, approve, release } = profile.permissions ?? noPermissions;
  const [expanded, setExpanded] = useState(false);
  const lead = profile.remit.split(/\n|(?<=[.!?])\s/, 1)[0].slice(0, 180);
  return <li className="grid grid-cols-1 gap-3 py-5">
    <AgentHeading name={name} to={ownerChannel(messages) ? `/channels/${profile.key}` : undefined} detail={agentLabel(profile.launcher)}
      messages={messages} notice={activity?.notice} busy={activity?.busy} edit={edit} />
    <p className="max-w-prose text-sm leading-relaxed whitespace-pre-wrap text-fog wrap-anywhere">
      {expanded ? profile.remit : lead + (lead.length === 180 && profile.remit.length > 180 ? "…" : "")}
      {lead !== profile.remit && <button type="button" className="ml-1 cursor-pointer font-medium text-bone underline underline-offset-4 hover:text-amber"
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Show less" : "Read more"}
      </button>}
    </p>
    {(approve || release) && <p className="text-sm">Can {[approve && "approve runs", release && "release changes"].filter(Boolean).join(" and ")} on assigned jobs without asking.</p>}
    {links.length > 0 && <ul aria-label={`Jobs assigned to ${name}`} className="grid grid-cols-1 gap-2 text-sm text-fog">
      {links.map(j => {
        const job = jobs.find(job => job.id === j.jobId);
        return <li key={j.jobId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 wrap-anywhere">
          <span><Link className="font-medium text-bone underline decoration-steel underline-offset-4 hover:text-amber" to={`/jobs/${j.jobId}`}>{job?.name ?? `Job #${j.jobId}`}</Link>
            {j.product && <> · {config.products.find(p => p.key === j.product)?.name}</>}</span>
          {job && <JobActivity job={job} runs={runs} />}
        </li>;
      })}
    </ul>}
    <form className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void open(); }}>
      {(!!profile.products.length || missingProject) && <select className="field min-w-0 flex-[1_1_10rem]" aria-label={`Project for ${name}`} value={product ?? ""} disabled={busy} onChange={e => { setProduct(e.target.value || null); setTopic(""); setNotice(null); setError(null); }}>
        <option value="">No project</option>
        {missingProject && <option value={product!} disabled>Project unavailable</option>}
        {config.products.filter(p => profile.products.includes(p.key)).map(p => <option key={p.key} value={p.key}>{p.name}</option>)}
      </select>}
      <input className="field min-w-0 flex-[2_1_14rem]" aria-label={`Topic for ${name}`} placeholder="New or existing topic" required maxLength={120} disabled={busy} value={topic} onChange={e => { setTopic(e.target.value); setError(null); setNotice(null); }} />
      <button className="btn btn-pi" disabled={busy || missingProject || !topic.trim()}>{busy ? "Opening…" : "Open in Pi"}</button>
    </form>
    {notice && <p role="status" className="text-sm text-fog">{notice} <Link className="underline" to="/sessions">Sessions</Link></p>}
    <ErrorNote error={error} />
  </li>;
}

export function TeamPage() {
  const activity = useOutletContext<TeamContext | null>();
  const runs = activity?.work?.data?.flatMap(item => item.runs) ?? [];
  const team = usePoll(api.team, 10_000);
  const jobs = usePoll(api.jobs, 5_000);
  const [edit, setEdit] = useState<Edit | null>(null);
  const config = team.data?.config;
  return <>
    <PageHeader title="Agents" actions={!edit && config && <>
      {!!activity?.channels.length && <Link to="/?view=messages" className="btn btn-pi">Agent messages</Link>}
      <Link to="/sessions" className="btn btn-ghost">Sessions</Link>
      <button className="btn btn-ghost" onClick={() => setEdit({ type: "file" })}>Import / export</button>
      <button className="btn btn-ghost" onClick={() => setEdit({ type: "product" })}>Add project</button>
      <button className="btn btn-primary" onClick={() => setEdit({ type: "agent" })}>Add agent</button>
    </>} />
    <ErrorNote error={team.error ?? jobs.error ?? activity?.error ?? activity?.work?.error ?? null} />
    {team.data && config ? edit ? <Editor team={team.data} jobs={jobs.data ?? []} edit={edit} close={saved => {
      setEdit(null);
      void team.refresh();
      if (saved) void jobs.refresh();
    }} /> : <>
      <ul aria-label="Agents" className="divide-y divide-steel/40">
        <ManagerRow config={config} edit={() => setEdit({ type: "manager" })} />
        {config.profiles.map(profile => <AgentRow key={profile.key} profile={profile} team={team.data!} jobs={jobs.data ?? []} runs={runs} edit={() => setEdit({ type: "agent", profile })} />)}
      </ul>
      {!!config.products.length && <section className="mt-6 border-t border-steel/40 pt-5"><h2 className="section-label">Projects</h2>
        <div className="mt-2 flex flex-wrap gap-2">{config.products.map(p => <button key={p.key} className="btn btn-ghost wrap-anywhere" aria-label={`Edit project ${p.name}`} onClick={() => setEdit({ type: "product", product: p })}>{p.name}</button>)}</div>
      </section>}
    </> : !team.error && <Skeleton />}
  </>;
}
