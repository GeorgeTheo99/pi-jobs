import { useId } from "react";
import { Link, useOutletContext, useSearchParams } from "react-router-dom";
import { type InboxContext } from "../Layout";
import { OpenInPi } from "../OpenInPi";
import { ErrorNote, PageHeader, Skeleton } from "../ui";
import { useItems } from "@/lib/useItems";
import { ITEM_STATE_LABELS, WAITING_STATES, itemTitle, type Item } from "@/lib/items";
import { flowUrl, repoName } from "@/lib/format";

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

function Cycle({ selected, select, counts }: {
  selected: string; select: (stage: string) => void; counts: Map<string, number>;
}) {
  const id = useId();
  return <div role="group" aria-label="Factory stages" className="relative mx-auto aspect-square w-full max-w-[30rem]">
    <svg aria-hidden viewBox="0 0 400 400" className="absolute inset-0 size-full">
      <defs><marker id={id} viewBox="0 0 12 12" refX="9" refY="6" markerWidth="8" markerHeight="8" orient="auto">
        <path d="M2 1 L10 6 L2 11" fill="none" stroke="var(--color-fog)" strokeWidth="1.5" />
      </marker></defs>
      {stages.map((stage, i) => <path key={stage} transform={`rotate(${i * 60} 200 200)`} d="M200 44 A156 156 0 0 1 279 65.5 A156 156 0 0 1 335.1 122"
        stroke="var(--color-fog)" strokeWidth="1.7" fill="none" opacity="0.8" markerMid={`url(#${id})`} />)}
    </svg>
    {[...stages, waiting].map((stage, i) => {
      const center = stage === waiting;
      const radius = center ? 0 : 39;
      const angle = Math.PI * i / 3;
      return <button key={stage} type="button" aria-pressed={stage === selected}
        className={`absolute flex min-h-14 -translate-x-1/2 -translate-y-1/2 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-xl border border-steel/80 bg-inkwell p-1.5 text-[13px] leading-tight font-medium hover:border-bone aria-pressed:border-amber aria-pressed:bg-channel aria-pressed:text-amber ${center ? "w-[31%]" : "w-[29%]"}`}
        style={{ left: `${50 + radius * Math.sin(angle)}%`, top: `${50 - radius * Math.cos(angle)}%` }} onClick={() => select(stage)}>
        {stage}<span className="font-mono text-sm font-semibold tabular-nums">{counts.get(stage)}</span>
      </button>;
    })}
  </div>;
}

export function FactoryView({ embedded = false, onAsk }: { embedded?: boolean; onAsk?: (prompt: string) => void }) {
  const { items, jobs, jobList, error } = useItems(8000);
  const findings = useOutletContext<InboxContext>();
  const [params, setParams] = useSearchParams();
  if (error || findings?.error) return <ErrorNote error={error ?? findings.error} />;
  if (!items || !jobList || !findings?.data) return <Skeleton rows={5} />;
  const repos = new Map(jobList.map((job) => [job.repoPath, job.id]));
  const repo = jobs.get(Number(params.get("repo")))?.repoPath;
  const scope = jobList.filter((job) => !repo || job.repoPath === repo);
  const inScope = new Set(scope.map((job) => job.id));
  const flows = scope.filter((job) => job.flow && !job.archived);
  const selected = stages.find((stage) => stage === params.get("stage")) ?? waiting;
  const select = (key: string, value: string) => {
    const query = new URLSearchParams(params);
    if (value) query.set(key, value); else query.delete(key);
    setParams(query, { replace: true });
  };
  const entries = [
    ...items.filter((item) => inScope.has(item.root.jobId)).map((item) => ({
      stage: stageOf(item), waiting: WAITING_STATES.includes(item.state), jobId: item.root.jobId, runId: item.latest.id,
      to: `/runs/${item.id}`, title: itemTitle(item, jobs.get(item.root.jobId)?.name), state: ITEM_STATE_LABELS[item.state],
    })),
    ...findings.data.filter((f) => inScope.has(f.jobId)).map((f) => ({
      stage: "Findings", waiting: true, jobId: f.jobId, runId: f.lastRunId,
      to: `/jobs/${f.jobId}?view=workspace`, title: f.title, state: "Finding",
    })),
  ];
  const group = (stage: string) => entries.filter((item) => stage === waiting ? item.waiting : item.stage === stage);
  const counts = new Map([...stages, waiting].map((stage) => [stage, group(stage).length]));
  const visible = group(selected);
  const runIds = [...new Set(visible.map((entry) => entry.runId))];
  return <>
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      {!embedded && <PageHeader title="Factory" meta={<Link className="hover:text-bone" to="/jobs">← Jobs</Link>} />}
      <select className="field max-w-[min(20rem,78vw)]" aria-label="Repository" value={repo ? repos.get(repo) : ""} onChange={(e) => select("repo", e.target.value)}>
        <option value="">All repositories</option>
        {[...repos].map(([path, id]) => <option key={path} value={id}>{path}</option>)}
      </select>
    </div>
    <div className="grid min-w-0 items-start gap-6 min-[1000px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div>
        <Cycle counts={counts} selected={selected} select={(stage) => select("stage", stage === waiting ? "" : stage)} />
        <p className="mx-auto max-w-[52ch] text-center text-xs leading-relaxed text-fog">Latest 100 items, older pending work and open findings. Arrows show the typical cycle.</p>
      </div>
      <section aria-label="Stage details" className="min-w-0">
        <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-steel/40 pb-2">
          <h2 className="text-lg font-semibold">{selected}</h2>
          <div className="flex flex-wrap gap-2">
            {onAsk && runIds.length > 0 && runIds.length <= 500 && <button type="button" className="btn btn-ghost" onClick={() =>
              onAsk(`Review the Factory stage “${selected}” for run IDs ${runIds.join(", ")}. What needs attention, and why? Recommend only.`)}>Ask Manager</button>}
            {!!runIds.length && runIds.length <= 500 && <OpenInPi scope="activity" runIds={runIds} title={`${selected} · ${runIds.length} runs`} />}
          </div>
        </div>
        {runIds.length > 500 && <p className="py-2 text-sm text-fog">Choose a repository or stage to work with up to 500 runs.</p>}
        {!visible.length ? <p className="py-4 text-sm text-fog">{selected === waiting ? "Nothing needs your attention." : "No items here."}</p> :
          <ul className="max-h-[50vh] divide-y divide-steel/40 overflow-auto">{visible.map((entry, index) => <li key={`${entry.to}:${index}`}>
            <Link to={entry.to} className="block py-3 text-sm font-semibold wrap-anywhere hover:text-amber">{entry.title}
              <span className="mt-0.5 block text-xs font-normal text-fog">#{entry.runId} · {entry.state} · {jobs.get(entry.jobId)?.name}</span>
            </Link>
          </li>)}</ul>}
        <h2 className="section-label mt-6 border-b border-steel/40 pb-2">Job flows</h2>
        {!flows.length ? <p className="py-4 text-sm text-fog">No flows in this selection. <Link className="text-amber hover:underline" to="/jobs">Choose an agent job</Link> to create one.</p> :
          <ul className="divide-y divide-steel/40">{flows.map((job) => <li key={job.id} className="flex min-h-12 flex-wrap items-center justify-between gap-2 py-2 text-sm">
            <Link to={flowUrl(job.id)} className="min-w-0 font-semibold wrap-anywhere hover:text-amber">{job.name} <span className="text-xs font-normal text-fog">{repoName(job.repoPath)}</span></Link>
            <Link className="text-[13px] text-fog hover:text-amber" to={`${flowUrl(job.id)}&mode=aggregate`}>Aggregate →</Link>
          </li>)}</ul>}
      </section>
    </div>
  </>;
}
