import { ArrowRight } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { flowGuide, parseFlowReport, type JobFlow } from "../../../../shared/job-flow";
import type { FlowHistory } from "../../../../shared/flow-usage";
import { api, isActive, type Job, type Run } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";
import { dateTime } from "@/lib/format";
import { ErrorNote, Skeleton, StatusPill } from "../ui";
import { FlowDetails } from "./FlowDetails";
import type { AddPath } from "./FlowChart";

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
      <FlowDetails flow={flow} report={report ?? undefined} onAddPath={current ? add : undefined} />
    </>}
  </>;
}

function Aggregate({ history, add }: { history: FlowHistory; add?: AddPath }) {
  const { usage, flow, sampled } = history;
  if (!usage || !flow) return <p className="text-sm text-fog">This job has no current flow.</p>;
  const current = history.runs.filter((r) => r.current && (r.status === "succeeded" || r.status === "failed"));
  const missing = current.filter((r) => !r.reported).length;
  if (!current.length) return <p className="text-sm text-fog">No recent successful or failed runs used this guide.</p>;
  return <>
    <div className="grid gap-1 text-sm">
      <p><strong>{usage.reported} reported {usage.reported === 1 ? "path" : "paths"}</strong> from {current.length} finished {current.length === 1 ? "run" : "runs"} using this guide.
        {!!missing && ` ${missing} finished without a report.`}
      </p>
      {!!usage.reported && <p className="text-fog">{usage.departed ? `${usage.departed} departed from the guide.` : "No detours reported."} {usage.revisited > 0 && `${usage.revisited} revisited a step.`}</p>}
      <details className="text-[13px] text-fog">
        <summary className="cursor-pointer py-1 hover:text-bone">How counts work</summary>
        <p className="max-w-[70ch]">Only successful and failed runs using this guide count, from the last {sampled} {sampled === 1 ? "run" : "runs"}. Each percentage is the share of visits that took that path, including repeat visits. Some visits end without a next step.</p>
      </details>
    </div>
    {!!usage.reported && <FlowDetails flow={flow} usage={usage} onAddPath={add} />}
  </>;
}

/** These are configured stages for triggered work, not a claim about a particular run. */
function JobRules({ job }: { job: Job }) {
  const triggers = [
    job.watchCommand ? "Watch item" : job.schedule && "Schedule",
    job.webhookToken && "Webhook",
    job.feedback && "Feedback",
  ].filter(Boolean);
  const gated = triggers.length > 0 && job.approveRuns;
  const rules = [
    triggers.join(" or ") || "Manual start",
    gated && job.proposeBeforeApproval && "Read-only proposal",
    gated && (job.profile?.permissions?.approve ? "Run approval" : "Your approval"),
    job.setupCommand && "Setup",
    "Agent work",
    job.checkCommand && "Checks",
    job.pushBranch && "Push branch",
    job.releaseInstructions ? job.autoRelease ? "Auto-release eligible changes" : "Release approval" : "Branch review",
    job.releaseInstructions && job.verifyCommand && "Verification",
  ].filter(Boolean);
  return <div className="grid min-w-0 gap-2 border-y border-steel/40 py-4">
    <h3 className="text-sm font-semibold">Job settings{!job.enabled && (job.archived ? " · Archived" : " · Paused")}</h3>
    <ol className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[13px]">
      {rules.map((rule, index) => <li key={index} className="flex items-center gap-2.5">
        {index > 0 && <ArrowRight aria-hidden className="size-3.5 shrink-0 text-fog" />}
        {rule}
      </li>)}
    </ol>
    <details className="text-sm" open={!job.flow || undefined}>
      <summary className="cursor-pointer py-2 font-semibold hover:text-amber">Written instructions</summary>
      <div className="grid max-w-[72ch] gap-3 leading-relaxed wrap-anywhere">
        <p className="whitespace-pre-wrap">{job.prompt}</p>
        {job.flow && <p className="whitespace-pre-wrap text-fog">{flowGuide(job.flow)}</p>}
      </div>
    </details>
  </div>;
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
  const latestRun = runs[0]?.id;
  const add: AddPath | undefined = !canEdit || !job.flow ? undefined : (from, to) => {
    // The owner supplies conditions. A reported note never becomes an instruction.
    const steps = job.flow!.steps.map((s) => s.id !== from ? s : { ...s, next: [...s.next, { to, when: "" }] });
    edit(from, { steps });
  };
  return (
    <section aria-label="Job flow" className="grid min-w-0 max-w-[960px] gap-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        {job.flow || runId || latestRun ? <div className="segmented" role="group" aria-label="Flow view">
          <button type="button" className="min-h-9" aria-pressed={mode === "intended"} onClick={() => navigate("?view=flow")}>Guide</button>
          {(latestRun || runId > 0) && <button type="button" className="min-h-9" aria-pressed={mode === "actual"}
            onClick={() => navigate(`?view=flow&run=${runId || latestRun}`)}>Single run</button>}
          {job.flow && <button type="button" className="min-h-9" aria-pressed={mode === "aggregate"} onClick={() => navigate("?view=flow&mode=aggregate")}>Run patterns</button>}
        </div> : <h2 className="section-heading">Agent guide</h2>}
        {mode === "actual" && <select className="field w-full max-w-full sm:w-auto" aria-label="Run to inspect" value={runId}
          onChange={e => navigate(`?view=flow&run=${e.target.value}`)}>
          {!runs.some(r => r.id === runId) && <option value={runId}>Run #{runId}</option>}
          {runs.map(r => <option key={r.id} value={r.id}>Run #{r.id} · {r.status.replaceAll("_", " ")}{!r.current ? " · earlier flow" : ""}{!r.reported ? " · no path" : ""}{r.finishedAt ? ` · ${dateTime(r.finishedAt)}` : ""}</option>)}
        </select>}
        {canEdit && mode === "intended" && <button type="button" className="btn btn-ghost" onClick={() => edit(selected)}>{job.flow ? "Edit flow" : "Create flow"}</button>}
      </div>
      <ErrorNote error={history.error ?? (runId ? current.error : null)} />
      {mode === "intended" && <>
        {job.flow ? <>
          <p className="text-sm text-fog">The agent can adapt these steps. Job checks and approvals still apply.</p>
          <FlowDetails flow={job.flow} onSelect={select} />
        </> : <p className="max-w-[60ch] text-sm leading-relaxed text-fog">
          This job uses written instructions only. An optional flow can suggest steps and retries without changing checks or approvals.
        </p>}
        <JobRules job={job} />
      </>}
      {mode === "aggregate" && (history.data ? <Aggregate history={history.data} add={JSON.stringify(history.data.flow) === JSON.stringify(job.flow) ? add : undefined} /> : !history.error && <Skeleton />)}
      {mode === "actual" && (current.data?.id === runId ? <RecordedFlow key={runId} job={job} run={current.data} add={add} /> : !current.error && <Skeleton />)}
    </section>
  );
}
