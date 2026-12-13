import { isActive, type Job } from "@/lib/api";

export type JobStatusFilter = "all" | "enabled" | "paused" | "attention" | "active";
export type JobKindFilter = "all" | "agent" | "command";
export type JobSortOrder = "name" | "name_desc" | "attention" | "last_run" | "next_run" | "updated";

export const VALID_STATUS_FILTERS: readonly JobStatusFilter[] = ["all", "enabled", "paused", "attention", "active"];
export const VALID_KIND_FILTERS: readonly JobKindFilter[] = ["all", "agent", "command"];
export const VALID_SORT_ORDERS: readonly JobSortOrder[] = ["name", "name_desc", "attention", "last_run", "next_run", "updated"];

export interface JobFilters {
  query: string;
  status: JobStatusFilter;
  kind: JobKindFilter;
}

export interface FolderGroup {
  /** Folder name, or null for unfiled jobs. */
  name: string | null;
  jobs: Job[];
}

export function needsAttention(job: Job): boolean {
  if (job.watchError) return true;
  const status = job.lastRun?.status;
  return status === "failed" || status === "timed_out" || status === "awaiting_approval";
}

export function hasActiveRun(job: Job): boolean {
  return job.lastRun !== null && isActive(job.lastRun.status);
}

/** Lower score sorts earlier under "attention" ordering. */
function attentionRank(job: Job): number {
  const status = job.lastRun?.status;
  if (job.watchError || status === "failed" || status === "timed_out") return 0;
  if (status === "awaiting_approval") return 1;
  if (status === "running" || status === "queued") return 2;
  return job.enabled ? 3 : 4;
}

function timestamp(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

function compareNameAsc(a: Job, b: Job): number {
  const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  return byName !== 0 ? byName : a.id - b.id;
}

export function compareJobs(a: Job, b: Job, sort: JobSortOrder): number {
  if (sort === "name") return compareNameAsc(a, b);
  if (sort === "name_desc") return -compareNameAsc(a, b);
  if (sort === "attention") {
    const byRank = attentionRank(a) - attentionRank(b);
    if (byRank !== 0) return byRank;
    const aRun = timestamp(a.lastRun?.createdAt) ?? -Infinity;
    const bRun = timestamp(b.lastRun?.createdAt) ?? -Infinity;
    if (aRun !== bRun) return bRun - aRun;
    return compareNameAsc(a, b);
  }
  if (sort === "last_run") {
    const aRun = timestamp(a.lastRun?.createdAt) ?? -Infinity;
    const bRun = timestamp(b.lastRun?.createdAt) ?? -Infinity;
    if (aRun !== bRun) return bRun - aRun;
    return compareNameAsc(a, b);
  }
  if (sort === "next_run") {
    const aNext = timestamp(a.nextRunAt) ?? Infinity;
    const bNext = timestamp(b.nextRunAt) ?? Infinity;
    if (aNext !== bNext) return aNext - bNext;
    return compareNameAsc(a, b);
  }
  // sort === "updated"
  const aUpdated = timestamp(a.updatedAt) ?? -Infinity;
  const bUpdated = timestamp(b.updatedAt) ?? -Infinity;
  if (aUpdated !== bUpdated) return bUpdated - aUpdated;
  return compareNameAsc(a, b);
}

export function filterJobs(jobs: Job[], filters: JobFilters): Job[] {
  const tokens = filters.query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  return jobs.filter((job) => {
    if (filters.status === "enabled" && !job.enabled) return false;
    if (filters.status === "paused" && job.enabled) return false;
    if (filters.status === "attention" && !needsAttention(job)) return false;
    if (filters.status === "active" && !hasActiveRun(job)) return false;
    if (filters.kind !== "all" && job.kind !== filters.kind) return false;
    if (tokens.length > 0) {
      const haystack = [job.name, job.description ?? "", job.folder ?? "", job.repoPath, job.baseRef, job.schedule ?? "", job.command ?? "", job.prompt]
        .join(" ")
        .toLowerCase();
      if (!tokens.every((token) => haystack.includes(token))) return false;
    }
    return true;
  });
}

function compareFolderGroups(a: { name: string; jobs: Job[] }, b: { name: string; jobs: Job[] }, sort: JobSortOrder): number {
  const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  if (sort === "name") return byName;
  if (sort === "name_desc") return -byName;
  if (sort === "attention") {
    const aBest = Math.min(...a.jobs.map(attentionRank));
    const bBest = Math.min(...b.jobs.map(attentionRank));
    return aBest !== bBest ? aBest - bBest : byName;
  }
  if (sort === "last_run") {
    const aLatest = Math.max(...a.jobs.map((j) => timestamp(j.lastRun?.createdAt) ?? -Infinity));
    const bLatest = Math.max(...b.jobs.map((j) => timestamp(j.lastRun?.createdAt) ?? -Infinity));
    return aLatest !== bLatest ? bLatest - aLatest : byName;
  }
  if (sort === "next_run") {
    const aSoonest = Math.min(...a.jobs.map((j) => timestamp(j.nextRunAt) ?? Infinity));
    const bSoonest = Math.min(...b.jobs.map((j) => timestamp(j.nextRunAt) ?? Infinity));
    return aSoonest !== bSoonest ? aSoonest - bSoonest : byName;
  }
  // sort === "updated"
  const aUpdated = Math.max(...a.jobs.map((j) => timestamp(j.updatedAt) ?? -Infinity));
  const bUpdated = Math.max(...b.jobs.map((j) => timestamp(j.updatedAt) ?? -Infinity));
  return aUpdated !== bUpdated ? bUpdated - aUpdated : byName;
}

export function groupJobsByFolder(
  jobs: Job[],
  sort: JobSortOrder = "name",
): { folders: string[]; groups: FolderGroup[]; unfiledCount: number } {
  const byFolder = new Map<string, Job[]>();
  const unfiled: Job[] = [];
  for (const job of jobs) {
    if (job.folder) {
      const list = byFolder.get(job.folder) ?? [];
      list.push(job);
      byFolder.set(job.folder, list);
    } else {
      unfiled.push(job);
    }
  }
  const namedGroups = [...byFolder.entries()]
    .map(([name, list]) => ({ name, jobs: [...list].sort((a, b) => compareJobs(a, b, sort)) }))
    .sort((a, b) => compareFolderGroups(a, b, sort));
  const folders = namedGroups.map((g) => g.name);
  const groups: FolderGroup[] = [...namedGroups];
  if (unfiled.length > 0) {
    groups.push({ name: null, jobs: [...unfiled].sort((a, b) => compareJobs(a, b, sort)) });
  }
  return { folders, groups, unfiledCount: unfiled.length };
}
