import { useMemo } from "react";
import { api, type ItemData, type Job } from "./api";
import { toItem, type Item } from "./items";
import { usePoll, useRefreshOnChange } from "./usePoll";

/** Polls items (newest first) and jobs. */
export function useItems(interval = 4000, jobId?: number) {
  const runs = usePoll(() => api.items({ jobId }), interval, [jobId]);
  useRefreshOnChange(runs.refresh);
  return useItemRows(runs);
}

/** Inbox shares its item request with the navigation count. */
export function useItemRows(runs: {
  data: ItemData[] | null;
  error: Error | null;
  refresh: () => Promise<ItemData[] | null>;
}) {
  const jobs = usePoll(api.jobs, 15_000);
  useRefreshOnChange(jobs.refresh);
  const items = useMemo<Item[] | null>(() => (runs.data ? runs.data.map(toItem) : null), [runs.data]);
  const jobsById = useMemo(() => new Map<number, Job>(jobs.data?.map((job) => [job.id, job])), [jobs.data]);
  // Items wait for jobs too, so rows never flash "Deleted job" or a bare run number while jobs load.
  return {
    items: jobs.data ? items : null,
    jobs: jobsById,
    jobList: jobs.data,
    error: runs.error ?? jobs.error,
    refresh: runs.refresh,
    refreshJobs: jobs.refresh,
  };
}
