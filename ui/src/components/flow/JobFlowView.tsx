import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { flowGuide, parseFlowReport, type JobFlow } from "../../../../shared/job-flow";
import { flowUsage, type FlowHistory } from "../../../../shared/flow-usage";
import { api, isActive, type Job, type Run } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";
import { ErrorNote, Skeleton, StatusPill } from "../ui";
import { FlowDetails } from "./FlowDetails";

type AddPath = (from: string, to: string) => void;

function RecordedFlow({ job, run, add }: { job: Job; run: Run; add?: AddPath }) {
  const flow = run.flowSnapshot;
  if (run.jobId !== job.id) return <ErrorNote error="This run belongs to another job." />;
  const report = parseFlowReport(run.structuredResult?.flowReport, flow ?? null);
  const current = JSON.stringify(flow) === JSON.stringify(job.flow);
  return <>
    <div className="flex flex-wrap items-center gap-2.5 border-y border-steel/40 py-3 text-[13px]">
      <span className="font-semibold">Recorded by pi-jobs</span>
      <StatusPill run={run} />
      {run.checkStatus && <span>Checks {run.checkStatus}</span>}
      <Link className="ml-auto font-semibold text-amber hover:underline" to={`/runs/${run.id}`}>Open run #{run.id}</Link>
    </div>
    {!flow ? <p className="text-sm text-fog">No flow was recorded for this run.</p> : <>
      {!current && <p className="text-[13px] text-fog">Showing the earlier flow used by this run.</p>}
      {!report && <p role="status" className="text-sm text-fog">{isActive(run.status) ? "No path reported yet." : "No path reported."} Showing intended steps only.</p>}
      <FlowDetails flow={flow} usage={report ? flowUsage(flow, [report]) : undefined} report={report ?? undefined} onAddPath={current ? add : undefined} />
    </>}
  </>;
}

function Aggregate({ history, add }: { history: FlowHistory; add?: AddPath }) {
  const { usage, flow, sampled } = history;
  if (!usage || !flow) return <p className="text-sm text-fog">This job has no current flow.</p>;
  const current = history.runs.filter((r) => r.current && (r.status === "succeeded" || r.status === "failed"));
  const missing = current.filter((r) => !r.reported).length;
  return <>
    <p className="text-sm text-fog">
      <strong className="text-bone">{usage.reported} reported {usage.reported === 1 ? "path" : "paths"}</strong> from {current.length} finished {current.length === 1 ? "run" : "runs"} with this flow, among the last {sampled} {sampled === 1 ? "run" : "runs"}.
      {!!missing && ` ${missing} finished without a report.`}
      {!!usage.reported && ` ${usage.revisited} revisited a step. ${usage.departed} took a different path.`}
    </p>
    {!!usage.reported && <FlowDetails flow={flow} usage={usage} onAddPath={add} />}
  </>;
}

function JobRules({ job }: { job: Job }) {
  const rules = [
    job.proposeBeforeApproval && "Read-only proposal",
    job.approveRuns && "Approve triggered work",
    job.setupCommand && "Setup",
    "Agent",
    job.checkCommand && "Run checks",
    job.pushBranch && "Push the result branch",
    job.releaseInstructions && (job.autoRelease ? "Auto-release eligible changes" : "Approve release"),
    job.releaseInstructions && job.verifyCommand && "Verify release",
  ].filter(Boolean);
  return <details className="border-t border-steel/40 pt-3 text-[13px]">
    <summary className="cursor-pointer py-2 font-semibold hover:text-amber">Instructions and job rules</summary>
    <div className="grid gap-3 leading-relaxed wrap-anywhere">
      <p className="whitespace-pre-wrap">{job.prompt}</p>
      {job.flow && <p className="whitespace-pre-wrap text-fog">{flowGuide(job.flow)}</p>}
      <p><strong>Managed by pi-jobs:</strong> {rules.join(" → ")}</p>
    </div>
  </details>;
}

export function JobFlowView({ job, edit }: { job: Job; edit: (selected?: string, draft?: JobFlow) => void }) {
  const [selected, select] = useState<string>();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const requested = Number(params.get("run"));
  const runId = Number.isSafeInteger(requested) && requested > 0 ? requested : 0;
  const mode = runId > 0 ? "actual" : job.flow && params.get("mode") === "aggregate" ? "aggregate" : "intended";
  const history = usePoll(() => api.jobFlow(job.id), 15000, [job.id, job.updatedAt]);
  const current = usePoll(() => runId > 0 ? api.run(runId) : Promise.resolve(null),
    (r) => runId && (!r || isActive(r.status)) ? 4000 : null, [runId]);
  const runs = history.data?.runs ?? [];
  const canEdit = !job.archived;
  const add: AddPath | undefined = !canEdit || !job.flow ? undefined : (from, to) => {
    // The owner supplies conditions. A reported note never becomes an instruction.
    const steps = job.flow!.steps.map((s) => s.id !== from ? s : { ...s, next: [...s.next, { to, when: "" }] });
    edit(from, { steps });
  };
  return (
    <section aria-label="Job flow" className="grid min-w-0 max-w-[960px] gap-4">
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <label className="min-w-0 flex-1 text-sm font-semibold sm:max-w-[18rem]">
          <span className="sr-only">Flow view</span>
          <select className="field max-w-full" value={mode === "actual" ? String(runId) : mode}
            onChange={(e) => navigate(`?view=flow${e.target.value === "intended" ? "" : e.target.value === "aggregate" ? "&mode=aggregate" : `&run=${e.target.value}`}`)}>
            <option value="intended">Intended flow</option>
            {job.flow && <option value="aggregate">Aggregate</option>}
            {runId > 0 && !runs.some((r) => r.id === runId) && <option value={runId}>Run #{runId}</option>}
            {runs.length > 0 && <optgroup label="Actual runs">
              {runs.map((r) => <option key={r.id} value={r.id}>Run #{r.id} · {r.status.replaceAll("_", " ")}{!r.current ? " · earlier flow" : ""}</option>)}
            </optgroup>}
          </select>
        </label>
        {canEdit && mode === "intended" && <button type="button" className="btn btn-ghost ml-auto" onClick={() => edit(selected)}>{job.flow ? "Edit flow" : "Create flow"}</button>}
      </div>
      <ErrorNote error={history.error ?? (runId ? current.error : null)} />
      {mode === "intended" && <>
        {job.flow ? <FlowDetails flow={job.flow} onSelect={select} /> : <p className="max-w-[60ch] text-sm leading-relaxed text-fog">
          This job uses its written instructions only. A flow can suggest steps, branches and loops without changing checks or approvals.
        </p>}
        <JobRules job={job} />
      </>}
      {mode === "aggregate" && (history.data ? <Aggregate history={history.data} add={JSON.stringify(history.data.flow) === JSON.stringify(job.flow) ? add : undefined} /> : !history.error && <Skeleton />)}
      {mode === "actual" && (current.data?.id === runId ? <RecordedFlow key={runId} job={job} run={current.data} add={add} /> : !current.error && <Skeleton />)}
    </section>
  );
}
