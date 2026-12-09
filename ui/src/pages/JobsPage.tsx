import { AlertTriangle, CalendarClock, Play, Plus, RadioTower, Webhook } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AgentBadge, ErrorNote, PageHeader, Skeleton, StatusPill, Switch } from "@/components/ui";
import { api, type Job } from "@/lib/api";
import { describeSchedule, relativeTime, repoName } from "@/lib/format";
import { useNow, usePoll } from "@/lib/usePoll";

export function JobsPage() {
  const { data: jobs, error, refresh, setData } = usePoll(api.jobs, 5000);
  const [actionError, setActionError] = useState<string | null>(null);
  const [watchNotice, setWatchNotice] = useState<string | null>(null);
  const [checkingId, setCheckingId] = useState<number | null>(null);
  const navigate = useNavigate();
  const now = useNow();

  const runNow = async (job: Job) => {
    setActionError(null);
    setWatchNotice(null);
    if (job.kind === "agent" && job.prompt.includes("{{payload}}")) {
      navigate(`/jobs/${job.id}`);
      return;
    }
    try {
      const run = await api.runJob(job.id);
      navigate(`/runs/${run.id}`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const checkWatchNow = async (job: Job) => {
    setActionError(null);
    setWatchNotice(null);
    setCheckingId(job.id);
    try {
      const result = await api.checkWatch(job.id);
      await refresh();
      if (result.runs.length === 1 && !result.error) {
        navigate(`/runs/${result.runs[0]!.id}`);
        return;
      }
      if (result.error) {
        setActionError(`${job.name}: ${result.error}`);
      } else {
        setWatchNotice(`${job.name}: ${result.runs.length} new item${result.runs.length === 1 ? "" : "s"}, ${result.seen} already seen.`);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingId(null);
    }
  };

  const setEnabled = async (job: Job, enabled: boolean) => {
    setActionError(null);
    setData((current) => current?.map((j) => (j.id === job.id ? { ...j, enabled } : j)) ?? null);
    try {
      await api.patchJob(job.id, { enabled });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
    await refresh();
  };

  return (
    <>
      <PageHeader
        title="Jobs"
        meta="Agents that work on your repos on a schedule, from a webhook or watch, or when you run them."
        actions={
          <Link to="/jobs/new" className="btn btn-primary">
            <Plus aria-hidden className="size-4" />
            New job
          </Link>
        }
      />
      <div className="grid gap-3">
        <ErrorNote error={actionError ?? error} />
        {watchNotice && (
          <p role="status" className="rounded-[10px] border border-steel/40 bg-inkwell/60 px-3.5 py-2 text-[13px] text-bone">
            {watchNotice}
          </p>
        )}
        {jobs === null ? (
          <Skeleton />
        ) : jobs.length === 0 ? (
          <EmptyState />
        ) : (
          <ul className="divide-y divide-steel/35 overflow-hidden rounded-[14px] border border-steel/40 bg-inkwell/40">
            {jobs.map((job) => (
              <li
                key={job.id}
                className={`grid items-center gap-x-5 gap-y-2 px-4 py-3.5 transition-colors duration-150 hover:bg-inkwell/70 sm:px-5 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1.3fr)_auto_minmax(150px,1fr)_auto] ${
                  job.enabled ? "" : "opacity-60"
                }`}
              >
                <div className="min-w-0">
                  <Link to={`/jobs/${job.id}`} className="block truncate text-[15px] font-semibold hover:text-amber">
                    {job.name}
                  </Link>
                  <div className="truncate font-mono text-[12px] text-fog" title={job.repoPath}>
                    {job.kind === "command" ? job.repoPath : `${repoName(job.repoPath)} · ${job.baseRef}`}
                  </div>
                </div>

                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                  <span className="inline-flex items-center gap-1.5 text-bone">
                    <CalendarClock aria-hidden className="size-3.5 text-fog" />
                    {job.watchCommand && job.schedule ? `Checks ${describeSchedule(job.schedule).toLowerCase()}` : describeSchedule(job.schedule)}
                  </span>
                  {job.nextRunAt && <span className="text-fog">next {relativeTime(job.nextRunAt, now)}</span>}
                  {job.webhookToken && (
                    <span className="inline-flex items-center gap-1 text-fog" title="Webhook trigger on">
                      <Webhook aria-hidden className="size-3.5" />
                      Webhook
                    </span>
                  )}
                  {job.watchCommand && (
                    <span
                      className={`inline-flex items-center gap-1 ${job.watchError ? "font-semibold text-red" : "text-fog"}`}
                      title={job.watchError ?? "Watch command on"}
                    >
                      {job.watchError ? <AlertTriangle aria-hidden className="size-3.5" /> : <RadioTower aria-hidden className="size-3.5" />}
                      {job.watchError ? "Watch failing" : "Watch"}
                    </span>
                  )}
                  {job.approveRuns && <span className="text-fog">Approve first</span>}
                  {job.autoRelease && (
                    <span className="font-semibold text-amber" title="Runs that pass their check with implemented work are released without asking">
                      Releases automatically
                    </span>
                  )}
                  {job.warnings && job.warnings.length > 0 && (
                    <span className="inline-flex items-center gap-1 text-amber" title={job.warnings.join("\n")}>
                      <AlertTriangle aria-hidden className="size-3.5" />
                      Config drift
                    </span>
                  )}
                </div>

                <div>
                  {job.kind === "command" ? (
                    <span className="chip chip-mono" title={job.command ?? ""}>
                      Command
                    </span>
                  ) : (
                    <AgentBadge agent={job.effectiveAgent} inherited={job.agent === null} />
                  )}
                </div>

                <div className="flex min-w-0 items-center gap-2.5 overflow-hidden text-[13px]">
                  {job.lastRun ? (
                    <Link to={`/runs/${job.lastRun.id}`} className="flex min-w-0 items-center gap-2.5 hover:text-bone">
                      <span className="shrink-0">
                        <StatusPill status={job.lastRun.status} />
                      </span>
                      <span className="min-w-0 truncate text-fog">{relativeTime(job.lastRun.createdAt, now)}</span>
                    </Link>
                  ) : (
                    <span className="text-fog">Never run</span>
                  )}
                </div>

                <div className="flex items-center gap-3 lg:justify-end">
                  {job.watchCommand ? (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={!job.enabled || checkingId === job.id}
                      onClick={() => void checkWatchNow(job)}
                    >
                      <RadioTower aria-hidden className="size-3.5" />
                      {checkingId === job.id ? "Checking…" : "Check watch"}
                    </button>
                  ) : (
                    <button type="button" className="btn btn-ghost" onClick={() => void runNow(job)}>
                      <Play aria-hidden className="size-3.5" />
                      {job.kind === "agent" && job.prompt.includes("{{payload}}") ? "Run with payload…" : "Run now"}
                    </button>
                  )}
                  <Switch
                    checked={job.enabled}
                    label={job.enabled ? `Pause ${job.name}` : `Resume ${job.name}`}
                    onChange={(value) => void setEnabled(job, value)}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

function EmptyState() {
  return (
    <div className="rounded-[14px] border border-dashed border-steel/60 px-6 py-12 text-center">
      <CalendarClock aria-hidden className="mx-auto size-8 text-fog" />
      <h2 className="mt-3 text-[16px] font-semibold">No jobs yet</h2>
      <p className="mx-auto mt-1.5 max-w-[460px] text-[14px] text-fog">
        A job points an agent at a repository with instructions. Each run works in its own git worktree and leaves its
        changes on a branch for you to review.
      </p>
      <Link to="/jobs/new" className="btn btn-primary mt-5">
        <Plus aria-hidden className="size-4" />
        Create the first job
      </Link>
    </div>
  );
}
