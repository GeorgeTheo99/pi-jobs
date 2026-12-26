import { useRef, useState } from "react";
import { Link, useOutletContext, useSearchParams } from "react-router-dom";
import { type InboxContext } from "../Layout";
import { OpenInPi } from "../OpenInPi";
import { ErrorNote, PageHeader, Skeleton } from "../ui";
import { api } from "@/lib/api";
import { factoryNetwork, type Connection } from "@/lib/factory";
import { useItems } from "@/lib/useItems";
import { usePoll } from "@/lib/usePoll";
import { ITEM_STATE_LABELS, WAITING_STATES, itemTitle, type Item } from "@/lib/items";
import { flowUrl } from "@/lib/format";
import { FactoryNetwork } from "./FactoryNetwork";
import { FactoryPlanEditor, type PlanDraft } from "./FactoryPlanEditor";

const stages = ["Triage", "Work", "Review", "Release", "Outcomes", "Findings"] as const;
const waiting = "Waiting for you";

/** Map the item's current recorded state, not the path we hope an agent followed. */
function stageOf(item: Item) {
  switch (item.state) {
    case "approval": case "decision": return "Triage";
    case "review": return "Review";
    case "partial": return "Release";
    case "running": case "failed":
      if (item.latest.mode === "propose") return "Triage";
      if (item.latestWork.mode === "release") return "Release";
      if (item.latestWork.checkStatus === "failed" || item.latestWork.live?.phase === "check") return "Review";
      return "Work";
    default: return "Outcomes";
  }
}

function Evidence({ edge }: { edge: Connection }) {
  return <>
    {edge.plan && <p className="mt-3 text-sm wrap-anywhere"><span className="text-fog">Planned: </span>{edge.plan.label}</p>}
    {!edge.evidence.length && <p className="py-3 text-sm text-fog">No records in this sample.</p>}
    <ul className="max-h-[45vh] divide-y divide-steel/40 overflow-auto text-sm">
      {edge.evidence.map(({ kind, sourceRunId, targetRunId, findingId }) => {
        const source = <Link className="text-amber hover:underline" to={`/runs/${sourceRunId}`}>#{sourceRunId}</Link>;
        const target = <Link className="text-amber hover:underline" to={`/runs/${targetRunId}`}>#{targetRunId}</Link>;
        return <li key={`${kind}:${sourceRunId}:${targetRunId}:${findingId}`} className="py-3">
          {kind === "reference" ? <>Watch run {target} referenced failed run {source}.</> :
            kind === "finding" ? <>Finding #{findingId} from run {source} linked to item {target}.</> :
              <>After {source}, run {target} {kind === "verified" ? "verified" : "reported again"} finding #{findingId}.</>}
        </li>;
      })}
    </ul>
  </>;
}

export function FactoryView({ embedded = false, onAsk }: { embedded?: boolean; onAsk?: (prompt: string) => void }) {
  const { items, jobs, jobList, error } = useItems(8000);
  const factory = usePoll(api.factory, 15_000);
  const findings = useOutletContext<InboxContext>();
  const [params, setParams] = useSearchParams();
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  const [notice, setNotice] = useState("");
  const details = useRef<HTMLElement>(null);
  const map = useRef<HTMLDivElement>(null);
  if (error || findings?.error) return <ErrorNote error={error ?? findings.error} />;
  if (!items || !jobList || !findings?.data) return <Skeleton rows={5} />;
  const repos = new Map(jobList.map(job => [job.repoPath, job.id]));
  const repo = jobs.get(Number(params.get("repo")))?.repoPath;
  const scope = jobList.filter(job => !repo || job.repoPath === repo);
  const inScope = new Set(scope.map(job => job.id));
  const network = factory.data && factoryNetwork(factory.data, jobs, scope);
  const selected = params.get("connection") ?? "";
  const edge = network?.connections.get(selected);
  const job = jobs.get(Number(selected));
  const stage = stages.find(key => key === params.get("stage")) ?? waiting;
  const available = jobList.filter(job => !job.archived);
  const canPlan = available.length > 1 && factory.data && !factory.error;

  function focusDetails() {
    requestAnimationFrame(() => details.current?.focus());
  }
  function select(key: "repo" | "stage" | "connection", value: string) {
    setNotice("");
    const query = new URLSearchParams(params);
    query.delete("connection");
    if (key === "connection" && value.includes(":") && !value.split(":").some(id => inScope.has(Number(id)))) query.delete("repo");
    if (value && value !== waiting) query.set(key, value); else query.delete(key);
    setParams(query, { replace: true });
    if (key !== "repo") focusDetails();
  }
  function plan(next: PlanDraft) {
    setDraft(next);
    setNotice("");
    focusDetails();
  }

  const entries = [
    ...items.map(item => ({
      stage: stageOf(item), waiting: WAITING_STATES.includes(item.state), jobId: item.root.jobId, runId: item.latest.id,
      to: `/runs/${item.id}`, title: itemTitle(item, jobs.get(item.root.jobId)?.name), state: ITEM_STATE_LABELS[item.state],
    })),
    ...findings.data.map(f => ({
      stage: "Findings", waiting: true, jobId: f.jobId, runId: f.lastRunId,
      to: `/jobs/${f.jobId}?view=workspace`, title: f.title, state: "Finding",
    })),
  ];
  const waitingByJob = new Map<number, number>();
  for (const entry of entries) if (entry.waiting) waitingByJob.set(entry.jobId, (waitingByJob.get(entry.jobId) ?? 0) + 1);
  const group = (key: string) => entries.filter(entry => inScope.has(entry.jobId) && (key === waiting ? entry.waiting : entry.stage === key));
  const visible = job ? entries.filter(entry => entry.jobId === job.id) : selected ? [] : group(stage);
  const title = edge ? `${edge.from.name} → ${edge.to.name}` : job?.name ?? (selected ? "Connection unavailable" : stage);
  const jobIds = edge ? [edge.from.id, edge.to.id] : job ? [job.id] : [];
  const runIds = [...new Set(edge ? edge.evidence.flatMap(record => [record.sourceRunId, record.targetRunId]) : visible.map(entry => entry.runId))];
  const subject = edge ? `connection from job #${edge.from.id} to job #${edge.to.id}` : job ? `job #${job.id}` : `stage “${stage}”`;
  const crossRepo = edge && edge.from.repoPath !== edge.to.repoPath;
  return <>
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      {!embedded && <PageHeader title="Factory" meta={<Link className="hover:text-bone" to="/jobs">← Jobs</Link>} />}
      <select disabled={!!draft} className="field min-w-0 max-w-[20rem] flex-[1_1_10rem]" aria-label="Repository" value={repo ? repos.get(repo) : ""} onChange={e => select("repo", e.target.value)}>
        <option value="">All repositories</option>
        {[...repos].map(([path, id]) => <option key={path} value={id}>{path}</option>)}
      </select>
      {canPlan && !draft && <button className="btn btn-ghost" onClick={() => plan({ from: job && !job.archived ? job.id : undefined })}>Plan a connection</button>}
    </div>
    <div role="group" aria-label="Factory stages" inert={!!draft} className="mb-4 flex flex-wrap gap-x-1 border-b border-steel/50 pb-2">
      {[waiting, ...stages].map(key => <button key={key} type="button" aria-pressed={!selected && key === stage} onClick={() => select("stage", key)}
        className="min-h-11 cursor-pointer rounded-lg px-2 text-[13px] font-medium text-fog hover:bg-channel hover:text-bone aria-pressed:bg-channel aria-pressed:text-amber">
        {key} <span className="font-mono tabular-nums">{group(key).length}</span>
      </button>)}
    </div>
    <div className="grid min-w-0 items-start gap-6 min-[1000px]:grid-cols-2">
      <div className="min-w-0" ref={map} tabIndex={-1} inert={!!draft}>
        {factory.error ? <><ErrorNote error={factory.error} /><button className="btn btn-ghost" onClick={() => void factory.refresh()}>Retry map</button></> :
          !network ? <Skeleton rows={4} /> : !scope.length ? <p className="text-sm text-fog">No jobs here. <Link to="/jobs" className="text-amber">View jobs</Link></p> : <>
            {factory.data?.truncated && <p className="text-xs text-fog">Only the most recent records are shown.</p>}
            <FactoryNetwork network={network} selected={selected} choose={key => select("connection", key)} repo={repo} waiting={waitingByJob} />
          </>}
      </div>
      <section ref={details} tabIndex={-1} aria-label="Factory details" className="order-first min-w-0 scroll-mt-4 min-[1000px]:sticky min-[1000px]:top-2 min-[1000px]:order-last">
        {draft ? <FactoryPlanEditor draft={draft} jobs={jobList} plans={factory.data?.plans ?? []}
          onCancel={() => { setDraft(null); void factory.refresh(); focusDetails(); }} onSaved={(pair, removed) => {
            setDraft(null);
            select("connection", removed ? "" : pair);
            setNotice(removed ? "Plan removed." : "Plan saved.");
            void factory.refresh();
          }} /> : <>
          {notice && <p role="status" className="mb-2 text-sm text-green">{notice}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-steel/40 pb-3">
            <h2 className="text-lg font-semibold wrap-anywhere">{title}</h2>
            {job && <Link to={`/jobs/${job.id}`} className="text-sm text-amber hover:underline">View job</Link>}
            {job?.flow && !job.archived && <div className="flex gap-3 text-sm text-amber">
              <Link to={flowUrl(job.id)}>Flow</Link><Link to={`${flowUrl(job.id)}&mode=aggregate`}>Aggregate</Link>
            </div>}
            {edge && factory.data && !factory.error && (edge.plan || (!edge.from.archived && !edge.to.archived)) &&
              <button className="btn btn-ghost" onClick={() => plan({ from: edge.from.id, to: edge.to.id, original: edge.plan })}>{edge.plan ? "Edit plan" : "Add plan"}</button>}
          </div>
          {job && repo && job.repoPath !== repo && <p className="mt-2 text-sm text-fog">Outside filter: {job.repoPath}</p>}
          {crossRepo && <p className="mt-2 text-sm text-fog">This selection includes both repositories.</p>}
          {(!!runIds.length || !!jobIds.length) && runIds.length <= 500 && <div className="mt-3 flex flex-wrap gap-2">
            {onAsk && <button type="button" className="btn btn-ghost" onClick={() =>
              onAsk(`Review the Factory ${subject}${runIds.length ? ` for run IDs ${runIds.join(", ")}` : ""}. What needs attention, and why? Recommend only.`)}>Ask Manager</button>}
            <OpenInPi scope={runIds.length ? "activity" : "jobs"} jobIds={jobIds.length ? jobIds : undefined} runIds={runIds.length ? runIds : undefined} title={runIds.length ? `${title} · ${runIds.length} runs` : title} />
          </div>}
          {runIds.length > 500 && <p className="py-2 text-sm text-fog">Select a job or stage with up to 500 runs.</p>}
          {edge ? <Evidence edge={edge} /> : selected && !job ? <button className="btn btn-ghost mt-3" onClick={() => select("connection", "")}>Back to stages</button> : <>
            {!visible.length ? <p className="py-4 text-sm text-fog">{!job && stage === waiting ? "Nothing needs your attention." : "No items here."}</p> :
              <ul className="max-h-[35vh] divide-y divide-steel/40 overflow-auto min-[1000px]:max-h-[48vh]">{visible.map((entry, index) => <li key={`${entry.to}:${index}`}>
                <Link to={entry.to} className="block py-3 text-sm font-semibold wrap-anywhere hover:text-amber">{entry.title}
                  <span className="mt-0.5 block text-xs font-normal text-fog">#{entry.runId} · {entry.state}{!job && ` · ${jobs.get(entry.jobId)?.name}`}</span>
                </Link>
              </li>)}</ul>}
            <p className="mt-2 text-xs text-fog">Latest 100 items, older pending work and open findings.</p>
          </>}
          {selected && <button className="btn btn-ghost mt-2 min-[1000px]:hidden" onClick={() => {
            const active = map.current?.querySelector<HTMLButtonElement>("button[aria-pressed=true]");
            (active ?? map.current)?.focus();
          }}>Back to map</button>}
        </>}
      </section>
    </div>
  </>;
}
