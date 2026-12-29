import { History } from "lucide-react";
import { useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { OpenInPi } from "@/components/OpenInPi";
import { RunList } from "@/components/RunList";
import { ErrorNote, PageHeader, Skeleton } from "@/components/ui";
import { api, type Run } from "@/lib/api";
import { inboxPages } from "@/lib/navigation";
import { usePoll } from "@/lib/usePoll";

const FILTERS: { id: string; label: string; match: (run: Run) => boolean }[] = [
  { id: "all", label: "All", match: () => true },
  { id: "approval", label: "Needs approval", match: (run) => run.status === "awaiting_approval" && !run.heldByPi },
  { id: "active", label: "Active", match: (run) => run.status === "queued" || run.status === "running" },
  { id: "changes", label: "With changes", match: (run) => (run.commits ?? 0) > 0 },
  { id: "failed", label: "Failed", match: (run) => run.status === "failed" || run.status === "timed_out" },
];

export function RunsPage() {
  const runs = usePoll(() => api.runs(undefined, 200), 3000);
  const jobs = usePoll(api.jobs, 15000);
  // The filter lives in the URL so other pages can link to, say, the runs needing approval.
  const [params, setParams] = useSearchParams();
  const filter = FILTERS.some((f) => f.id === params.get("filter")) ? params.get("filter")! : "all";
  const setFilter = (id: string) => setParams(id === "all" ? {} : { filter: id }, { replace: true });
  const jobNames = useMemo(() => new Map(jobs.data?.map((job) => [job.id, job.name])), [jobs.data]);
  const visible = runs.data?.filter(FILTERS.find((f) => f.id === filter)!.match) ?? null;

  return (
    <>
      <PageHeader
        title="Runs"
        meta={runs.data?.length === 200 ? "Latest 200 runs" : undefined}
        tabs={{ label: "Inbox views", pages: inboxPages }}
        actions={(filter === "all" || !!visible?.length) && <OpenInPi scope="activity"
          runIds={visible?.length && filter !== "all" ? visible.map(({ id }) => id) : undefined}
          title={visible?.length && filter !== "all" ? `${visible.length} ${visible.length === 1 ? "run" : "runs"} · ${FILTERS.find((f) => f.id === filter)?.label}` : "Runs"} />}
      />
      <div className="grid min-w-0 gap-4">
          <div role="group" aria-label="Filter runs" className="segmented max-w-full flex-wrap justify-self-start">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
                {f.label}{" "}{runs.data && <span className="ml-1 tabular-nums opacity-80">{runs.data.filter(f.match).length}</span>}
              </button>
            ))}
          </div>
        <ErrorNote error={runs.error ?? jobs.error} />
        {visible === null ? (
          <Skeleton rows={5} />
        ) : visible.length === 0 ? (
          <div className="rounded-[14px] border border-dashed border-steel/60 px-6 py-12 text-center">
            <History aria-hidden className="mx-auto size-8 text-fog" />
            <p className="mt-3 text-[14px] text-fog">
              {filter === "all" ? "No runs yet. Start one from a job with Run now." : "No runs match this filter."}
            </p>
          </div>
        ) : (
          <RunList runs={visible} jobNames={jobNames} />
        )}
      </div>
    </>
  );
}
