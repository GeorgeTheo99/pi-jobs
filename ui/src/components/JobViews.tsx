import { RefreshCw } from "lucide-react";
import type { JobFlow } from "../../../shared/job-flow";
import { useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, type Finding, type Job, type Workspace, type WorkspaceSettings } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";
import { Findings } from "./Findings";
import { JobFlowView } from "./flow/JobFlowView";
import { WorkspaceReports } from "./WorkspaceReports";
import { ErrorNote, Field, Skeleton, Switch } from "./ui";

export function JobViews({ job, children, history, investigate, onEdit }: {
  job: Job; children: ReactNode; history: ReactNode; investigate: (f: Finding) => void; onEdit: (flowOnly?: boolean, step?: string, draft?: JobFlow) => void;
}) {
  const [params] = useSearchParams();
  const { data, error, refresh, setData } = usePoll(() => api.workspace(job.id), null);
  const reports = data?.reports ?? [];
  const views = ["Overview", ...(job.kind === "agent" ? ["Flow"] : []), "History", "Workspace"];
  if (reports.length) views.push("Reports");
  if (reports.some((r) => r.coverageCount)) views.push("Coverage");
  const requested = params.get("view");
  const view = requested === "history" || requested === "workspace" || requested === "reports" || requested === "coverage" || (requested === "flow" && job.kind === "agent") ? requested : "overview";
  const workspaceView = view === "workspace" || view === "reports" || view === "coverage";
  const run = reports.find((r) => r.runId === Number(params.get("run")));
  return (
    <div className="grid min-w-0 gap-5">
      <nav aria-label="Job views" className="flex flex-wrap items-center gap-x-2 border-b border-steel/40 text-xs font-semibold min-[360px]:gap-x-3 min-[360px]:text-[13px] sm:gap-x-6">
        {views.map((label) => {
          const key = label.toLowerCase();
          const keepRun = run && (key === "reports" || (key === "coverage" && run.coverageCount));
          return <Link key={key} aria-current={view === key ? "page" : undefined}
            className="flex min-h-11 items-center border-b-2 border-transparent text-bone/80 hover:text-bone aria-[current=page]:border-amber aria-[current=page]:text-amber"
            to={key === "overview" ? `/jobs/${job.id}` : `?view=${key}${keepRun ? `&run=${run.runId}` : ""}`}>{label}</Link>;
        })}
        {!job.archived && !data?.archived && <button type="button" onClick={() => onEdit()}
          className="min-h-11 cursor-pointer text-bone/80 hover:text-amber">Edit job</button>}
        {workspaceView && <button type="button" className="icon-btn ml-auto" aria-label="Refresh workspace" onClick={() => void refresh()}><RefreshCw className="size-4" /></button>}
      </nav>
      {view === "overview" ? children : view === "history" ? history : view === "flow" ? <JobFlowView job={job} edit={(id, draft) => onEdit(true, id, draft)} /> : <ErrorNote error={error} />}
      {!data && !error && workspaceView && <Skeleton />}
      {data && <>
        {view === "workspace" && data.findings.length > 0 && <section className="grid min-w-0 max-w-[760px] gap-2">
          <h2 className="section-heading">Findings</h2>
          <Findings findings={data.findings} refresh={refresh} investigate={investigate} />
        </section>}
        <WorkspaceEditor job={job} workspace={data} visible={view === "workspace"} onSaved={setData} />
        {(view === "reports" || view === "coverage") && <WorkspaceReports reports={reports} coverage={view === "coverage"} />}
      </>}
    </div>
  );
}

function WorkspaceEditor({ job, workspace, visible, onSaved }: {
  job: Job; workspace: Workspace; visible: boolean; onSaved: (value: Workspace) => void;
}) {
  const navigate = useNavigate();
  const [draft, setDraft] = useState<{ revision: string; changes: Partial<WorkspaceSettings> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  // Keep drafts across job views. A refresh must never silently rebase edits onto someone else's revision.
  if (!visible) return null;
  const edits = draft?.changes;
  const enabled = edits?.enabled ?? workspace.enabled;
  const projectMemory = edits?.projectMemory ?? workspace.projectMemory;
  const change = (changes: Partial<WorkspaceSettings>) => {
    setMessage("");
    setDraft({ revision: draft?.revision ?? workspace.revision, changes: { ...draft?.changes, ...changes } });
  };
  const perform = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setMessage("");
    try {
      await task();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!draft || !window.confirm(`Save workspace changes for “${job.name}”? Future runs will use the saved settings.`)) return;
    const changes = { ...draft.changes };
    if (changes.projectSections) changes.projectSections = changes.projectSections.map((s) => s.trim()).filter(Boolean);
    onSaved(await api.saveWorkspace(job.id, draft.revision, changes));
    setDraft(null);
    setMessage("Workspace saved.");
  };
  const run = async () => {
    if (!window.confirm(`Start “${job.name}” now without job memory for this run? This is a manual run.${job.autoRelease ? " Eligible changes release automatically." : ""}`)) return;
    const result = await api.runWithoutMemory(job.id);
    navigate(`/runs/${result.id}`);
  };
  const download = async () => {
    if (!window.confirm("Download the saved workspace, including private notes, report summaries and findings? Keep the JSON file private.")) return;
    const url = URL.createObjectURL(await api.exportWorkspace(job.id));
    const link = document.createElement("a");
    link.href = url;
    link.download = `job-${job.id}-workspace.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const archive = async () => {
    if (!window.confirm(`Archive “${job.name}”? This pauses the job, disables its webhook and stops future runs. Clone it to resume.`)) return;
    onSaved(await api.archiveWorkspace(job.id, workspace.revision));
    setMessage("Workspace archived.");
  };
  const clone = async () => {
    if (!window.confirm(`Clone “${job.name}” as a new job named “${name.trim()}”?`)) return;
    const result = await api.cloneWorkspace(job.id, workspace.revision, name.trim());
    navigate(`/jobs/${result.id}`);
  };
  const stale = draft && draft.revision !== workspace.revision;
  return (
    <fieldset disabled={busy} className="grid min-w-0 max-w-[760px] gap-5 text-[13px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="section-heading">{workspace.archived ? "Archived workspace" : "Job workspace"}</h2>
        {!workspace.archived && workspace.enabled && workspace.memory && <button type="button" className="btn btn-ghost" disabled={!!draft} onClick={() => void perform(run)}>Run once without memory</button>}
      </div>
      <fieldset disabled={workspace.archived} className="grid min-w-0 gap-3">
      <div className="grid gap-3 border-y border-steel/40 py-4">
        <div className="flex items-center justify-between gap-4">
          <span>Use this workspace on future runs</span>
          <Switch label="Enable workspace" checked={enabled} onChange={(enabled) => change({ enabled })} />
        </div>
        {enabled && <>
          <div className="flex items-center justify-between gap-4">
            <span>Use job memory across runs</span>
            <Switch label="Use job memory" checked={edits?.memory ?? workspace.memory} onChange={(memory) => change({ memory })} />
          </div>
          <Field label="Project memory access">
            {(p) => <select {...p} className="field" value={projectMemory} onChange={(e) => change({ projectMemory: e.target.value as Workspace["projectMemory"] })}>
              <option value="none">No access</option>
              <option value="read">Read only</option>
              <option value="sections">Read selected sections only</option>
            </select>}
          </Field>
          {projectMemory === "sections" && <Field label="Section headings" hint="One exact heading per line, without the ## prefix.">
            {(p) => <textarea {...p} className="field" value={(edits?.projectSections ?? workspace.projectSections).join("\n")} onChange={(e) => change({ projectSections: e.target.value.split("\n") })} />}
          </Field>}
        </>}
      </div>
      <Field label="Specification" hint="Describe the scope and expected results for this job’s runs.">
        {(p) => <textarea {...p} className="field min-h-28 resize-y leading-relaxed" value={edits?.specification ?? workspace.specification} onChange={(e) => change({ specification: e.target.value })} />}
      </Field>
      <details>
        <summary className="cursor-pointer py-2 font-semibold hover:text-amber">Job memory · read only</summary>
        <pre className="mt-1 max-h-72 overflow-auto rounded-md bg-abyss/70 p-3 text-xs wrap-anywhere whitespace-pre-wrap">{workspace.memoryText || "No job memory recorded yet."}</pre>
      </details>
      <PrivateNotepad>{() => <Field label="Private notepad" hint="For you. Not included in agent prompts.">
        {(p) => <textarea {...p} rows={5} className="field resize-y" value={edits?.notepad ?? workspace.notepad} onChange={(e) => change({ notepad: e.target.value })} />}
      </Field>}</PrivateNotepad>
      {draft && <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-primary" disabled={!!stale} onClick={() => void perform(save)}>Save workspace</button>
        <button type="button" className="btn btn-ghost" onClick={() => { setDraft(null); setError(null); }}>Discard changes</button>
        {stale && <p role="alert" className="text-amber">The workspace changed. Copy your edits before discarding them to see the new version.</p>}
      </div>}
      </fieldset>
      {message && <p role="status" className="text-green">{message}</p>}
      <ErrorNote error={error} />
      <details className="border-t border-steel/40 pt-3">
        <summary className="cursor-pointer py-2 font-semibold hover:text-amber">Export, clone or archive</summary>
        <div className="mt-2 grid gap-4">
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-ghost" onClick={() => void perform(download)}>Export saved workspace</button>
            {!workspace.archived && workspace.configured !== false && <button type="button" className="btn btn-ghost" disabled={!!draft} onClick={() => void perform(archive)}>Archive workspace</button>}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Field label="New job name">{(p) => <input {...p} className="field" value={name} onChange={(e) => setName(e.target.value)} />}</Field>
            <button type="button" className="btn btn-ghost" disabled={!!draft || !name.trim()} onClick={() => void perform(clone)}>Clone job</button>
          </div>
        </div>
      </details>
    </fieldset>
  );
}

/** Keep the text out of the DOM until opened, and close again when leaving Workspace. */
function PrivateNotepad({ children }: { children: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" className="py-2 font-semibold hover:text-amber" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide private notepad" : "Open private notepad"}
      </button>
      {open && children()}
    </div>
  );
}
