import { ArrowLeft, ChevronDown, GitFork, ListChecks, Workflow } from "lucide-react";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { Link, useOutletContext, useSearchParams } from "react-router-dom";
import { type InboxContext } from "../Layout";
import { OpenInPi } from "../OpenInPi";
import { ErrorNote, PageHeader, Skeleton } from "../ui";
import { api, type Job } from "@/lib/api";
import { factoryNetwork, factoryWork, queues, records, stages, type Connection, type WorkView } from "@/lib/factory";
import { useItems } from "@/lib/useItems";
import { ManagerName } from "@/lib/useManager";
import { usePoll } from "@/lib/usePoll";
import { flowUrl, repoName } from "@/lib/format";
import { jobPages } from "@/lib/navigation";
import { ConnectionSummary, FactoryJobs, FactoryNetwork } from "./FactoryNetwork";
import { FactoryPlanEditor, type PlanDraft } from "./FactoryPlanEditor";
import { FactoryWork } from "./FactoryWork";

const waiting = queues[0];
const workViews: WorkView[] = [...queues, ...stages];
type View = WorkView | "Jobs" | "Connections";

function Evidence({ edge }: { edge: Connection }) {
  return <>
    {edge.plan && <p className="mt-3 text-sm wrap-anywhere"><span className="text-fog">Planned: </span>{edge.plan.label}</p>}
    {!edge.evidence.length && <p className="py-3 text-sm text-fog">No records in this sample.</p>}
    <ul className="divide-y divide-steel/40 text-sm">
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

function FactoryNav({ view, counts, jobs, repo, select, filter }: {
  view: View; counts: Map<View, number>; jobs: Job[]; repo?: string;
  select: (view: View) => void; filter: (repo: string) => void;
}) {
  const repos = new Map(jobs.map(job => [job.repoPath, job.id]));
  const paths = [...repos.keys()].sort((a, b) => repoName(a).localeCompare(repoName(b)));
  const work = view !== "Jobs" && view !== "Connections";
  const byStage = stages.some(key => key === view);
  const [showStages, setShowStages] = useState(byStage);
  const queuesShown = queues.filter(key => (key !== "Partly released" && key !== "Held by Pi") || counts.get(key) || view === key);
  const tabs = [
    { key: waiting, label: "Work", icon: ListChecks, active: work },
    { key: "Jobs", label: "Jobs & flows", icon: Workflow, active: view === "Jobs" },
    { key: "Connections", label: "Connections", icon: GitFork, active: view === "Connections" },
  ] as const;
  function option(key: WorkView) {
    return <button key={key} type="button" aria-pressed={view === key} onClick={() => select(key)}
      className="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg px-3 text-sm font-medium text-fog hover:bg-channel hover:text-bone aria-pressed:bg-channel aria-pressed:text-amber">
      {key} <span className="tabular-nums">{counts.get(key)}</span>
    </button>;
  }
  return <div role="group" aria-label="Factory stages" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-3">
    <div className="flex w-full flex-wrap justify-between gap-x-2 @sm:justify-start @sm:gap-x-5 @3xl:w-auto @3xl:flex-1">
      {tabs.map(({ key, label, icon: Icon, active }) => <button key={key} type="button" aria-pressed={active} onClick={() => select(key)}
        className="flex min-h-11 cursor-pointer items-center gap-2 border-b-2 border-transparent text-sm font-medium text-fog hover:text-bone aria-pressed:border-amber aria-pressed:text-bone">
        <Icon aria-hidden className="hidden size-4 @sm:block" />{label}
        {key !== waiting && <span className="hidden text-fog tabular-nums @lg:inline">{counts.get(key)}</span>}
      </button>)}
    </div>
    <select className="field min-w-0 flex-1 truncate @3xl:max-w-52" aria-label="Repository" value={repo ? repos.get(repo) : ""} onChange={e => filter(e.target.value)}>
      <option value="">All repos</option>
      {paths.map(path => <option value={repos.get(path)} key={path}>
        {paths.some(other => other !== path && repoName(other) === repoName(path)) ? path : repoName(path)}
      </option>)}
    </select>
    {work && <select aria-label="Work list" className="field min-w-0 flex-1 truncate @3xl:hidden" value={view} onChange={e => select(e.target.value as WorkView)}>
      <optgroup label="Status">{queuesShown.map(key => <option value={key} key={key}>{key === waiting ? "Waiting" : key === "Partly released" ? "Partial" : key} ({counts.get(key)})</option>)}</optgroup>
      <optgroup label="By stage">{stages.map(key => <option value={key} key={key}>{key} ({counts.get(key)})</option>)}</optgroup>
    </select>}
    {work && <div className="hidden w-full flex-wrap items-center gap-1 border-y border-steel/40 py-2 @3xl:flex">
      <div role="group" aria-label="Status" className="flex flex-wrap items-center gap-1">
        <span className="mr-2 hidden text-sm text-fog @4xl:inline">Status</span>
        {queuesShown.map(option)}
      </div>
      <button type="button" aria-expanded={showStages} onClick={() => setShowStages(!showStages)}
        className="ml-auto flex min-h-10 cursor-pointer items-center gap-2 rounded-lg px-3 text-sm font-medium text-fog hover:bg-channel hover:text-bone">
        By stage{byStage && !showStages && <span className="text-amber">{view}</span>}
        <ChevronDown aria-hidden className={`size-4 ${showStages ? "rotate-180" : ""}`} />
      </button>
      <div role="group" aria-label="Stage" className={showStages ? "flex w-full flex-wrap items-center gap-1" : "hidden"}>
        <span className="mr-2 hidden text-sm text-fog @4xl:inline">Stage</span>
        {stages.map(option)}
      </div>
    </div>}
  </div>;
}

export function FactoryView({ onAsk }: { onAsk?: (prompt: string) => void }) {
  const { items, jobs, jobList, error } = useItems(8000);
  const factory = usePoll(api.factory, 15_000);
  const findings = useOutletContext<InboxContext>();
  const manager = useContext(ManagerName);
  const [params, setParams] = useSearchParams();
  const header = <PageHeader title="Factory" tabs={{ label: "Jobs views", pages: jobPages }} />;
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  const [notice, setNotice] = useState("");
  const [jobQuery, setJobQuery] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const details = useRef<HTMLElement>(null);
  const inspector = useRef<HTMLElement>(null);
  const previous = useRef<{ route: string; selected: string; view: string; repo: string | null } | null>(null);

  // Router transitions can finish after the next animation frame. Restore focus
  // against the committed destination, never a polling refresh or the old DOM.
  useLayoutEffect(() => {
    if (!root.current) return;
    const selected = params.get("connection") ?? "";
    const view = params.get("stage") ?? "";
    const repo = params.get("repo");
    const route = params.toString() + (draft ? "#plan" : "");
    const last = previous.current;
    if (last?.route === route) return;
    if (!draft && selected.includes(":") && !factory.data && !factory.error) return;
    previous.current = { route, selected, view, repo };
    if (inspector.current) {
      inspector.current.focus({ preventScroll: true });
      inspector.current.parentElement?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    if (!last && !selected) return;
    if (!draft && !selected && last?.selected && last.view === view && last.repo === repo) {
      const key = last.selected;
      const control = Array.from(details.current?.querySelectorAll<HTMLElement>("[data-factory-key]") ?? [])
        .find(node => node.dataset.factoryKey === key);
      if (control) { control.focus(); return; }
    }
    if (draft || selected || last?.route.endsWith("#plan")) details.current?.focus({ preventScroll: true });
    root.current.scrollIntoView?.({ block: "start" });
  });

  const loadError = error ?? findings?.error;
  if (!items || !jobList || !findings?.data) return <>{header}{loadError ? <ErrorNote error={loadError} /> : <Skeleton rows={5} />}</>;

  const repo = jobs.get(Number(params.get("repo")))?.repoPath;
  const scope = jobList.filter(job => !repo || job.repoPath === repo);
  const inScope = new Set(scope.map(job => job.id));
  const network = factory.data && factoryNetwork(factory.data, jobs, scope);
  const selected = params.get("connection") ?? "";
  const edge = network?.get(selected);
  const job = jobs.get(Number(selected));
  const stage = params.get("stage");
  const view: View = selected.includes(":") || stage === "Connections" ? "Connections" : selected || stage === "Jobs" ? "Jobs"
    : stage === "Outcomes" ? "Finished" : workViews.find(key => key === stage) ?? waiting;
  if (!jobList.length) return <>{header}<p className="text-sm text-fog">No jobs yet. <Link className="text-amber hover:underline" to="/jobs">View jobs</Link></p></>;
  const entries = factoryWork(items, findings.data, jobs);
  const local = entries.filter(entry => inScope.has(entry.jobId));
  const group = (key: WorkView) => local.filter(entry => entry.queue === key || entry.stage === key);
  const counts = new Map<View, number>(workViews.map(key => [key, group(key).length]));
  counts.set("Jobs", scope.length);
  if (network) counts.set("Connections", network.size);
  const waitingByJob = new Map<number, number>();
  for (const entry of group(waiting)) waitingByJob.set(entry.jobId, (waitingByJob.get(entry.jobId) ?? 0) + 1);
  const canPlan = factory.data && !factory.error && jobList.filter(job => !job.archived).length > 1;

  function navigate(key: View, selection = "", filter = params.get("repo"), replace = false) {
    const query = new URLSearchParams(params);
    if (filter) query.set("repo", filter); else query.delete("repo");
    if (key === waiting) query.delete("stage"); else query.set("stage", key);
    if (selection) query.set("connection", selection); else query.delete("connection");
    setNotice("");
    if (query.toString() !== params.toString()) setParams(query, { replace });
  }
  function choose(key: string) {
    navigate(view, key);
  }
  function plan(next: PlanDraft) {
    setDraft(next);
    setNotice("");
  }

  const visible = job ? entries.filter(entry => entry.jobId === job.id) : view === "Connections" || view === "Jobs" ? [] : group(view);
  const jobCount = new Set(visible.map(entry => entry.jobId)).size;
  const title = edge ? `${edge.from.name} → ${edge.to.name}` : job?.name ?? view;
  const jobIds = edge ? [edge.from.id, edge.to.id] : job ? [job.id] : [];
  const runIds = [...new Set(edge ? edge.evidence.flatMap(record => [record.sourceRunId, record.targetRunId]) : visible.map(entry => entry.runId))];
  const subject = edge ? `connection from job #${edge.from.id} to job #${edge.to.id}` : job ? `job #${job.id}` : `stage “${view}”`;
  const actions = runIds.length > 500 ? <p className="text-sm text-fog">Select a smaller group to open it in Pi.</p> :
    (!!runIds.length || !!jobIds.length) && <div className="flex flex-wrap items-center gap-2">
      {onAsk && <button type="button" className="btn btn-ghost whitespace-normal wrap-anywhere" onClick={() =>
        onAsk(`Review the Factory ${subject}${runIds.length ? ` for run IDs ${runIds.join(", ")}` : ""}. What needs attention, and why? Recommend only.`)}>Ask {manager}</button>}
      <OpenInPi scope={runIds.length ? "activity" : "jobs"} jobIds={jobIds.length ? jobIds : undefined} runIds={runIds.length ? runIds : undefined} title={runIds.length ? `${title} · ${runIds.length} runs` : title} />
    </div>;
  const planButton = canPlan && <button type="button" className="btn btn-ghost" onClick={() => plan({ from: job && !job.archived ? job.id : undefined })}>Plan a connection</button>;
  const pairs = network ? [...network.values()] : [];
  const related = job ? pairs.filter(pair => pair.from.id === job.id || pair.to.id === job.id) : [];
  const heading = "flex min-w-0 flex-wrap items-center justify-between gap-2";
  const headingText = "text-base font-semibold wrap-anywhere";

  return <div ref={root} className="@container relative min-w-0 scroll-mt-4">
    {header}
    <ErrorNote error={loadError} />
    <div className="grid min-w-0 gap-4">
      <div hidden={!!draft} className="min-w-0">
        <FactoryNav view={view} counts={counts} jobs={jobList} repo={repo} select={key => navigate(key)} filter={id => { setJobQuery(""); navigate(view, "", id); }} />
      </div>
      <section aria-label="Factory details" ref={details} tabIndex={-1} className="min-w-0 scroll-mt-4 outline-none">
        {notice && <p role="status" className="mb-2 text-sm text-green">{notice}</p>}
        {selected && !job && !selected.includes(":") && <p role="status" className="mb-3 text-sm text-fog">This job is no longer available.</p>}
        {draft ? <FactoryPlanEditor draft={draft} jobs={jobList} plans={factory.data?.plans ?? []}
          onCancel={() => { setDraft(null); void factory.refresh(); }} onSaved={async (pair, removed) => {
            await factory.refresh();
            setDraft(null);
            const keepFilter = pair.split(":").some(id => inScope.has(Number(id)));
            navigate("Connections", removed ? "" : pair, keepFilter ? params.get("repo") : null, true);
            setNotice(removed ? "Plan removed." : "Plan saved.");
          }} /> : job ? <>
          <button type="button" className="mb-2 flex min-h-11 cursor-pointer items-center gap-1.5 text-sm text-fog hover:text-bone" onClick={() => navigate(view, "", params.get("repo"), true)}>
            <ArrowLeft aria-hidden className="size-4" />Back to {view === "Connections" ? "connections" : "jobs"}
          </button>
          <div className={heading}><h2 className={headingText}>{job.name}</h2>{actions}</div>
          {repo && job.repoPath !== repo && <p className="mt-2 text-sm text-fog">Outside filter: {repoName(job.repoPath)}</p>}
          <div className="my-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm font-medium text-amber [&>a]:inline-flex [&>a]:min-h-11 [&>a]:items-center [&>a]:hover:underline">
            <Link to={`/jobs/${job.id}`}>View job</Link>
            {job.kind === "agent" && <Link to={flowUrl(job.id)}>Flow</Link>}
            {job.flow && <Link to={`${flowUrl(job.id)}&mode=aggregate`}>Run patterns</Link>}
            {planButton}
          </div>
          {!!related.length && <details className="my-4 border-y border-steel/40 py-2">
            <summary className="cursor-pointer py-1.5 text-sm font-semibold">Connections{repo && " in this filter"} ({related.length})</summary>
            {related.map(pair => <button key={pair.key} type="button" className="block min-h-10 w-full cursor-pointer text-left text-sm hover:text-amber" onClick={() => navigate("Connections", pair.key)}>
              {pair.from.id === job.id ? `To ${pair.to.name}` : `From ${pair.from.name}`} <span className="text-fog">· {records(pair)}</span>
            </button>)}
          </details>}
          <FactoryWork entries={visible} jobs={jobs} empty="No recent work for this job." />
        </> : view === "Connections" ? <>
          <div className={heading}><h2 className={headingText}>Job connections</h2>{planButton}</div>
          {factory.error ? <><ErrorNote error={factory.error} /><button className="btn btn-ghost" onClick={() => void factory.refresh()}>Retry map</button></> : !network ? <Skeleton /> : !network.size ?
            <p className="py-4 text-sm text-fog">No connections recorded or planned for these jobs.</p> : <>
              <ConnectionSummary connections={pairs} />
              {factory.data?.truncated && <p className="mb-3 text-sm text-amber">Only the most recent records are shown.</p>}
              {selected && !edge && <p role="status" className="my-3 text-sm text-fog">This connection is no longer in the sample.</p>}
              <FactoryNetwork connections={pairs} selected={selected} choose={choose} repo={repo}>
                {edge && <section ref={inspector} tabIndex={-1} aria-label="Connection details" className="scroll-mt-3 px-2 py-3 outline-none">
                  <div className={heading}><h3 className="font-semibold wrap-anywhere">{title}</h3>
                    {(edge.plan || (!edge.from.archived && !edge.to.archived)) && <button type="button" className="btn btn-ghost" onClick={() => plan({ from: edge.from.id, to: edge.to.id, original: edge.plan })}>{edge.plan ? "Edit plan" : "Add plan"}</button>}
                  </div>
                  {edge.from.repoPath !== edge.to.repoPath && <p className="mt-1 text-sm text-fog">This selection includes both repositories.</p>}
                  <Evidence edge={edge} />{actions}
                </section>}
              </FactoryNetwork>
            </>}
        </> : view === "Jobs" ? <>
          <h2 className="sr-only">Jobs &amp; flows</h2>
          <FactoryJobs jobs={scope} waiting={waitingByJob} choose={choose} query={jobQuery} setQuery={setJobQuery} />
        </> : <>
          <div className={heading}>
            <h2 className="text-sm font-medium text-fog @max-[20rem]:sr-only">
              <span className="sr-only">{view}: </span>{visible.length} {visible.length === 1 ? "item" : "items"}
              {jobCount > 1 && <span className="hidden @lg:inline"> across {jobCount} jobs</span>}
            </h2>
            {actions}
          </div>
          <FactoryWork entries={visible} jobs={jobs} empty={view === waiting ? "Nothing needs your attention." : "No items here."} />
        </>}
      </section>
    </div>
  </div>;
}
