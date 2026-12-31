import { ChevronRight, Terminal } from "lucide-react";
import { useContext, useState, type ReactNode } from "react";
import { Link, useOutletContext, useSearchParams } from "react-router-dom";
import { linkedProgress, outcomeSignal, type Outcome } from "../../../shared/outcomes";
import { HandoffDialog, type HandoffTarget } from "@/components/Handoff";
import { ItemPill } from "@/components/Items";
import type { InboxContext } from "@/components/Layout";
import { ErrorNote, PageHeader, Skeleton, StatusPill } from "@/components/ui";
import { api } from "@/lib/api";
import { dateTime, queuedBehind, relativeTime, runDelaySummary } from "@/lib/format";
import { failureText, withPi } from "@/lib/inbox";
import { activeRun, isWaitingState, itemTitle, type Item } from "@/lib/items";
import { workerName } from "@/lib/activity";
import { inboxPages } from "@/lib/navigation";
import { useItemRows } from "@/lib/useItems";
import { ManagerName } from "@/lib/useManager";
import { useNow, usePoll, useRefreshOnChange } from "@/lib/usePoll";

const stages = {
  all: "All", running: "Running now", attention: "Needs attention", waiting: "Waiting", completed: "Completed", closed: "Closed",
};
type Stage = Exclude<keyof typeof stages, "all">;
type Row = {
  key: string;
  stage: Stage;
  to: string;
  title: string;
  meta: string;
  detail?: string | null;
  at?: string;
  status: ReactNode;
  handoff?: HandoffTarget;
  assignmentId?: number;
};

function itemRow(item: Item, task: string | undefined, now: number): Row {
  const { state, latestWork, batch } = item;
  const active = activeRun(item);
  const run = active ?? item.latest;
  const held = withPi(item) || !!run.heldByPi;
  const heldByBatch = batch && (batch.id === item.id ? batch.outcome !== "active" : batch.outcome !== "split");
  // Closed includes both ordinary successes and dismissed or superseded failures.
  const finished = state === "closed" && !heldByBatch && latestWork.status === "succeeded" && !latestWork.closedAt &&
    (item.verdict === "unknown" || item.verdict === "implemented" || item.verdict === "fixed");
  let stage: Stage;
  if (held || active?.status === "queued") stage = "waiting";
  else if (active || state === "running") stage = "running";
  else if (isWaitingState(state) || state === "partial") stage = "attention";
  else if (state === "closed" && !finished) stage = "closed";
  else stage = "completed";
  const title = itemTitle(item, task);
  return {
    key: `item-${item.id}`, stage, to: `/runs/${run.id}`, title,
    meta: [task !== title && task, active && workerName(active), `Run #${run.id}`].filter(Boolean).join(" · "),
    at: run.finishedAt ?? run.startedAt ?? run.createdAt,
    status: run.heldByPi || active?.status === "queued" ? <StatusPill run={run} />
      : !held && state === "closed" && (finished || latestWork.status === "canceled") ? <StatusPill run={latestWork} />
      : <ItemPill item={item} />,
    detail: active ? active.live?.headline ?? queuedBehind(active) ?? runDelaySummary(active, now)
      : state === "failed" ? failureText(item) : state === "partial" ? latestWork.stillToShip : null,
    handoff: stage === "attention" && !held && !heldByBatch && !active && state !== "running"
      ? { kind: "item", runId: item.latest.id, title }
      : undefined,
  };
}

// An outcome is one open goal, not a second copy of every run from a related task.
// Only explicit links and the server's scheduled observations supply evidence.
function outcomeRow(outcome: Outcome): Row {
  const signal = outcomeSignal(outcome);
  const links = outcome.items.filter(link => !link.scheduled);
  const progress = new Set(links.map(linkedProgress).filter(Boolean));
  const evidence = [signal?.label, ...progress];
  if (links.length > 1) evidence.push(`${links.length} linked items`);
  if (links.length === 1 && !progress.size && !signal?.failed) {
    const { runId, status } = links[0];
    evidence.push(runId && status ? `Run #${runId} ${status.replaceAll("_", " ")}` : "Linked work unavailable");
  }
  const attention = signal?.failed || links.some(link => link.partial && !link.heldByPi);
  return {
    key: `goal-${outcome.id}`, stage: attention ? "attention" : "waiting", to: `/outcomes?id=${outcome.id}`,
    title: outcome.goal, meta: `Outcome #${outcome.id}`, at: outcome.history.at(-1)?.at,
    status: <span className={`pill ${attention ? "pill-amber" : "pill-blue"}`}>Open outcome</span>,
    detail: evidence.filter(Boolean).join(" · ") || "No linked work",
  };
}

const assignmentStates = {
  queued: ["waiting", "Queued", "pill-muted"], running: ["running", "Running", "pill-amber pill-solid"],
  waiting: ["waiting", "Waiting", "pill-amber"], interrupted: ["attention", "Interrupted", "pill-red"],
  failed: ["attention", "Failed", "pill-red"], completed: ["completed", "Completed", "pill-green"],
  stopped: ["closed", "Stopped", "pill-muted"],
} as const;

export function WorkPage() {
  const manager = useContext(ManagerName);
  const findings = useOutletContext<InboxContext>();
  const tasks = useItemRows(findings.work!);
  const assignments = usePoll(api.assignments, 5000);
  const outcomes = usePoll(api.outcomes, 10_000);
  useRefreshOnChange(assignments.refresh);
  useRefreshOnChange(outcomes.refresh);
  const [handoff, setHandoff] = useState<HandoffTarget | null>(null);
  const [params, setParams] = useSearchParams();
  const filter = Object.keys(stages).find(key => key === params.get("stage")) ?? "all";
  const now = useNow();
  const discussions = new Map<number, number>();
  for (const assignment of assignments.data ?? []) {
    if (assignment.decision || assignment.live) continue;
    if (assignment.itemId) discussions.set(assignment.itemId, assignment.id);
    for (const run of assignment.runs ?? []) discussions.set(run.itemId, assignment.id);
  }
  const rows: Row[] = (tasks.items ?? []).map(item => ({
    ...itemRow(item, tasks.jobs.get(item.root.jobId)?.name, now), assignmentId: discussions.get(item.id),
  }));
  const linked = new Set(rows.map(row => row.assignmentId));
  for (const assignment of assignments.data ?? []) {
    if (linked.has(assignment.id)) continue;
    const [stage, label, color] = assignment.decision || assignment.live?.question
      ? ["attention", "Needs reply", "pill-amber"] as const
      : (assignment.runId || assignment.runs?.length) && assignment.status === "completed" ? ["waiting", "Check result", "pill-blue"] as const
      : assignmentStates[assignment.status];
    rows.push({
      key: `assignment-${assignment.id}`, stage, to: `/?assignment=${assignment.id}`, title: assignment.title,
      meta: `${manager} · Assignment #${assignment.id}`, at: new Date(assignment.updatedAt).toISOString(),
      status: <span className={`pill ${color}`}>{label}</span>,
      detail: assignment.decision?.jobName ?? assignment.live?.question?.title ??
        (assignment.latestRun ? `Run #${assignment.latestRun.id} · ${assignment.latestRun.status}`
          : [assignment.live?.activity, assignment.live?.step].filter(Boolean).join(" · ")),
    });
  }
  for (const question of findings.decisions ?? []) {
    if (question.assignmentId && assignments.data?.some(a => a.id === question.assignmentId && (a.live?.question || a.decision))) continue;
    rows.push({ key: question.to, stage: "attention", to: question.to, title: question.title, meta: question.source,
      detail: question.detail, status: <span className="pill pill-amber">Needs reply</span> });
  }
  for (const outcome of outcomes.data ?? []) if (outcome.status === "open") rows.push(outcomeRow(outcome));
  for (const finding of findings.data ?? []) rows.push({
    key: `finding-${finding.id}`, stage: "attention", to: `/jobs/${finding.jobId}?view=reports&run=${finding.lastRunId}`,
    title: finding.title, meta: `Report #${finding.lastRunId}`, detail: finding.detail,
    status: <span className="pill pill-amber">Finding</span>,
  });
  const groups = Object.entries(stages).map(([key, label]) => ({
    key, label, entries: rows.filter(row => row.stage === key).sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "")),
  }));
  const visible = groups.filter(group => filter === "all" || filter === group.key).flatMap(group => group.entries);
  const error = tasks.error ?? assignments.error ?? outcomes.error ?? findings.error;
  const loading = !error && (!tasks.items || !assignments.data || !outcomes.data || !findings.data);
  function retry() {
    if (tasks.error) { void tasks.refresh(); void tasks.refreshJobs(); }
    if (assignments.error) void assignments.refresh();
    if (outcomes.error) void outcomes.refresh();
    if (findings.error) void findings.refresh();
  }

  return <>
    <PageHeader
      title="Work"
      tabs={{
        label: "Inbox views",
        pages: inboxPages,
        counts: findings.ownerTotal !== undefined ? { "/inbox": findings.ownerTotal, "/work": findings.runningTotal ?? 0 } : undefined,
      }}
    />
    <div className="grid min-w-0 grid-cols-1 gap-4">
      <div role="group" aria-label="Filter work" className="segmented max-w-full flex-wrap justify-self-start">
        {groups.map(({ key, label, entries }) => <button type="button" key={key} aria-pressed={filter === key}
          onClick={() => setParams(key === "all" ? {} : { stage: key }, { replace: true })}>
          {label}{!loading && !error && key !== "all" && <span className="ml-1 tabular-nums opacity-80"> {entries.length}</span>}
        </button>)}
      </div>
      {findings.attentionError && <ErrorNote error="Couldn’t check for questions." />}
      {error && <div className="flex flex-wrap items-center gap-2">
        <ErrorNote error={`Work may be incomplete. ${error.message}`} />
        <button type="button" className="btn btn-ghost btn-sm" onClick={retry}>Retry</button>
      </div>}
      {loading ? <Skeleton rows={5} /> : visible.length ? <ul aria-label="Work queue" className="@container divide-y divide-steel/40 border-y border-steel/40">
        {visible.map(({ handoff: target, ...row }) => <li key={row.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 wrap-anywhere">
          <Link to={row.to} className="group grid min-w-0 flex-1 basis-80 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-lg px-2 py-2 text-sm hover:bg-inkwell @2xl:grid-cols-[12rem_minmax(0,1fr)_auto]">
            <span className="col-span-full min-w-0 @2xl:col-span-1 [&_.chip]:whitespace-normal">{row.status}</span>
            <span className="grid min-w-0 gap-1">
              <span className="line-clamp-2 font-semibold group-hover:text-amber">{row.title}</span>
              {row.detail && row.detail !== row.title && <span className="line-clamp-2 text-[13px]">{row.detail}</span>}
              <span className="text-xs text-fog">{row.meta}{row.at && <> · <time dateTime={row.at} title={dateTime(row.at)}>{relativeTime(row.at, now)}</time></>}</span>
            </span>
            <ChevronRight aria-hidden className="size-4 text-fog" />
          </Link>
          {row.assignmentId && <Link className="btn btn-ghost btn-sm" to={`/?assignment=${row.assignmentId}`}>Conversation</Link>}
          {target && <button type="button" className="btn btn-pi btn-sm ml-auto" aria-label={`Open ${row.title} in Pi`}
            onClick={() => setHandoff(target)}>
            <Terminal aria-hidden className="size-3.5" /> Open in Pi
          </button>}
        </li>)}
      </ul> : !error && !findings.attentionError && !findings.attentionPending && <p className="py-12 text-center text-sm text-fog">
        {filter === "all" ? <>No work yet. <Link to="/" className="text-amber hover:underline">Ask {manager}</Link></> : "No work matches this filter."}
      </p>}
    </div>
    {handoff && <HandoffDialog target={handoff} onClose={() => setHandoff(null)} onHandedOff={() => void tasks.refresh()} />}
  </>;
}
