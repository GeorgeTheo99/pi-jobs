import { MessageSquare, Plus } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useOutletContext } from "react-router-dom";
import { isManualTask, managerName, noPermissions, ownerChannel, type AgentPermissions, type Communication, type Product, type Profile, type TeamConfig, type TeamPreview, type TeamView } from "../../../shared/team";
import { AgentSelect } from "@/components/AgentSelect";
import type { TeamContext } from "@/components/Layout";
import { PathPicker } from "@/components/PathPicker";
import { CopyButton, ErrorNote, Field, PageHeader, Skeleton, StatusPill } from "@/components/ui";
import { agentLabel, api, settingsAgentOf, type Job, type Run } from "@/lib/api";
import { dateTime, describeSchedule, relativeTime, repoName } from "@/lib/format";
import { useAgentTerminal } from "@/lib/useAgentTerminal";
import { teamPages } from "@/lib/navigation";
import { usePoll } from "@/lib/usePoll";
import { JobOverview } from "./JobPage";

type Edit = { type: "product"; product?: Product } | { type: "agent"; profile?: Profile; repository?: boolean } | { type: "manager" } | { type: "file" };
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const audiences = { owner: "Me only", agents: "Agents only", both: "Me and agents", none: "Neither" };

const repoRemit = "Follow this repository’s instructions, resolve assigned work, verify outcomes and ask me when you need a decision.";
const checkoutPath = (path: string) => path.trim().replace(/\/+$/, "");

function suggestedKey(name: string, profiles: Profile[]) {
  if (!name) return "";
  const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
  const base = !slug ? "repo" : /^[a-z]/.test(slug) ? slug : `repo-${slug}`;
  const used = new Set(profiles.map(p => p.key));
  let key = base.slice(0, 48);
  for (let i = 2; used.has(key); i++) {
    const suffix = `-${i}`;
    key = base.slice(0, 48 - suffix.length) + suffix;
  }
  return key;
}

function Editor({ team: snapshot, edit, jobs, close }: { team: TeamView; edit: Edit; jobs: Job[]; close: (saved: boolean) => void }) {
  // Background refreshes must not rebase an unsaved change onto a newer revision.
  const [team] = useState(snapshot);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const { config } = team;
  const original = edit.type === "agent" ? edit.profile : edit.type === "product" ? edit.product : null;
  const agent = edit.type === "agent";
  const existingAgent = agent ? edit.profile : undefined;
  const repository = agent && !!(edit.repository || existingAgent?.repoPath);
  const [path, setPath] = useState(existingAgent?.repoPath ?? "");
  const [reconnect, setReconnect] = useState(false);
  const repoPath = existingAgent?.repoPath ?? checkoutPath(path);
  const bound = repository && !existingAgent && repoPath ? config.profiles.find(p => p.repoPath === repoPath) : undefined;
  const pathError = bound ? `${displayName(bound, config.profiles)} already works in this checkout. Choose a different repository.`
    : path && !repoPath.startsWith("/") ? "Enter the absolute path to a Git checkout." : undefined;
  const suggestedName = repoName(repoPath).slice(0, 80);
  const [customName, setName] = useState(edit.type === "manager" ? managerName(config) : original?.name);
  const [customKey, setKey] = useState(original?.key);
  const name = customName ?? suggestedName;
  const key = customKey ?? suggestedKey(suggestedName, config.profiles);
  const [brief, setBrief] = useState(original ? "brief" in original ? original.brief : original.remit : repository ? repoRemit : "");
  const settings = usePoll(async () => agent ? api.settings() : null, null);
  const [chosenLauncher, setLauncher] = useState(existingAgent?.launcher);
  const preferred = settings.data?.defaultAgent ?? "pi";
  const compatible = settings.data?.agentInfo?.some(a => a.id === settingsAgentOf(preferred) && a.sessions);
  const launcher = chosenLauncher ?? (repository && compatible ? preferred : "pi");
  const loadingLauncher = repository && !existingAgent && !settings.data && !settings.error;
  const [wake, setWake] = useState(existingAgent ? existingAgent.wakeOnEvents : repository);
  const [heartbeat, setHeartbeat] = useState(existingAgent?.heartbeatMinutes?.toString() ?? "");
  const [products, setProducts] = useState(existingAgent?.products ?? []);
  const [managerPeers, setManagerPeers] = useState(!!config.managerPeers);
  const [permissions, setPermissions] = useState<AgentPermissions>(existingAgent
    ? existingAgent.permissions ?? noPermissions : { ...noPermissions, messages: "owner" });
  const [assignments, setAssignments] = useState(config.jobs.filter(j => j.profile === original?.key));
  const [file, setFile] = useState(() => JSON.stringify(config, null, 2));
  const [preview, setPreview] = useState<TeamPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canMessage = ownerChannel(permissions.messages);
  const assignable = agent ? jobs.filter(j => j.kind === "agent" && (!repository || (repoPath && j.repoPath === repoPath))
    && !config.jobs.some(a => a.jobId === j.id && a.profile !== original?.key)) : [];
  const title = edit.type === "file" ? "Team configuration" : edit.type === "manager" ? "Main Chat settings"
    : repository && !original ? "Add repository" : `${original ? "Edit" : "Add"} ${agent ? "agent" : "project"}`;

  function draft(): TeamConfig {
    if (edit.type === "file") return JSON.parse(file);
    if (edit.type === "manager") return { ...config, managerPeers, ...(name !== managerName(config) && { managerName: name }) };
    if (!original && (agent ? config.profiles : config.products).some(p => p.key === key)) throw new Error("That key is already in use.");
    if (!agent) {
      const product = { name, key, brief };
      return { ...config, products: original ? config.products.map(p => p.key === key ? product : p) : [...config.products, product] };
    }
    if (repository && (pathError || !repoPath)) throw new Error(pathError ?? "Choose a repository or enter its absolute path.");
    const profile: Profile = { name, key, launcher, remit: brief, products };
    if (repository) profile.repoPath = repoPath;
    if (wake !== undefined) profile.wakeOnEvents = wake;
    if (heartbeat) profile.heartbeatMinutes = Number(heartbeat);
    if (edit.profile?.permissions || permissions.messages !== "none" || permissions.approve || permissions.release) profile.permissions = permissions;
    return { ...config, profiles: original ? config.profiles.map(p => p.key === key ? profile : p) : [...config.profiles, profile],
      jobs: [...config.jobs.filter(j => j.profile !== key), ...assignments.map(j => ({ ...j, profile: key }))] };
  }
  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const payload = preview?.config ?? draft();
      const result = reconnect ? await api.reviewTeam(payload, team.revision, preview?.revision, key)
        : await api.reviewTeam(payload, team.revision, preview?.revision);
      if (result.applied) close(true);
      else setPreview(result);
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  return <form className="grid max-w-2xl grid-cols-1 gap-5 py-3" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <h2 tabIndex={-1} ref={heading} className="text-lg font-semibold">{title}</h2>
    <fieldset className="grid min-w-0 grid-cols-1 gap-4" disabled={busy || !!preview}>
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
        {repository && <Field label="Repository" error={pathError} hint={existingAgent ? undefined : "Pi works in this checkout. You can’t change the path after saving."}>
          {p => existingAgent ? <input {...p} value={path} readOnly className="field font-mono text-sm" />
            : <PathPicker {...p} mode="repo" placeholder="/path/to/repository" value={path} onChange={value => {
              setPath(value);
              if (assignments.length && checkoutPath(value) !== repoPath) setAssignments([]);
            }} />}
        </Field>}
        {existingAgent?.repoPath && team.unavailableHomes?.includes(key) && <div className="grid gap-1 text-sm">
          <p role="alert" className="text-amber">This checkout is missing or has changed. Restore the original, or pause its jobs before reviewing the replacement.</p>
          <label className="flex min-h-11 items-center gap-2">
            <input type="checkbox" checked={reconnect} onChange={e => setReconnect(e.target.checked)} />
            Trust the replacement checkout and start fresh Pi sessions
          </label>
        </div>}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name">{p => <input {...p} className="field" required maxLength={80} value={name} onChange={e => setName(e.target.value)} />}</Field>
          <Field label="Key" hint={original ? undefined : "Lowercase, for configuration and Pi commands."}>{p => <input {...p} className="field" required readOnly={!!original} maxLength={48} value={key} onChange={e => setKey(e.target.value)} />}</Field>
        </div>
        <Field label={agent ? "Responsibilities" : "Shared project brief"}>{p => <textarea {...p} className="field" rows={4} required={agent} maxLength={4000} value={brief} onChange={e => setBrief(e.target.value)} />}</Field>
        {agent && <>
          <div className="grid min-w-0 items-start gap-3 sm:grid-cols-2">
            <Field label="Pi launcher">{p => <AgentSelect id={p.id} ariaLabel="Pi launcher" piOnly settings={settings.data} value={launcher} defaultLabel="Choose launcher" onChange={v => setLauncher(v ?? "")} />}</Field>
            <Field label="Messages">
              {p => <select {...p} className="field" value={permissions.messages} onChange={e => {
                const messages = e.target.value as Communication;
                setPermissions({ ...permissions, messages });
                if (!ownerChannel(messages)) { setWake(false); setHeartbeat(""); }
              }}>
                {Object.entries(audiences).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
              </select>}
            </Field>
          </div>
          {wake === undefined && (permissions.messages === "agents" || permissions.messages === "both") && config.managerPeers &&
            <p className="text-sm text-fog">Full Auto can wake this agent for Main Chat requests.{" "}
              <button type="button" className={linkStyle} onClick={() => setWake(false)}>Stop these wake-ups</button>
            </p>}
          <fieldset className="grid min-w-0 gap-1 text-sm" disabled={!canMessage} aria-describedby="background-scope">
            <legend className="font-semibold">Background check-ins</legend>
            <p id="background-scope" className="max-w-prose text-fog">{canMessage
              ? "Each check-in runs Pi without asking, with local tools and model quota. Approval and release rules still apply."
              : "Include me in Messages to enable check-ins."}</p>
            <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={!!wake}
              onChange={e => setWake(e.target.checked)} />Wake on events</label>
            {wake && <p className="-mt-2 mb-2 text-xs text-fog">
              {repository ? "Includes assigned work, permitted messages and status alerts from unassigned agent jobs in this checkout."
                : "Includes assigned work and permitted messages."}
            </p>}
            <Field label="Heartbeat (minutes)" hint="Optional review of outstanding work. Leave blank for off.">
              {p => <input {...p} type="number" min={5} max={10080} step={1} placeholder="Off" className="field max-w-36"
                value={heartbeat} onChange={e => setHeartbeat(e.target.value)} />}
            </Field>
          </fieldset>
          {(!repository || !!existingAgent) && <fieldset className="flex min-w-0 flex-wrap gap-x-5 text-sm" aria-describedby="decision-scope">
            <legend className="font-semibold">Without asking me</legend>
            <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={permissions.approve}
              onChange={e => setPermissions({ ...permissions, approve: e.target.checked })} />Approve runs</label>
            <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={permissions.release}
              onChange={e => setPermissions({ ...permissions, release: e.target.checked })} />Release changes</label>
            <p id="decision-scope" className="w-full text-fog">Assigned jobs only. Approving a run can’t trigger an automatic release without release permission.</p>
          </fieldset>}
          {!!config.products.length && (!repository || !!existingAgent) && <fieldset className="flex flex-wrap gap-x-5"><legend className="text-sm font-semibold">Projects (optional)</legend>
            {config.products.map(p => <label className="flex min-h-11 items-center gap-2 text-sm wrap-anywhere" key={p.key}>
              <input type="checkbox" checked={products.includes(p.key)} onChange={e => {
                setProducts(e.target.checked ? [...products, p.key] : products.filter(k => k !== p.key));
                if (!e.target.checked) setAssignments(assignments.filter(j => j.product !== p.key));
              }} />{displayName(p, config.products)}</label>)}
          </fieldset>}
          {!!assignable.length && <details>
            <summary className="cursor-pointer py-2 text-sm font-semibold">Job assignments ({assignments.length})</summary>
            <p className="mb-2 text-sm text-fog">Pause jobs before reassigning them. An explicit job launcher overrides the profile.</p>
            {assignable.map(j => {
              const assignment = assignments.find(a => a.jobId === j.id);
              return <label key={j.id} className="grid min-w-0 items-center gap-2 py-2 text-sm sm:grid-cols-2">
                <span className="wrap-anywhere">{j.name} #{j.id}<span className="block text-xs text-fog">{j.repoPath}</span></span>
                <select className="field" disabled={j.enabled} value={assignment ? assignment.product ?? ":general" : ""} onChange={e => {
                  const rest = assignments.filter(a => a.jobId !== j.id);
                  const product = e.target.value === ":general" ? null : e.target.value;
                  setAssignments(product !== "" ? [...rest, { jobId: j.id, profile: key, product }] : rest);
                }}><option value="">{j.enabled ? "Pause to change" : "Not assigned"}</option>
                  <option value=":general">Assigned · No project</option>
                  {config.products.filter(p => products.includes(p.key)).map(p => <option key={p.key} value={p.key}>{displayName(p, config.products)}</option>)}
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
      {(!preview || !!preview.changes.length) && <button className="btn btn-primary" disabled={busy || !!pathError || loadingLauncher}>{preview ? "Save changes" : "Review changes"}</button>}
      {preview && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => { setPreview(null); setError(null); }}>Back to edit</button>}
      <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => close(false)}>Cancel</button>
    </div>
  </form>;
}

function ChatLink({ to, name, notice, busy }: { to: string; name: string; notice?: TeamContext["managerNotice"]; busy?: boolean }) {
  return <Link to={to} className="group inline-flex min-h-11 max-w-full flex-wrap items-center gap-x-2 rounded-md hover:text-amber">
    <span className="inline-flex min-w-0 items-center gap-2 underline decoration-steel underline-offset-4 group-hover:decoration-current">
      {name}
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
      <h3 className="min-w-0 text-base font-semibold text-bone">{to
        ? <ChatLink to={to} name={name} notice={notice} busy={busy} /> : name}</h3>
      {detail && <span>{detail}</span>}
      <span>Messages: {messages === "none" ? "Off" : audiences[messages]}</span>
    </div>
    <button className="btn btn-ghost btn-sm shrink-0" onClick={edit} aria-label={`Edit ${name}`}>Edit</button>
  </div>;
}

const linkStyle = "font-medium text-bone underline decoration-steel underline-offset-4 hover:text-amber";

function displayName(entry: Profile | Product, entries: (Profile | Product)[]) {
  return entries.some(p => p.name === entry.name && p.key !== entry.key) ? `${entry.name} (${entry.key})` : entry.name;
}

function Brief({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const lead = text.split(/\n|(?<=[.!?])\s/, 1)[0].slice(0, 180);
  return <p className="max-w-prose text-sm leading-relaxed whitespace-pre-wrap text-fog wrap-anywhere">
    {expanded ? text : lead + (lead.length === 180 && text.length > 180 ? "…" : "")}
    {lead !== text && <button type="button" className="ml-1 cursor-pointer font-medium text-bone underline underline-offset-4 hover:text-amber"
      aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "Show less" : "Read more"}
    </button>}
  </p>;
}

function JobLink({ id, job }: { id: number; job?: Job }) {
  return <Link className={linkStyle} to={`/jobs/${id}`}>{job?.name ?? `Job #${id}`}</Link>;
}

function JobActivity({ job, runs }: { job: Job; runs: Run[] }) {
  // A newer run can finish while an earlier item is still queued or running.
  const recent = runs.filter(run => run.jobId === job.id);
  const latest = job.lastRun;
  if (latest && !recent.some(run => run.id === latest.id)) recent.push(latest);
  const finished = recent.reduce<Run | null>((last, run) =>
    run.finishedAt && run.finishedAt > (last?.finishedAt ?? "") ? run : last, null);
  const trigger = [job.watchCommand && "Watch", job.schedule && describeSchedule(job.schedule),
    job.feedback && "Feedback", job.webhookToken && "Webhook"].filter(Boolean).join(" · ");
  return <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-[13px]">
    <span>{trigger || "On demand"}</span>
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
    {job.archived ? <span>Archived</span> : !job.enabled ? <span>Paused</span> : job.nextRunAt ? <span>
      {job.watchCommand ? "Next check" : "Next"} <time dateTime={job.nextRunAt}>{dateTime(job.nextRunAt)}</time>
    </span> : job.schedule && <span>Next time unavailable</span>}
    <Link className="underline underline-offset-4 hover:text-amber" to={`/jobs/${job.id}?view=history`} aria-label={`History for job #${job.id}`}>History</Link>
  </div>;
}

function BackgroundActivity({ profile, activity }: { profile: Profile; activity?: TeamContext["channels"][number] }) {
  const bg = activity?.background;
  if (!profile.wakeOnEvents && !profile.heartbeatMinutes && !bg) return null;
  const last = bg?.lastAt != null ? new Date(bg.lastAt).toISOString() : null;
  const next = bg?.nextAt != null ? new Date(bg.nextAt).toISOString() : null;
  return <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-fog wrap-anywhere">
    {profile.wakeOnEvents && <span>Wakes on events</span>}
    {profile.heartbeatMinutes && <span>Heartbeat every {profile.heartbeatMinutes} min</span>}
    {bg?.running && <span className="text-bone">Checking in</span>}
    {!!bg?.pending && <span>{bg.pending} pending</span>}
    {last && <span>Last check-in <time dateTime={last} title={dateTime(last)}>{relativeTime(last)}</time></span>}
    {next && <span>Next check-in <time dateTime={next}>{dateTime(next)}</time></span>}
    {bg?.error && <span className="text-red">Check-in failed: {bg.error}</span>}
  </div>;
}

function AgentRow({ profile, team, jobs, runs, edit }: { profile: Profile; team: TeamView; jobs: Job[]; runs: Run[]; edit: () => void }) {
  const { config } = team;
  const [topicOpen, setTopicOpen] = useState(false);
  const [product, setProduct] = useState<string | null>(null);
  const [topic, setTopic] = useState("");
  const activity = useOutletContext<TeamContext | null>()?.channels.find(c => c.key === profile.key);
  const name = displayName(profile, config.profiles);
  const { open, clear, busy, button, feedback } = useAgentTerminal(profile.key, name, team.hasTerminal);
  const missingProject = !!product && !profile.products.includes(product);
  const { messages, approve, release } = profile.permissions ?? noPermissions;
  const channel = ownerChannel(messages) ? `/channels/${profile.key}` : undefined;
  const alerts = profile.repoPath && profile.wakeOnEvents ? jobs.filter(j => j.repoPath === profile.repoPath &&
    j.enabled && j.kind === "agent" && !j.archived && !config.jobs.some(link => link.jobId === j.id)) : [];
  const tasks: ReactNode[] = [], other: ReactNode[] = [];
  for (const link of config.jobs) {
    if (link.profile !== profile.key) continue;
    const job = jobs.find(j => j.id === link.jobId);
    const project = config.products.find(p => p.key === link.product);
    const group = job && !profile.repoPath && isManualTask(job) ? tasks : other;
    group.push(<li key={link.jobId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 wrap-anywhere">
      <span>{project ? <><Link className={linkStyle} to={`/projects#project-${project.key}`}>{displayName(project, config.products)}</Link> · </>
        : job && !profile.repoPath && isManualTask(job) && <><Link className={linkStyle} to={`/projects#task-${job.id}`}>{job.repoPath.split("/").pop()}</Link> · </>}
        <JobLink id={link.jobId} job={job} /></span>
      {job && <JobActivity job={job} runs={runs} />}
    </li>);
  }
  const visible = tasks.length > 1 ? other : [...tasks, ...other];
  return <li id={`agent-${profile.key}`} tabIndex={-1} className="grid grid-cols-1 gap-3 py-5">
    <AgentHeading name={name} to={channel} detail={agentLabel(profile.launcher)}
      messages={messages} notice={activity?.notice} busy={activity?.busy} edit={edit} />
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
      <div className="grid min-w-0 flex-[1_1_18rem] gap-1.5">
        {profile.repoPath && <code className="text-[13px] wrap-anywhere">{profile.repoPath}</code>}
        {team.unavailableHomes?.includes(profile.key) && <p className="text-sm text-amber">Checkout unavailable. Restore the original or edit this agent to review a replacement.</p>}
        {(!profile.repoPath || profile.remit !== repoRemit) && <Brief text={profile.remit} />}
        <BackgroundActivity profile={profile} activity={activity} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {channel && <Link to={channel} className="btn btn-ghost" aria-label={`Message ${name}`}>
          <MessageSquare aria-hidden className="size-4" /> Message
        </Link>}
        {button}
        <button className="btn btn-ghost" disabled={busy} aria-expanded={topicOpen} aria-label={`Custom topic for ${name}`}
          onClick={() => setTopicOpen(!topicOpen)}>Custom topic…</button>
      </div>
    </div>
    {topicOpen && <form className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void open(product, topic.trim()); }}>
      {(!!profile.products.length || missingProject) && <select className="field min-w-0 flex-[1_1_10rem]" aria-label={`Project for ${name}`} value={product ?? ""} disabled={busy} onChange={e => { setProduct(e.target.value || null); setTopic(""); clear(); }}>
        <option value="">No project</option>
        {missingProject && <option value={product!} disabled>Project unavailable</option>}
        {config.products.filter(p => profile.products.includes(p.key)).map(p => <option key={p.key} value={p.key}>{displayName(p, config.products)}</option>)}
      </select>}
      <input className="field min-w-0 flex-[2_1_14rem]" aria-label={`Topic for ${name}`} placeholder="New or existing topic" autoFocus required maxLength={120} disabled={busy} value={topic} onChange={e => { setTopic(e.target.value); clear(); }} />
      <button className="btn btn-pi" disabled={busy || missingProject || !topic.trim()}>Open topic in Pi</button>
    </form>}
    {feedback}
    {(approve || release) && <p className="text-sm">Can {[approve && "approve runs", release && "release changes"].filter(Boolean).join(" and ")} on assigned jobs without asking.</p>}
    <div className="flex flex-wrap items-center justify-between gap-x-3 text-sm">
      {(tasks.length > 0 || other.length > 0) && <h4 className="font-semibold">Responsibilities</h4>}
      <Link className="inline-flex min-h-9 items-center gap-1 text-fog hover:text-amber" to={`/jobs/new?profile=${profile.key}`} aria-label={`Add responsibility for ${name}`}>
        <Plus aria-hidden className="size-4" /> Add responsibility
      </Link>
    </div>
    {tasks.length > 1 && <details className="text-sm text-fog">
      <summary className="cursor-pointer py-2 font-medium text-bone">Project tasks ({tasks.length})</summary>
      <ul aria-label={`Project tasks for ${name}`} className="grid grid-cols-1 gap-2">{tasks}</ul>
    </details>}
    {visible.length > 0 && <ul aria-label={`Jobs assigned to ${name}`} className="grid grid-cols-1 gap-2 text-sm text-fog">{visible}</ul>}
    {!!alerts.length && <details className="text-sm text-fog">
      <summary className="cursor-pointer py-2 font-medium text-bone">Repository alerts ({alerts.length})</summary>
      <p className="mb-2">These jobs send status alerts only. They keep their own launchers and permissions.</p>
      <ul className="grid gap-2">{alerts.map(job => <li key={job.id}><JobLink job={job} id={job.id} /></li>)}</ul>
    </details>}
  </li>;
}

/** Reuse the job's actual checks and release rules; don't render every prompt up front. */
function ExecutionSettings({ job }: { job: Job }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer py-2 hover:text-amber">
      Execution settings · <code className="text-xs">{job.repoPath} · {job.baseRef}</code>
    </summary>
    {open && <JobOverview job={job} />}
  </details>;
}

function ProjectRow({ product, config, jobs, edit }: { product: Product; config: TeamConfig; jobs: Job[]; edit: () => void }) {
  const links = config.jobs.filter(j => j.product === product.key);
  const members = config.profiles.filter(p => p.products.includes(product.key) && !links.some(j => j.profile === p.key));
  const agentLink = (p: Profile) => <Link key={p.key} className={linkStyle} to={`/team#agent-${p.key}`}>{displayName(p, config.profiles)}</Link>;
  return <li id={`project-${product.key}`} tabIndex={-1} className="grid grid-cols-1 gap-3 py-5 text-sm text-fog wrap-anywhere">
    <div className="flex items-center justify-between gap-3">
      <h2 className="text-base font-semibold text-bone">{product.name} <code className="ml-1 text-xs font-normal text-fog">{product.key}</code></h2>
      <button className="btn btn-ghost btn-sm shrink-0" aria-label={`Edit project ${displayName(product, config.products)}`} onClick={edit}>Edit</button>
    </div>
    {product.brief && <Brief text={product.brief} />}
    {links.length ? <ul aria-label={`Tasks for ${product.name}`} className="grid grid-cols-1 gap-3">
      {links.map(({ jobId, profile }) => {
        const job = jobs.find(j => j.id === jobId);
        const agent = config.profiles.find(p => p.key === profile)!;
        return <li key={jobId} className="grid grid-cols-1 gap-1">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            {agentLink(agent)} <JobLink id={jobId} job={job} />
            {job && (job.archived ? "Archived" : !job.enabled ? "Paused" : isManualTask(job) && "Manual")}
            <Link className="underline underline-offset-4 hover:text-amber" to={`/jobs/${jobId}?view=history`} aria-label={`History for job #${jobId}`}>History</Link>
          </div>
          {job && <ExecutionSettings job={job} />}
        </li>;
      })}
    </ul> : <p>No tasks assigned. <Link className={linkStyle} to="/team">Assign jobs in Agents</Link></p>}
    {!!members.length && <p className="flex flex-wrap gap-x-3 gap-y-1">Brief only: {members.map(agentLink)}</p>}
  </li>;
}

/** A repository is an execution boundary, not permission to read a project brief. */
function Repositories({ jobs, config }: { jobs: Job[]; config: TeamConfig }) {
  const scoped = new Set(config.jobs.filter(j => j.product).map(j => j.jobId));
  const groups = new Map<string, Job[]>();
  for (const job of jobs) {
    if (!job.repoPath || scoped.has(job.id)) continue;
    const list = groups.get(job.repoPath) ?? [];
    list.push(job);
    groups.set(job.repoPath, list);
  }
  if (!groups.size) return null;
  return <section aria-label="Repositories">
    <h2 className="py-3 text-lg font-semibold">Repositories</h2>
    {[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([path, tasks]) => <div key={path} className="border-t border-steel/40 py-3">
      <h3 className="mb-2 font-medium wrap-anywhere">{path.split("/").pop()}</h3>
      <ul className="grid gap-3 text-sm text-fog">{tasks.map(job =>
        <li id={`task-${job.id}`} tabIndex={-1} key={job.id} className="wrap-anywhere">
          <div className="flex flex-wrap items-center gap-x-3">
            <JobLink id={job.id} job={job} />
            {job.profile && <Link className="underline underline-offset-4" to={`/team#agent-${job.profile.profile}`}>{job.profile.profileName}</Link>}
            <Link to={`/jobs/${job.id}?view=history`} className="underline underline-offset-4">History</Link>
            {job.archived ? "Archived" : !job.enabled ? "Paused" : null}
          </div>
          <ExecutionSettings job={job} />
        </li>)}</ul>
    </div>)}
  </section>;
}

function AgentGroup({ repository, team, jobs, runs, start }: {
  repository: boolean; team: TeamView; jobs: Job[]; runs: Run[]; start: (edit: Edit) => void;
}) {
  const group = repository ? "Repositories" : "Specialists";
  const profiles = team.config.profiles.filter(profile => !!profile.repoPath === repository);
  return <section aria-label={group} className="mb-6">
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-steel/40 pb-3">
      <h2 className="text-lg font-semibold">{group}</h2>
      <button className={`btn ${repository ? "btn-primary" : "btn-ghost"}`} onClick={() => start({ type: "agent", repository })}>
        {repository ? "Add repository" : "Add agent"}
      </button>
    </div>
    {profiles.length ? <ul aria-label={group} className="divide-y divide-steel/40">
      {profiles.map(profile => <AgentRow key={profile.key} profile={profile} team={team} jobs={jobs} runs={runs} edit={() => start({ type: "agent", profile })} />)}
    </ul> : <p className="py-4 text-sm text-fog">{repository ? "No repository agents yet." : "No specialists yet."}</p>}
  </section>;
}

function Directory({ projects }: { projects: boolean }) {
  const context = useOutletContext<TeamContext | null>();
  const activity = projects ? null : context;
  const runs = activity?.work?.data?.flatMap(item => item.runs) ?? [];
  const team = usePoll(api.team, 10_000);
  const jobs = usePoll(api.jobs, 5_000);
  const [edit, setEdit] = useState<Edit | null>(null);
  const config = team.data?.config;
  const title = projects ? "Projects" : "Agents";
  const { hash } = useLocation();
  const loaded = !!config && !!jobs.data;
  const opener = useRef<HTMLElement | null>(null);
  function start(change: Edit) {
    opener.current = document.activeElement as HTMLElement;
    setEdit(change);
  }
  useEffect(() => {
    if (!loaded || edit) return;
    if (opener.current) {
      opener.current.focus();
      opener.current = null;
    } else if (hash) {
      const target = document.getElementById(hash.slice(1));
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "start" });
    }
  }, [loaded, hash, edit]);
  return <>
    <PageHeader title={title} tabs={{ label: "Agents views", pages: teamPages }} actions={config && <div hidden={!!edit} className="flex flex-wrap gap-2">
      {projects ? <button className="btn btn-primary" onClick={() => start({ type: "product" })}>Add project</button> : <>
        {!!activity?.channels.length && <Link to="/?view=messages" className="btn btn-pi">Agent messages</Link>}
        <Link to="/sessions" className="btn btn-ghost">Sessions</Link>
        <button className="btn btn-ghost" onClick={() => start({ type: "manager" })}>Main Chat settings</button>
        <button className="btn btn-ghost" onClick={() => start({ type: "file" })}>Import / export</button>
      </>}
    </div>} />
    <ErrorNote error={team.error ?? jobs.error ?? activity?.error ?? activity?.work?.error ?? null} />
    {team.data && config ? <>
      {edit && <Editor team={team.data} jobs={jobs.data ?? []} edit={edit} close={saved => {
        setEdit(null);
        void team.refresh();
        if (saved) void jobs.refresh();
      }} />}
      <div hidden={!!edit}>
        {projects ? <>
          {!config.products.length && !jobs.data?.length && <p className="text-sm text-fog">No projects yet.</p>}
          <ul aria-label={title} className="divide-y divide-steel/40">
            {config.products.map(product => <ProjectRow key={product.key} config={config} product={product} jobs={jobs.data ?? []} edit={() => start({ type: "product", product })} />)}
          </ul>
          <Repositories config={config} jobs={jobs.data ?? []} />
        </> : <>
          <AgentGroup repository team={team.data} jobs={jobs.data ?? []} runs={runs} start={start} />
          <AgentGroup repository={false} team={team.data} jobs={jobs.data ?? []} runs={runs} start={start} />
        </>}
      </div>
    </> : !team.error && <Skeleton />}
  </>;
}

export function TeamPage() { return <Directory projects={false} />; }
export function ProjectsPage() { return <Directory projects />; }
