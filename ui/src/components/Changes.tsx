import { AlertTriangle, CheckCircle2, ChevronRight, FileCode2, Search, XCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { CopyButton, ErrorNote, Skeleton } from "@/components/ui";
import { api, type ChangedFile, type Job, type Run, type RunChanges } from "@/lib/api";

/** Files expand by default only while the whole patch is small enough to read at a glance. */
const OPEN_BY_DEFAULT_BYTES = 40_000;
const OPEN_BY_DEFAULT_FILES = 3;
/** Longer file diffs start closed, even on a small patch. */
const LONG_FILE_LINES = 400;

function diffAnchorId(path: string): string {
  return `diff-file-${path.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

/**
 * A run's changed files with their diffs, a clickable file navigator, executed check status, and
 * git commands to review the branch.
 */
export function Changes({
  run,
  job,
  wholeBranch = false,
  shipped = false,
  touchedHooks = [],
  focusFile = null,
  onFilesLoaded,
}: {
  run: Run;
  job: Job | null;
  wholeBranch?: boolean;
  shipped?: boolean;
  touchedHooks?: string[];
  focusFile?: { path: string; seq: number } | null;
  onFilesLoaded?: (files: ChangedFile[]) => void;
}) {
  const followUp = run.followUpOf !== null;
  // On an item's page the whole branch is what gets merged, so it comes first.
  const [sinceBase, setSinceBase] = useState(wholeBranch && followUp);
  // Results are kept with the request they answer, so a stale one is never shown for another.
  const request = `${run.id}:${run.headCommit}:${sinceBase}`;
  const [loaded, setLoaded] = useState<{ request: string; changes: RunChanges | null; error: Error | null } | null>(null);
  const changes = loaded?.request === request ? loaded.changes : null;
  const error = loaded?.request === request ? loaded.error : null;

  useEffect(() => {
    let stale = false;
    api.changes(run.id, sinceBase).then(
      (result) => {
        if (stale) return;
        setLoaded({ request, changes: result, error: null });
        onFilesLoaded?.(result.files);
      },
      (err: unknown) => {
        if (stale) return;
        setLoaded({ request, changes: null, error: err instanceof Error ? err : new Error(String(err)) });
        onFilesLoaded?.([]);
      },
    );
    return () => {
      stale = true;
    };
  }, [run.id, sinceBase, request, onFilesLoaded]);

  const totals = changes?.files.reduce(
    (sum, file) => ({ additions: sum.additions + (file.additions ?? 0), deletions: sum.deletions + (file.deletions ?? 0) }),
    { additions: 0, deletions: 0 },
  );
  const commits = run.commits ?? 0;

  return (
    <section id="changes" tabIndex={-1} aria-labelledby="changes-title" className="grid scroll-mt-6 gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <h2 id="changes-title" className="section-heading">
          Changes &amp; executed checks
          <span className="ml-2 text-[13px] font-medium text-fog">
            {/* A run's commit count covers its own commits, not the whole branch's. */}
            {!sinceBase && `${commits} commit${commits === 1 ? "" : "s"}`}
            {changes && `${sinceBase ? "" : " · "}${changes.files.length} file${changes.files.length === 1 ? "" : "s"}`}
            {totals && (
              <>
                {" · "}
                <span className="text-green">+{totals.additions}</span> <span className="text-red">−{totals.deletions}</span>
              </>
            )}
          </span>
        </h2>
        {followUp && (
          <div role="group" aria-label="Which changes" className="segmented">
            <button type="button" aria-pressed={sinceBase} onClick={() => setSinceBase(true)}>
              Whole branch
            </button>
            <button type="button" aria-pressed={!sinceBase} onClick={() => setSinceBase(false)}>
              Run #{run.id} only
            </button>
          </div>
        )}
      </div>

      {run.merged && (
        <p className="flex items-center gap-2 text-[13px] text-violet">
          <span aria-hidden className="size-1.5 rounded-full bg-violet" />
          Merged into {baseBranch(job)}.
        </p>
      )}

      <div
        id="checks"
        tabIndex={-1}
        className={`flex flex-wrap items-start gap-2.5 rounded-[10px] border px-3.5 py-2.5 text-[13px] scroll-mt-6 ${
          run.checkStatus === "passed"
            ? "border-green/35 bg-green/10 text-green"
            : run.checkStatus === "failed"
              ? "border-red/45 bg-red/10 text-red"
              : "border-amber/40 bg-amber/10 text-amber"
        }`}
      >
        {run.checkStatus === "passed" ? (
          <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
        ) : run.checkStatus === "failed" ? (
          <XCircle aria-hidden className="mt-0.5 size-4 shrink-0" />
        ) : (
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
        )}
        <div className="min-w-0 flex-1 leading-snug">
          {run.checkStatus ? (
            <>
              <strong className="font-semibold">
                {run.checkStatus === "passed" ? "Executed by pi-jobs: Check passed" : "Executed by pi-jobs: Check failed"}
              </strong>
              {job?.checkCommand && (
                <>
                  {": "}
                  <code className="font-mono text-[12.5px] break-all text-bone">{job.checkCommand}</code>
                </>
              )}
            </>
          ) : job?.checkCommand ? (
            <>
              <strong className="font-semibold">Executed by pi-jobs: Check did not run</strong>{" "}
              (<code className="font-mono text-[12.5px] break-all text-bone">{job.checkCommand}</code>). Results mentioned in the agent report above are self-reported, not verified by pi-jobs.
            </>
          ) : (
            <>
              <strong className="font-semibold">No check configured:</strong> that the tests pass is the agent&apos;s word. Claims in the report above are agent-reported, not executed by pi-jobs. Add a check command to the job.
            </>
          )}
        </div>
      </div>

      <ErrorNote error={error} />
      {!changes && !error ? (
        <Skeleton rows={2} />
      ) : (
        changes && <FileList changes={changes} touchedHooks={touchedHooks} focusFile={focusFile} />
      )}
      {changes?.truncated && (
        <p className="text-[13px] text-fog">The diff is too large to show in full. Review the rest with the commands below.</p>
      )}
      <GitCommands run={run} job={job} shipped={shipped} />
    </section>
  );
}

/** Tests and docs after the code they cover. */
const SUPPORTING = /(^|\/)(tests?|__tests__|docs?)\/|\.(test|spec)\.[^/]+$|\.md$/i;

function FileList({
  changes,
  touchedHooks,
  focusFile,
}: {
  changes: RunChanges;
  touchedHooks: string[];
  focusFile: { path: string; seq: number } | null;
}) {
  const files = useMemo(() => {
    const patches = splitPatch(changes.patch);
    // Paired before sorting: patches follow git's order.
    return changes.files
      .map((file, index) => ({ file, patch: patches[index] ?? "", index }))
      .sort((a, b) => Number(SUPPORTING.test(a.file.path)) - Number(SUPPORTING.test(b.file.path)) || a.index - b.index);
  }, [changes]);

  const wide = typeof window !== "undefined" && window.matchMedia?.("(min-width: 640px)").matches;
  const small = changes.patch.length < OPEN_BY_DEFAULT_BYTES;
  const [openSet, setOpenSet] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    files.forEach(({ file, patch }, position) => {
      if (Boolean(wide) && small && position < OPEN_BY_DEFAULT_FILES && patch.split("\n").length < LONG_FILE_LINES) {
        initial.add(file.path);
      }
    });
    return initial;
  });
  const [filterText, setFilterText] = useState("");
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [lastFocusSeq, setLastFocusSeq] = useState(0);
  const hookSet = useMemo(() => new Set(touchedHooks), [touchedHooks]);

  if (focusFile && focusFile.seq !== lastFocusSeq) {
    setLastFocusSeq(focusFile.seq);
    if (!openSet.has(focusFile.path)) {
      const next = new Set(openSet);
      next.add(focusFile.path);
      setOpenSet(next);
    }
    setHighlighted(focusFile.path);
  }

  const scrollToFile = (path: string) => {
    window.requestAnimationFrame(() => {
      const el = document.getElementById(diffAnchorId(path));
      el?.scrollIntoView?.({ block: "start", behavior: "smooth" });
      el?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    });
  };

  const jumpToFile = (path: string) => {
    setOpenSet((current) => {
      if (current.has(path)) return current;
      const next = new Set(current);
      next.add(path);
      return next;
    });
    setHighlighted(path);
    scrollToFile(path);
  };

  useEffect(() => {
    if (!focusFile) return;
    scrollToFile(focusFile.path);
  }, [focusFile]);

  const trimmed = filterText.trim().toLowerCase();
  const visibleFiles = useMemo(
    () => (trimmed ? files.filter(({ file }) => file.path.toLowerCase().includes(trimmed) || file.oldPath?.toLowerCase().includes(trimmed)) : files),
    [files, trimmed],
  );
  const allOpen = visibleFiles.length > 0 && visibleFiles.every(({ file }) => openSet.has(file.path));

  const toggleAll = () => {
    setOpenSet((current) => {
      const next = new Set(current);
      if (allOpen) {
        for (const { file } of visibleFiles) next.delete(file.path);
      } else {
        for (const { file } of visibleFiles) next.add(file.path);
      }
      return next;
    });
  };

  const toggleOne = (path: string) => {
    setOpenSet((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <div className="grid gap-3">
      {files.length > 0 && (
        <nav
          aria-label="Changed files navigator"
          className="grid gap-2 rounded-[12px] border border-steel/40 bg-inkwell/45 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-bone">
              <FileCode2 aria-hidden className="size-3.5 text-amber" />
              Changed files ({files.length})
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {files.length > 3 && (
                <div className="relative">
                  <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-fog" />
                  <input
                    type="search"
                    aria-label="Filter changed files"
                    placeholder="Filter files…"
                    value={filterText}
                    onChange={(e) => setFilterText(e.target.value)}
                    className="field !min-h-[30px] !w-[180px] !py-1 !pr-2.5 !pl-8 !text-[12.5px]"
                  />
                </div>
              )}
              {files.length > 1 && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={toggleAll}>
                  {allOpen ? "Collapse all" : "Expand all"}
                </button>
              )}
            </div>
          </div>

          {visibleFiles.length === 0 ? (
            <p className="text-[12.5px] text-fog">
              No changed files match “{filterText}”.{" "}
              <button type="button" className="font-semibold text-amber hover:underline" onClick={() => setFilterText("")}>
                Clear filter
              </button>
            </p>
          ) : (
            <ul className="grid max-h-56 gap-1 overflow-y-auto pr-1">
              {visibleFiles.map(({ file, index }) => {
                const isHook = hookSet.has(file.path);
                const isOpen = openSet.has(file.path);
                return (
                  <li key={`nav-${file.path}-${index}`}>
                    <button
                      type="button"
                      onClick={() => jumpToFile(file.path)}
                      className={`flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors hover:bg-channel ${
                        highlighted === file.path ? "bg-channel text-bone" : "text-bone/90"
                      }`}
                    >
                      <span
                        className="w-4 shrink-0 font-mono text-[11.5px] font-bold text-fog"
                        title={STATUS_LABELS[file.status] ?? file.status}
                      >
                        {file.status}
                      </span>
                      <span className="min-w-0 flex-1 font-mono break-all text-bone">
                        {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                      </span>
                      {isHook && (
                        <span className="chip border border-amber/45 text-amber" title="Touches check or hook file">
                          check/hook
                        </span>
                      )}
                      <span className="shrink-0 font-mono text-[12px] tabular-nums">
                        {file.additions === null ? (
                          <span className="text-fog">binary</span>
                        ) : (
                          <>
                            <span className="text-green">+{file.additions}</span>{" "}
                            <span className="text-red">−{file.deletions}</span>
                          </>
                        )}
                      </span>
                      <span className="shrink-0 text-[11.5px] text-fog">{isOpen ? "Open" : "Jump"}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>
      )}

      <ul className="grid gap-2">
        {visibleFiles.map(({ file, patch, index }) => (
          <FileDiff
            key={`${file.path}-${index}`}
            file={file}
            patch={patch}
            open={openSet.has(file.path)}
            highlighted={highlighted === file.path}
            isHook={hookSet.has(file.path)}
            onToggle={() => toggleOne(file.path)}
          />
        ))}
      </ul>
    </div>
  );
}

const STATUS_LABELS: Record<string, string> = { A: "Added", M: "Modified", D: "Deleted", R: "Renamed", C: "Copied", T: "Type changed" };

function FileDiff({
  file,
  patch,
  open,
  highlighted,
  isHook,
  onToggle,
}: {
  file: ChangedFile;
  patch: string;
  open: boolean;
  highlighted: boolean;
  isHook: boolean;
  onToggle: () => void;
}) {
  const hunks = patch.slice(patch.search(/^@@/m) === -1 ? patch.length : patch.search(/^@@/m));
  return (
    <li
      id={diffAnchorId(file.path)}
      className={`scroll-mt-6 overflow-hidden rounded-[12px] border ${
        highlighted ? "border-amber/70" : isHook ? "border-amber/45" : "border-steel/35"
      }`}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex min-h-11 w-full items-center gap-2.5 bg-inkwell/50 px-3.5 py-2 text-left hover:bg-inkwell"
      >
        <ChevronRight aria-hidden className={`size-3.5 shrink-0 text-fog transition-transform duration-150 ${open ? "rotate-90" : ""}`} />
        <span aria-hidden className="w-4 shrink-0 font-mono text-[12px] font-bold text-fog" title={STATUS_LABELS[file.status] ?? file.status}>
          {file.status}
        </span>
        <span className="sr-only">{STATUS_LABELS[file.status] ?? file.status}:</span>
        <span className="min-w-0 flex-1 font-mono text-[12.5px] break-all text-bone" title={file.path}>
          {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        </span>
        {isHook && (
          <span className="chip shrink-0 border border-amber/45 text-amber">check/hook</span>
        )}
        <span className="shrink-0 font-mono text-[12px] tabular-nums">
          {file.additions === null ? (
            <span className="text-fog">binary</span>
          ) : (
            <>
              <span className="text-green">+{file.additions}</span> <span className="text-red">−{file.deletions}</span>
            </>
          )}
        </span>
      </button>
      {open && (
        <div className="diff-view overflow-x-auto border-t border-steel/30">
          {hunks ? (
            <pre>
              {hunks.split("\n").map((line, n) => (
                <span key={n} className={lineClass(line)}>
                  {line || " "}
                  {"\n"}
                </span>
              ))}
            </pre>
          ) : (
            <p className="px-3.5 py-2.5 text-[12.5px] text-fog">No text changes to show.</p>
          )}
        </div>
      )}
    </li>
  );
}

function lineClass(line: string): string {
  if (line.startsWith("@@")) return "diff-hunk";
  if (line.startsWith("+")) return "diff-add";
  if (line.startsWith("-")) return "diff-del";
  return "";
}

/** One patch chunk per file, in git's order (the same order as the file list). */
function splitPatch(patch: string): string[] {
  return patch.split(/^(?=diff --git )/m).filter((chunk) => chunk.startsWith("diff --git "));
}

function baseBranch(job: Job | null): string {
  return job ? job.baseRef.replace(/^origin\//, "") : "the base branch";
}

function GitCommands({ run, job, shipped }: { run: Run; job: Job | null; shipped: boolean }) {
  if (!run.branch || !job) return null;
  const repo = quote(job.repoPath);
  const base = baseBranch(job);
  const rows = [
    { label: "Branch", value: run.branch },
    { label: "Review in a terminal", value: `git -C ${repo} log --stat ${run.baseCommit?.slice(0, 12) ?? base}..${run.branch}` },
    { label: "Merge", value: `git -C ${repo} switch ${base} && git -C ${repo} merge --no-ff ${run.branch}` },
    { label: "Push (deploys where pushing deploys)", value: `git -C ${repo} push origin ${base}` },
  ];
  if (shipped) rows.splice(2);
  if (run.pushedTo) rows.splice(1, 0, { label: "Fetch on another machine", value: `git fetch ${run.pushedTo} ${run.branch}` });
  return (
    <details className="group rounded-[12px] border border-steel/30">
      <summary className="flex min-h-11 cursor-pointer items-center px-4 text-[13px] font-semibold text-fog hover:text-bone">
        Git commands
      </summary>
      <div className="grid gap-px border-t border-steel/30">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center gap-3 bg-inkwell/40 px-4 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] text-fog">{row.label}</div>
              <div className="font-mono text-[12px] break-all text-bone" title={row.value}>
                {row.value}
              </div>
            </div>
            <CopyButton value={row.value} />
          </div>
        ))}
        <p className="bg-inkwell/40 px-4 py-2.5 text-[12.5px] text-fog">
          {shipped
            ? "This item is already out. These commands are for looking back at the branch."
            : "Approve & release merges and releases it for you. To do it by hand instead: merge, run the app's checks, then push."}
        </p>
      </div>
    </details>
  );
}

function quote(value: string): string {
  return /^[\w./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}
