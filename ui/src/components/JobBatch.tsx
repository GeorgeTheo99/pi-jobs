import { Download, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { MAX_JOB_FILE, readJobFile, type JobOperation } from "../../../src/job-file";
import { api, type BulkResult, type Job } from "@/lib/api";
import { AgentSelect } from "./AgentSelect";
import { Modal } from "./Modal";
import { ErrorNote } from "./ui";

const labels = {
  import: "Import", edit: "Edit", pause: "Pause", resume: "Resume",
  run: "Run", archive: "Archive", delete: "Delete", move: "Move",
};
export type BatchAction = keyof typeof labels;

export function ExportJobs({ ids, onError }: { ids?: number[]; onError: (message: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  async function download() {
    setBusy(true);
    onError(null);
    try {
      const bundle = await api.exportJobs(ids);
      const file = new Blob([JSON.stringify(bundle, null, 2) + "\n"], { type: "application/json" });
      const link = document.createElement("a");
      link.download = "pi-jobs.json";
      link.href = URL.createObjectURL(file);
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
    onClick={() => void download()} title="Definitions include commands and instructions. Keep the file private.">
    <Download aria-hidden className="size-3.5" />{busy ? "Exporting…" : ids ? "Export" : "Export all"}
  </button>;
}

const editFields = {
  agent: "Agent or model", schedule: "Schedule", timeoutMinutes: "Timeout (minutes)",
  approveRuns: "Require approval to start", autoRelease: "Release automatically",
  catchUp: "Catch up missed schedules", retries: "Retries",
};
type EditKey = keyof typeof editFields;

function fieldName(key: string) {
  const names: Record<string, string> = { ...editFields, folder: "Folder", enabled: "Enabled", webhookEnabled: "Webhook",
    repoPath: "Repository", prompt: "Instructions", baseRef: "Base branch" };
  return names[key] ?? (key.charAt(0).toUpperCase() + key.slice(1).replace(/[A-Z]/g, (letter) => " " + letter.toLowerCase()));
}

function display(value: unknown) {
  if (value == null || value === "") return "Not set";
  if (typeof value === "boolean") return value ? "On" : "Off";
  return typeof value === "object" ? JSON.stringify(value, null, 2) : String(value);
}

function Results({ result }: { result: BulkResult }) {
  const counts = new Map<string, number>();
  const status = { create: "new", update: "changed", error: "blocked", skip: "skipped", delete: "to delete", archive: "to archive", run: "to run" };
  for (const row of result.rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  return <>
    <p role="status" className="font-semibold">
      {result.applied ? "Changes saved. Check any errors before retrying." :
        [...counts].map(([key, count]) => `${count} ${status[key as keyof typeof status]}`).join(" · ")}
    </p>
    <ul className="grid max-h-[48dvh] divide-y divide-steel/40 overflow-auto border-y border-steel/40" aria-label="Job changes">
      {result.rows.map((row, i) => <li key={i} className="grid min-w-0 gap-1 py-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <strong className="break-all">{row.name || `Job ${i + 1}`} {row.id && <span className="text-fog">#{row.id}</span>}</strong>
          <span className="text-xs font-semibold text-fog capitalize">{row.status}</span>
        </div>
        {row.error && <p className="break-words text-red">{row.error}</p>}
        {row.warning && <p className="text-amber">{row.warning}</p>}
        {row.runId && <Link className="underline" to={`/runs/${row.runId}`}>View run #{row.runId}</Link>}
        {Object.keys(row.changes).length > 0 && <details open={row.status === "update"}>
          <summary className="cursor-pointer text-fog">{row.status === "create" ? "Job definition" : "Changes"}</summary>
          <dl className="mt-2 grid gap-2 text-xs">
            {Object.entries(row.changes).map(([key, change]) => <div key={key} className="grid gap-1 sm:grid-cols-[10rem_1fr]">
              <dt className="font-semibold text-fog">{fieldName(key)}</dt>
              <dd className="min-w-0 font-mono wrap-anywhere whitespace-pre-wrap">
                {row.status !== "create" && <><del className="text-fog">{display(change.before)}</del>{" → "}</>}
                {display(change.after)}
              </dd>
            </div>)}
          </dl>
        </details>}
      </li>)}
    </ul>
  </>;
}

/** Snapshot the selected jobs when the action opens, then bind apply to exactly what the server reviewed. */
export function JobBatch({ action, jobs, folders, onDone, onClose }: {
  action: BatchAction;
  jobs: Job[];
  folders: string[];
  onDone: (message: string) => void;
  onClose: () => void;
}) {
  const [source, setSource] = useState("");
  const [existing, setExisting] = useState(false);
  const [folder, setFolder] = useState("");
  const [changes, setChanges] = useState<Partial<Record<EditKey, string | number | boolean | null>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<{ operation: JobOperation; result: BulkResult } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const importing = action === "import";
  const title = importing ? "Import jobs" : `${labels[action]} ${jobs.length} job${jobs.length === 1 ? "" : "s"}`;
  const rows = review?.result.rows ?? [];
  const count = rows.filter((r) => r.status !== "skip" && r.status !== "error").length;
  const blocked = rows.some((r) => r.status === "error");
  const finished = review?.result.applied === true;

  async function loadFile(file?: File) {
    if (!file || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (file.size > MAX_JOB_FILE) throw new Error("Use a file smaller than 8 MiB.");
      setSource(await file.text());
    } catch (err) {
      setSource("");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      if (picker.current) picker.current.value = "";
    }
  }

  async function operation(): Promise<JobOperation> {
    const jobIds = jobs.map((j) => j.id);
    if (action === "import") return readJobFile(source, { updateExisting: existing });
    if (action === "edit") return { action, jobIds, changes };
    if (action === "move") return { action: "edit", jobIds, changes: { folder: folder.trim() || null } };
    if (action === "pause" || action === "resume") return { action: "edit", jobIds, changes: { enabled: action === "resume" } };
    return { action, jobIds };
  }

  async function submit() {
    if (busy || finished || (review && (blocked || count === 0 || (action === "delete" && !confirmed)))) return;
    setBusy(true);
    setError(null);
    try {
      const op = review?.operation ?? await operation();
      const result = await api.bulkJobs(op, review?.result.revision);
      if (!result.revision || !result.rows.length) throw new Error("No review received. Reload and try again.");
      if (review && result.applied && !result.rows.some((r) => r.status === "error")) {
        const past = { import: "Imported", edit: "Updated", move: "Moved", run: "Queued", pause: "Paused", resume: "Resumed", archive: "Archived", delete: "Deleted" };
        const skipped = result.rows.length - count;
        onDone(`${past[action]} ${count} job${count === 1 ? "" : "s"}.${skipped ? ` ${skipped} skipped.` : ""}`);
      } else {
        setReview({ operation: op, result });
        setConfirmed(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setConfirmed(false);
      if (review) setReview(null);
    } finally {
      setBusy(false);
    }
  }

  const update = (key: EditKey, value: string | number | boolean | null) => setChanges({ ...changes, [key]: value });
  return <Modal title={review ? finished ? "Results" : "Review changes" : title} busy={busy} onClose={onClose}>
    <form className="grid min-w-0 grid-cols-1 gap-4 p-4 text-sm" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      {review ? <>
        <Results result={review.result} />
        {blocked && !finished && <p className="text-red">Nothing was applied. Resolve the blocked jobs and review again.</p>}
        {!blocked && action === "delete" && <label className="check-line">
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          Permanently delete these jobs and their history
        </label>}
      </> : <>
        {!importing && <p className="line-clamp-3 text-fog">{jobs.map((j) => j.name).join(", ")}</p>}
        {importing && <>
          <label className="grid cursor-pointer justify-items-center gap-2 rounded-lg border border-dashed border-steel p-5 hover:bg-inkwell focus-within:outline-2 focus-within:outline-amber"
            onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void loadFile(e.dataTransfer.files[0]); }}>
            <Upload aria-hidden className="size-5 text-amber" />
            Drop a JSON or YAML file or choose a file
            <input ref={picker} className="sr-only" type="file" accept=".yaml,.yml,.json" disabled={busy} onChange={(e) => void loadFile(e.target.files?.[0])} />
          </label>
          <label className="grid gap-1.5">Job definitions
            <textarea className="field min-h-36 resize-y font-mono text-xs" spellCheck={false} value={source} disabled={busy}
              placeholder="Paste a jobs list or an exported file" onChange={(e) => setSource(e.target.value)} />
          </label>
          <label className="check-line"><input type="checkbox" checked={existing} disabled={busy} onChange={(e) => setExisting(e.target.checked)} />
            Update jobs with the same name and repository
          </label>
          <p className="text-fog">New jobs start paused. Existing jobs keep their current state. Review commands and instructions before trusting a file.</p>
        </>}
        {action === "move" && <label className="grid gap-1.5">Destination folder
          <input className="field" list="batch-folders" placeholder="Leave blank to remove from folders" value={folder} onChange={(e) => setFolder(e.target.value)} />
          <datalist id="batch-folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
        </label>}
        {action === "edit" && <fieldset disabled={busy} className="grid gap-2">
          <legend className="mb-2 text-fog">Only checked settings will change.</legend>
          {(Object.keys(editFields) as EditKey[]).map((key) => {
            const value = changes[key];
            const label = editFields[key];
            const isNumber = key === "timeoutMinutes" || key === "retries";
            return <div key={key} className="grid items-center gap-2 sm:grid-cols-2">
              <label className="check-line"><input type="checkbox" checked={value !== undefined}
                onChange={(e) => {
                  if (!e.target.checked) { const next = { ...changes }; delete next[key]; setChanges(next); }
                  else update(key, key === "agent" ? null : key === "schedule" || isNumber ? "" : key === "approveRuns");
                }} />{label}</label>
              {value !== undefined && (key === "agent"
                ? <AgentSelect value={typeof value === "string" ? value : null} ariaLabel={label} defaultLabel="Server default" onChange={(v) => update(key, v)} />
                : isNumber || key === "schedule"
                  ? <input aria-label={label} type={isNumber ? "number" : "text"} className="field" required={isNumber}
                      min={key === "timeoutMinutes" ? 1 : 0} value={String(value ?? "")} placeholder={isNumber ? "" : "Cron or blank to clear"}
                      onChange={(e) => update(key, isNumber && e.target.value ? Number(e.target.value) : e.target.value)} />
                  : <select aria-label={label} className="field" value={String(value)} onChange={(e) => update(key, e.target.value === "true")}>
                      <option value="true">On</option><option value="false">Off</option>
                    </select>)}
            </div>;
          })}
        </fieldset>}
        {action === "pause" && <p>Future triggers stop. Running jobs finish; pending approvals stay on hold.</p>}
        {action === "resume" && <p>Schedules, watches and webhooks resume. Missed schedules may run once.</p>}
        {action === "run" && <p>Manual runs can bypass start approval. Jobs that need a payload or a watch must run separately.</p>}
        {action === "archive" && <p>Archiving stops triggers and keeps history. Clone the archived job to run it again.</p>}
        {action === "delete" && <p className="text-red">Deletion is permanent. Archive instead to keep history.</p>}
      </>}
      <ErrorNote error={error} />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button className="btn btn-ghost" type="button" onClick={onClose} disabled={busy}>{finished ? "Done" : "Cancel"}</button>
        {review && !finished && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => { setReview(null); setConfirmed(false); }}>Back</button>}
        {!finished && <button type="submit" className={`btn ${action === "delete" && review ? "btn-danger" : "btn-primary"}`}
          disabled={busy || (review ? blocked || count === 0 || (action === "delete" && !confirmed)
            : (importing && !source.trim()) || (action === "edit" && !Object.keys(changes).length))}>
          {busy ? "Working…" : review ? `${action === "edit" ? "Update" : labels[action]} ${count} job${count === 1 ? "" : "s"}` : "Review changes"}
        </button>}
      </div>
    </form>
  </Modal>;
}
