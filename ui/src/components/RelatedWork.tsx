import { Link, useOutletContext } from "react-router-dom";
import { currentStatus, parallelWork, workerName, workingOn } from "@/lib/activity";
import { api, type Job, type ItemData } from "@/lib/api";
import { usePoll, useRefreshOnChange } from "@/lib/usePoll";
import type { Item } from "@/lib/items";
import type { InboxContext } from "./Layout";

export function RelatedWork({ item, jobs }: { item: Item; jobs?: Map<number, Job> }) {
  const work = useOutletContext<InboxContext | null>()?.work;
  if (!work?.data || work.error) return null;
  if (!jobs && work.data.some(row => row.state === "running" && row.jobId !== item.root.jobId)) {
    return <RepositoryActivity item={item} rows={work.data} />;
  }
  return <ActivityLinks item={item} rows={work.data} jobs={jobs} />;
}

function RepositoryActivity({ item, rows }: { item: Item; rows: ItemData[] }) {
  const catalog = usePoll(api.jobs, 15_000);
  useRefreshOnChange(catalog.refresh);
  const jobs = catalog.data ? new Map(catalog.data.map(job => [job.id, job])) : undefined;
  return <>
    {catalog.error && <span className="text-sm text-amber">Couldn’t check other jobs in this repository.</span>}
    <ActivityLinks item={item} rows={rows} jobs={jobs} />
  </>;
}

function ActivityLinks({ item, jobs, rows }: { item: Item; jobs?: Map<number, Job>; rows: ItemData[] }) {
  const related = parallelWork(item, rows, jobs);
  if (!related.length) return null;
  return <div className="col-span-full flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px] wrap-anywhere">
    <span className="text-fog">{jobs ? "Also in this repository:" : "Also on this job:"}</span>
    {related.slice(0, 2).map(({ run, references }) => <Link key={run.id} to={`/runs/${run.id}`} className="font-medium text-amber hover:underline">
      {workerName(run)} · {workingOn(run)} #{run.id}{references && " · Mentions this work"}
    </Link>)}
    {related.length > 2 && <Link className="text-amber hover:underline" to="/work">+{related.length - 2} more</Link>}
  </div>;
}

export function MessageUpdate({ message }: { message: { relatedRun?: number; role: string; text: string } }) {
  const work = useOutletContext<InboxContext | null>()?.work;
  const current = work?.data && !work.error && currentStatus(message, work.data);
  if (!current) return null;
  return <Link className="mb-2 inline-flex items-center font-medium text-amber hover:underline" to={current.to}>
    Latest status: {current.label} →
  </Link>;
}
