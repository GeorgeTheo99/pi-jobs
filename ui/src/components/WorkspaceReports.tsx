import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type Coverage, type ReportDetail, type ReportSummary } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { usePoll } from "@/lib/usePoll";
import { Evidence } from "./Evidence";
import { Markdown } from "./Markdown";
import { ErrorNote, Skeleton } from "./ui";

const statusText: Record<Coverage["status"], string> = {
  passed: "Passed", failed: "Failed", partial: "Partial", blocked: "Blocked", skipped: "Skipped",
  untested: "Untested", unsupported: "Unsupported", physical: "Physical test", na: "Not applicable",
};

function coverageNote(report: ReportDetail) {
  return report.coverage.some((row) => row.status !== "passed" && row.status !== "na")
    ? <p className="text-sm text-amber">Coverage incomplete. The run outcome describes the required checks, not the whole inventory.</p>
    : null;
}

function CoverageList({ report }: { report: ReportDetail }) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [limit, setLimit] = useState(50);
  const [expanded, setExpanded] = useState<Coverage | null>(null);
  const term = query.trim().toLowerCase();
  const counts = new Map<Coverage["status"], number>();
  const rows = report.coverage.filter((row) => {
    counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
    return (!status || row.status === status) && (!term || [row.feature, row.screen, row.action, row.role, row.scenario, row.plane, row.reason]
      .some((value) => value.toLowerCase().includes(term)));
  });
  return (
    <section aria-label="Coverage" className="grid min-w-0 gap-3">
      {coverageNote(report)}
      <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_13rem]">
        <input aria-label="Search coverage" type="search" className="field" placeholder="Search feature, screen, action, role…" value={query}
          onChange={(e) => { setQuery(e.target.value); setLimit(50); }} />
        <select aria-label="Coverage status" className="field" value={status} onChange={(e) => { setStatus(e.target.value); setLimit(50); }}>
          <option value="">All statuses ({report.coverage.length})</option>
          {Array.from(counts, ([key, count]) => <option key={key} value={key}>{statusText[key]} ({count})</option>)}
        </select>
      </div>
      <p role="status" className="text-[13px] text-bone/80">
        {rows.length ? `${rows.length} of ${report.coverage.length} inventory rows · ${counts.get("passed") ?? 0} passed overall` : "No checks match. Try a different search or status."}
      </p>
      <ul className="min-w-0 divide-y divide-steel/40 border-y border-steel/40">
        {rows.slice(0, limit).map((row, i) => (
          <li key={i} className="grid min-w-0 gap-1">
            <button type="button" aria-expanded={expanded === row} onClick={() => setExpanded(expanded === row ? null : row)}
              className="grid min-w-0 gap-1 rounded-md px-2 py-3 text-left hover:bg-inkwell/60 aria-expanded:bg-inkwell/60 sm:grid-cols-[8rem_minmax(0,1fr)_auto] sm:gap-4">
              <span className={`text-[13px] font-semibold ${row.status === "failed" ? "text-coral" : row.status === "passed" ? "text-green" : "text-amber"}`}>{statusText[row.status]}</span>
              <span className="grid text-[14px] wrap-anywhere">
                <span className="font-semibold">{[row.feature, row.screen, row.action].filter(Boolean).join(" / ")}</span>
                <span className="text-[13px] text-bone/80">{[row.plane, row.role, row.scenario].filter(Boolean).join(" · ")}</span>
              </span>
              <span className="text-xs text-bone/75">{row.evidence.length ? `${row.evidence.length} file${row.evidence.length === 1 ? "" : "s"} · ` : ""}{expanded === row ? "Hide" : "Details"}</span>
            </button>
            {expanded === row && <div className="grid min-w-0 gap-3 pb-4 text-[13px] wrap-anywhere">
              {row.reason && <p>{row.reason}</p>}
              {row.evidence.length ? <Evidence jobId={report.jobId} runId={report.runId} files={row.evidence} /> : <p className="text-fog">No evidence attached.</p>}
            </div>}
          </li>
        ))}
      </ul>
      {rows.length > limit && <button className="btn btn-ghost justify-self-start" onClick={() => setLimit(limit + 50)}>Show {Math.min(rows.length - limit, 50)} more</button>}
    </section>
  );
}

function ReportBody({ report, coverage }: { report: ReportSummary; coverage: boolean }) {
  const { data, error } = usePoll(() => api.report(report.jobId, report.runId), null, [report]);
  if (error) return <ErrorNote error={error} />;
  if (!data) return <Skeleton />;
  if (coverage) return <CoverageList report={data} />;
  return <>
    {coverageNote(data)}
    <Evidence jobId={data.jobId} runId={data.runId} files={data.artifacts} />
    {data.markdown ? <Markdown className="min-w-0 wrap-anywhere" text={data.markdown} /> : <p className="text-sm text-fog">Report text is no longer available.</p>}
  </>;
}

export function WorkspaceReports({ reports, coverage }: { reports: ReportSummary[]; coverage: boolean }) {
  const [params, setParams] = useSearchParams();
  const options = coverage ? reports.filter((r) => r.coverageCount > 0) : reports;
  const report = params.has("run") ? options.find((r) => r.runId === Number(params.get("run"))) : options[0];
  if (!report) return <p className="text-sm text-bone/80">
    {!options.length
      ? coverage ? "No reports include coverage yet." : "No reports published yet."
      : coverage ? "Coverage is unavailable." : "Report unavailable."}{" "}
    {!options.length && <Link className="text-amber hover:underline" to="?view=workspace">View workspace</Link>}
    {options.length > 0 && <Link className="text-amber hover:underline" to={`?view=${coverage ? "coverage" : "reports"}`}>Show latest</Link>}
  </p>;
  return (
    <div className="grid min-w-0 gap-4">
      <select className="field min-w-0 truncate pr-6" aria-label="Report by run" value={report.runId}
        onChange={(e) => setParams({ view: coverage ? "coverage" : "reports", run: e.target.value })}>
        {options.map((r) => <option key={r.runId} value={r.runId}>#{r.runId} · {dateTime(r.createdAt)} · {r.title} ({r.outcome})</option>)}
      </select>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
        <h2 className="section-heading min-w-0 wrap-anywhere">{report.title}</h2>
        <span className={`font-semibold capitalize ${report.outcome === "passed" ? "text-green" : "text-amber"}`}>{report.coverageCount && report.outcome === "passed" ? "Required checks passed" : report.outcome}</span>
        <Link className="text-bone/80 hover:underline" to={`/runs/${report.runId}`}>Run #{report.runId}</Link>
        {(coverage || report.coverageCount > 0) && <Link className="font-semibold text-amber hover:underline" to={`?view=${coverage ? "reports" : "coverage"}&run=${report.runId}`}>
          {coverage ? "Read report" : `Coverage (${report.coverageCount})`}
        </Link>}
      </div>
      <ReportBody key={report.runId} report={report} coverage={coverage} />
    </div>
  );
}
