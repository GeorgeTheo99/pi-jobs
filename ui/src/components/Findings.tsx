import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, type Finding, type FindingAction, type Job } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";
import { Evidence } from "./Evidence";
import { ErrorNote, Field } from "./ui";

const decisions: Record<FindingAction, string> = {
  prepare: "Prepare a task for approval", defer: "Defer", expected: "Mark as expected", physical: "Needs a physical check", dismiss: "Dismiss",
  merge: "Merge into another finding", link: "Link a work item", reopen: "Reopen",
};

/** The server caps a task description at this. */
const MAX_TASK = 2000;

/** Jobs that can take on a finding: work waits for approval, stays local, and is released by hand. */
const canImplement = (job: Job, finding: Finding) =>
  job.kind === "agent" && job.id !== finding.jobId && job.enabled && job.approveRuns && !job.autoRelease && !job.pushBranch;

function JobSelect({ finding, value, onChange }: { finding: Finding; value: string; onChange: (value: string) => void }) {
  const { data, error } = usePoll(api.jobs, null);
  const jobs = data?.filter((job) => canImplement(job, finding));
  return <>
    <Field label="Job" hint={jobs?.length === 0 ? "No enabled agent job has approval, no branch push and manual release." : undefined}>
      {(p) => <select {...p} className="field" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a job</option>
        {jobs?.map((job) => <option key={job.id} value={job.id}>{job.name}</option>)}
      </select>}
    </Field>
    <ErrorNote error={error} />
  </>;
}

function Decision({ finding, findings, refresh }: { finding: Finding; findings: Finding[]; refresh: () => Promise<unknown> }) {
  const [action, setAction] = useState<FindingAction | "">("");
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const targeted = action === "link" || action === "merge" || action === "prepare";
  const save = async () => {
    if (!action || saving || !reason.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const targetId = targeted ? Number(target) : undefined;
      if (action === "link" && targetId) {
        const item = await api.item(targetId);
        if (item.id !== targetId) throw new Error(`Use the item number (#${item.id}), not a later run number.`);
        const job = await api.job(item.jobId);
        if (job.autoRelease) throw new Error("Choose a work item that requires manual release.");
        if (!window.confirm(`Link finding #${finding.id} to item #${item.id} in “${job.name}”? This will not start work or approve a release.`)) return;
      }
      if (action === "prepare" && targetId) {
        const job = await api.job(targetId);
        if (!canImplement(job, finding)) {
          throw new Error("Choose a separate enabled agent job with approval, no branch push and manual release.");
        }
        if (!window.confirm(`Send only finding #${finding.id} and your task description to “${job.name}” (${job.repoPath})? Work will wait for approval.`)) return;
        await api.prepareFinding(finding, reason.trim(), job);
      } else {
        await api.decideFinding(finding, action, reason.trim(), targetId);
      }
      setAction("");
      setReason("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <fieldset disabled={saving} className="grid min-w-0 max-w-xl gap-3">
      <select className="field" aria-label={`Decision for finding #${finding.id}`} value={action}
        onChange={(e) => {
          const next = e.target.value as FindingAction | "";
          // The finding is the draft of its own task; a reason for another decision isn't.
          if (next === "prepare") setReason(`${finding.title}\n\n${finding.detail}`.trim().slice(0, MAX_TASK));
          else if (action === "prepare") setReason("");
          setAction(next);
          setTarget("");
          setError(null);
        }}>
        <option value="">Choose a decision…</option>
        {Object.entries(decisions).map(([key, label]) => (key === "reopen" && finding.status === "open") || (key === "prepare" && (finding.status !== "open" || finding.itemId)) ? null : <option key={key} value={key}>{label}</option>)}
      </select>
      {action === "merge" && <Field label="Keep this finding">
        {(p) => <select {...p} className="field" value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">Choose another finding in this job</option>
          {findings.filter((f) => f.jobId === finding.jobId && f.id !== finding.id && f.status === "open")
            .map((f) => <option key={f.id} value={f.id}>#{f.id} · {f.title}</option>)}
        </select>}
      </Field>}
      {action === "prepare" && <JobSelect finding={finding} value={target} onChange={setTarget} />}
      {action === "link" && <Field label="Work item number" hint="Use an existing item with manual release. Linking does not start or approve work.">
        {(p) => <input {...p} className="field" type="number" min={1} value={target} onChange={(e) => setTarget(e.target.value)} />}
      </Field>}
      {action && <>
        {action === "prepare"
          ? <Field label="Task description" hint="Only this text is sent, not the evidence.">
              {(p) => <textarea {...p} className="field resize-y" rows={8} maxLength={MAX_TASK} value={reason} onChange={(e) => setReason(e.target.value)} />}
            </Field>
          : <Field label="Reason">{(p) => <input {...p} className="field" value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>}
        <button type="button" className="btn btn-primary justify-self-start" disabled={!reason.trim() || (targeted && (!Number.isSafeInteger(Number(target)) || Number(target) < 1))}
          onClick={() => void save()}>{saving ? "Saving…" : decisions[action]}</button>
      </>}
      <ErrorNote error={error} />
    </fieldset>
  );
}

export function Findings({ findings, jobs, refresh, investigate }: {
  findings: Finding[];
  jobs?: Map<number, Job>;
  refresh: () => Promise<unknown>;
  investigate: (finding: Finding) => void;
}) {
  const [expanded, setExpanded] = useState<number | null>(null);
  const [limit, setLimit] = useState(6);
  return (
    <ul aria-label="Findings" className="grid min-w-0 divide-y divide-steel/40 rounded-[12px] border border-steel/40 bg-inkwell/40 text-[13px]">
      {findings.slice(0, limit).map((f) => (
        <li key={f.id} className="min-w-0 wrap-anywhere">
          <button type="button" className="relative flex min-h-11 w-full flex-wrap items-center gap-x-3 gap-y-1 py-3 pr-10 pl-4 text-left hover:bg-channel/50"
            aria-expanded={expanded === f.id} onClick={() => setExpanded(expanded === f.id ? null : f.id)}>
            <ChevronDown aria-hidden className={`absolute right-3 size-4 text-fog ${expanded === f.id ? "rotate-180" : ""}`} />
            <span className={`font-semibold ${f.status === "open" ? "text-amber" : "text-bone/80"}`}>Finding #{f.id} · {f.status}</span>
            <span className="min-w-0 flex-[1_1_18rem] text-[14px] font-semibold">{f.title}</span>
            <span className="text-bone/75">{jobs && `${jobs.get(f.jobId)?.name ?? `Job #${f.jobId}`} · `}Seen {f.count}× · #{f.lastRunId}</span>
          </button>
          {expanded === f.id && <div className="grid min-w-0 gap-3 px-4 pt-1 pb-4">
            <p className="max-w-[72ch] whitespace-pre-wrap">{f.detail}</p>
            <p className="text-xs text-bone/75"><code>{f.key}</code> · First seen in #{f.firstRunId}</p>
            {f.reason && <p>Decision: {f.reason}</p>}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 font-semibold text-amber">
              <Link className="hover:underline" to={`/jobs/${f.jobId}?view=reports&run=${f.lastRunId}`}>Report #{f.lastRunId}</Link>
              {f.itemId && <Link className="hover:underline" to={`/runs/${f.itemId}`}>Work item #{f.itemId}</Link>}
              <button type="button" className="btn btn-ghost text-bone" onClick={() => investigate(f)}>Investigate in chat</button>
            </div>
            <Evidence jobId={f.jobId} runId={f.lastRunId} files={f.evidence} />
            <Decision key={`${f.status}:${f.lastRunId}`} finding={f} findings={findings} refresh={refresh} />
          </div>}
        </li>
      ))}
      {limit < findings.length && <li>
        <button type="button" className="min-h-11 px-4 font-semibold text-bone/80 hover:text-amber" onClick={() => setLimit(limit + 25)}>
          Show {Math.min(25, findings.length - limit)} more findings
        </button>
      </li>}
    </ul>
  );
}
