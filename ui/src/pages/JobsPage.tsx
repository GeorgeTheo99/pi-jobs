import {
  AlertTriangle,
  ArrowUpDown,
  CalendarClock,
  Check,
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  FolderX,
  Pencil,
  Play,
  Plus,
  RadioTower,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useId, useMemo, useState, type DragEvent, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AgentSelect } from "@/components/AgentSelect";
import { SideChat } from "@/components/SideChat";
import { ErrorNote, PageHeader, Skeleton, StatusPill, Switch } from "@/components/ui";
import { api, type AgentId, type Job } from "@/lib/api";
import { setCachedChat } from "@/lib/chatState";
import { describeSchedule, relativeTime, repoName } from "@/lib/format";
import {
  AI_ORGANIZE_PRESETS,
  VALID_KIND_FILTERS,
  VALID_SORT_ORDERS,
  VALID_STATUS_FILTERS,
  aiOrganizeSuggestions,
  buildAiOrganizePrompt,
  compareJobs,
  filterJobs,
  groupJobsByFolder,
  type AiOrganizeScope,
  type JobKindFilter,
  type JobSortOrder,
  type JobStatusFilter,
} from "@/lib/jobs";
import { useNow, usePoll, useRefreshOnChange } from "@/lib/usePoll";

const COLLAPSED_KEY = "pi-jobs-collapsed-folders";
const SORT_KEY = "pi-jobs-sort-order";
const AI_ORGANIZE_CHAT_KEY = "pi-jobs-organize-chat";
const UNFILED_PARAM = "__unfiled__";
const UNFILED_COLLAPSE_KEY = "__unfiled__";

function readAiOrganizeChatId(): number | null {
  try {
    const raw = typeof localStorage?.getItem === "function" ? localStorage.getItem(AI_ORGANIZE_CHAT_KEY) : null;
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

function writeAiOrganizeChatId(id: number | null): void {
  try {
    if (id === null) {
      if (typeof localStorage?.removeItem === "function") localStorage.removeItem(AI_ORGANIZE_CHAT_KEY);
    } else if (typeof localStorage?.setItem === "function") {
      localStorage.setItem(AI_ORGANIZE_CHAT_KEY, String(id));
    }
  } catch {
    // Ignore storage errors.
  }
}

function readCollapsed(): Set<string> {
  try {
    const raw = typeof localStorage?.getItem === "function" ? localStorage.getItem(COLLAPSED_KEY) : null;
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function writeCollapsed(set: Set<string>): void {
  try {
    if (typeof localStorage?.setItem === "function") localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...set]));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function readSavedSort(): JobSortOrder {
  try {
    const raw = typeof localStorage?.getItem === "function" ? localStorage.getItem(SORT_KEY) : null;
    if (raw && (VALID_SORT_ORDERS as readonly string[]).includes(raw)) return raw as JobSortOrder;
  } catch {
    // Ignore storage errors.
  }
  return "name";
}

function writeSavedSort(sort: JobSortOrder): void {
  try {
    if (typeof localStorage?.setItem === "function") localStorage.setItem(SORT_KEY, sort);
  } catch {
    // Ignore storage errors.
  }
}

export function JobsPage() {
  const { data: jobs, error, refresh, setData } = usePoll(api.jobs, 5000);
  useRefreshOnChange(refresh);
  const [params, setParams] = useSearchParams();
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [checkingId, setCheckingId] = useState<number | null>(null);

  // Saved sort preference (URL ?sort= overrides if present)
  const [savedSort, setSavedSort] = useState<JobSortOrder>(readSavedSort);

  // Folder UI state
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);
  const [movingJobId, setMovingJobId] = useState<number | null>(null);
  const [rowFolderInput, setRowFolderInput] = useState("");
  const [savingMove, setSavingMove] = useState(false);

  // Inline folder rename state
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");

  // Bulk organize mode
  const [organizing, setOrganizing] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkFolder, setBulkFolder] = useState("");

  // AI organize panel & prompt state
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const [aiChatId, setAiChatIdState] = useState<number | null>(readAiOrganizeChatId);
  const [aiScopeChoice, setAiScopeChoice] = useState<AiOrganizeScope | null>(null);
  const [aiGuidance, setAiGuidance] = useState("");
  const [aiAgent, setAiAgent] = useState<AgentId | null>(null);
  const [startingAi, setStartingAi] = useState(false);
  const setAiChatId = useCallback((id: number | null) => {
    writeAiOrganizeChatId(id);
    setAiChatIdState(id);
  }, []);
  const closeAiPanel = useCallback(() => setAiPanelOpen(false), []);
  const refreshJobs = useCallback(() => {
    void refresh();
  }, [refresh]);

  // Drag and drop state
  const [draggingJobId, setDraggingJobId] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const folderDatalistId = useId();
  const navigate = useNavigate();
  const now = useNow();

  // Filter & sort state derived from URL search params
  const query = params.get("q") ?? "";
  const rawStatus = params.get("status");
  const statusFilter: JobStatusFilter =
    rawStatus && (VALID_STATUS_FILTERS as readonly string[]).includes(rawStatus) ? (rawStatus as JobStatusFilter) : "all";
  const rawKind = params.get("kind");
  const kindFilter: JobKindFilter =
    rawKind && (VALID_KIND_FILTERS as readonly string[]).includes(rawKind) ? (rawKind as JobKindFilter) : "all";
  const rawSort = params.get("sort");
  const sortOrder: JobSortOrder =
    rawSort && (VALID_SORT_ORDERS as readonly string[]).includes(rawSort) ? (rawSort as JobSortOrder) : savedSort;

  const updateParam = (key: string, value: string | null) => {
    setParams(
      (prev) => {
        const updated = new URLSearchParams(prev);
        if (value === null || value === "") updated.delete(key);
        else updated.set(key, value);
        return updated;
      },
      { replace: true },
    );
  };

  const setSortOrder = (next: JobSortOrder) => {
    setSavedSort(next);
    writeSavedSort(next);
    updateParam("sort", next === "name" ? null : next);
  };

  // All folders across all jobs (for datalists, quick-move pills, and knowing whether folder UI is active)
  const allFolders = useMemo(
    () =>
      [...new Set((jobs ?? []).map((j) => j.folder).filter((f): f is string => Boolean(f)))].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "base" }),
      ),
    [jobs],
  );
  const hasFolders = allFolders.length > 0;

  const filteredJobs = useMemo(
    () => filterJobs(jobs ?? [], { query, status: statusFilter, kind: kindFilter }),
    [jobs, query, statusFilter, kindFilter],
  );

  const sortedFlatJobs = useMemo(
    () => [...filteredJobs].sort((a, b) => compareJobs(a, b, sortOrder)),
    [filteredJobs, sortOrder],
  );

  const { groups, unfiledCount } = useMemo(() => groupJobsByFolder(filteredJobs, sortOrder), [filteredJobs, sortOrder]);
  const countsByFolder = useMemo(() => {
    const map = new Map<string, number>();
    for (const g of groups) {
      if (g.name !== null) map.set(g.name, g.jobs.length);
    }
    return map;
  }, [groups]);

  const rawFolderParam = params.get("folder");
  const activeFolderFilter: string | null =
    rawFolderParam === UNFILED_PARAM
      ? (jobs ?? []).some((j) => j.folder === null)
        ? UNFILED_PARAM
        : null
      : rawFolderParam && allFolders.includes(rawFolderParam)
        ? rawFolderParam
        : null;

  const hasNonFolderFilter = Boolean(query.trim()) || statusFilter !== "all" || kindFilter !== "all";
  const hasAnyFilter = hasNonFolderFilter || activeFolderFilter !== null;

  const clearAllFilters = () => {
    setParams(
      (prev) => {
        const updated = new URLSearchParams(prev);
        updated.delete("q");
        updated.delete("status");
        updated.delete("kind");
        updated.delete("folder");
        return updated;
      },
      { replace: true },
    );
  };

  // Folder tabs: when unfiltered show all folders; when filtered show matching folders (plus active tab)
  const tabFolders = useMemo(() => {
    if (!hasNonFolderFilter) return allFolders;
    return allFolders.filter((f) => (countsByFolder.get(f) ?? 0) > 0 || activeFolderFilter === f);
  }, [allFolders, countsByFolder, hasNonFolderFilter, activeFolderFilter]);

  const visibleGroups = useMemo(() => {
    if (!activeFolderFilter) return groups;
    if (activeFolderFilter === UNFILED_PARAM) return groups.filter((g) => g.name === null);
    return groups.filter((g) => g.name === activeFolderFilter);
  }, [groups, activeFolderFilter]);

  const visibleJobs = useMemo(
    () => (hasFolders ? visibleGroups.flatMap((g) => g.jobs) : sortedFlatJobs),
    [hasFolders, visibleGroups, sortedFlatJobs],
  );

  const activeSelected = useMemo(() => {
    const validIds = new Set((jobs ?? []).map((j) => j.id));
    return new Set([...selectedIds].filter((id) => validIds.has(id)));
  }, [jobs, selectedIds]);

  const selectedJobs = useMemo(
    () => (jobs ?? []).filter((j) => activeSelected.has(j.id)),
    [jobs, activeSelected],
  );
  const totalUnfiledCount = useMemo(() => (jobs ?? []).filter((j) => j.folder === null).length, [jobs]);
  const pausedCount = useMemo(() => (jobs ?? []).filter((j) => !j.enabled).length, [jobs]);
  const aiScope: AiOrganizeScope =
    aiScopeChoice === "selected" && activeSelected.size > 0
      ? "selected"
      : aiScopeChoice === "unfiled" && hasFolders && totalUnfiledCount > 0
        ? "unfiled"
        : aiScopeChoice === "all"
          ? "all"
          : activeSelected.size > 0
            ? "selected"
            : "all";
  const aiSuggestions = useMemo(
    () => aiOrganizeSuggestions({ hasFolders, unfiledCount: totalUnfiledCount, pausedCount }),
    [hasFolders, totalUnfiledCount, pausedCount],
  );

  const toggleCollapsed = (key: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeCollapsed(next);
      return next;
    });
  };

  const runNow = async (job: Job) => {
    setActionError(null);
    setNotice(null);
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
    setNotice(null);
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
        setNotice(`${job.name}: ${result.runs.length} new item${result.runs.length === 1 ? "" : "s"}, ${result.seen} already seen.`);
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

  const moveJobToFolder = async (job: Job, target: string | null) => {
    const cleaned = target?.trim() ? target.trim().replace(/\s+/g, " ") : null;
    if (cleaned === job.folder) {
      setMovingJobId(null);
      return;
    }
    setActionError(null);
    setNotice(null);
    setSavingMove(true);
    setData((current) => current?.map((j) => (j.id === job.id ? { ...j, folder: cleaned } : j)) ?? null);
    try {
      await api.patchJob(job.id, { folder: cleaned });
      setMovingJobId(null);
      setRowFolderInput("");
      setNotice(cleaned ? `Moved "${job.name}" to ${cleaned}.` : `Removed "${job.name}" from its folder.`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMove(false);
      await refresh();
    }
  };

  const moveSelectedToFolder = async (target: string | null) => {
    const cleaned = target?.trim() ? target.trim().replace(/\s+/g, " ") : null;
    const ids = [...activeSelected];
    if (ids.length === 0) return;
    setActionError(null);
    setNotice(null);
    setSavingMove(true);
    try {
      const res = await api.organizeJobs(ids.map((jobId) => ({ jobId, folder: cleaned })));
      setSelectedIds(new Set());
      if (cleaned) setBulkFolder("");
      setNotice(
        res.changed === 0
          ? "Selected jobs were already there."
          : cleaned
            ? `Moved ${res.changed} job${res.changed === 1 ? "" : "s"} to ${cleaned}.`
            : `Removed ${res.changed} job${res.changed === 1 ? "" : "s"} from folders.`,
      );
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMove(false);
    }
  };

  const submitRenameFolder = async (event: FormEvent, from: string) => {
    event.preventDefault();
    const to = renameValue.trim().replace(/\s+/g, " ");
    if (!to) {
      setActionError("Enter a folder name, or use Remove folder to unfile its jobs.");
      return;
    }
    if (to === from) {
      setRenamingFolder(null);
      return;
    }
    setActionError(null);
    setNotice(null);
    setSavingMove(true);
    try {
      const merging = allFolders.includes(to);
      const res = await api.renameFolder(from, to);
      setRenamingFolder(null);
      setRenameValue("");
      if (activeFolderFilter === from) updateParam("folder", to);
      setNotice(
        merging
          ? `Merged "${from}" into "${to}" (${res.changed} job${res.changed === 1 ? "" : "s"}).`
          : `Renamed folder "${from}" to "${to}".`,
      );
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMove(false);
    }
  };

  const removeFolder = async (folder: string, count: number) => {
    if (!window.confirm(`Remove folder "${folder}"? Its ${count} job${count === 1 ? "" : "s"} will stay as unfiled.`)) return;
    setActionError(null);
    setNotice(null);
    setSavingMove(true);
    try {
      await api.renameFolder(folder, null);
      if (activeFolderFilter === folder) updateParam("folder", null);
      setNotice(`Removed folder "${folder}".`);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMove(false);
    }
  };

  const toggleSelect = (jobId: number, checked: boolean) => {
    setAiScopeChoice(null);
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(jobId);
      else next.delete(jobId);
      return next;
    });
  };

  const startAiOrganize = async () => {
    if (startingAi || !jobs || jobs.length === 0) return;
    setActionError(null);
    setNotice(null);
    setStartingAi(true);
    try {
      const message = buildAiOrganizePrompt({
        scope: aiScope,
        selectedJobs,
        guidance: aiGuidance,
      });
      const created = await api.createChat(message, {
        intent: "triage",
        ...(aiAgent ? { agent: aiAgent } : {}),
      });
      setCachedChat(created);
      setAiChatId(created.id);
      setAiPanelOpen(true);
      setAiGuidance("");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingAi(false);
    }
  };

  const onDragStartJob = (event: DragEvent, jobId: number) => {
    setDraggingJobId(jobId);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", String(jobId));
  };

  const onDragEndJob = () => {
    setDraggingJobId(null);
    setDropTarget(null);
  };

  const onDropIntoFolder = (event: DragEvent, targetFolder: string | null) => {
    event.preventDefault();
    const rawId = event.dataTransfer.getData("text/plain") || String(draggingJobId ?? "");
    const jobId = Number(rawId);
    setDraggingJobId(null);
    setDropTarget(null);
    const job = jobs?.find((j) => j.id === jobId);
    if (job) void moveJobToFolder(job, targetFolder);
  };

  const newJobHref =
    activeFolderFilter && activeFolderFilter !== UNFILED_PARAM
      ? `/jobs/new?folder=${encodeURIComponent(activeFolderFilter)}`
      : "/jobs/new";
  const allVisibleSelected = visibleJobs.length > 0 && visibleJobs.every((j) => activeSelected.has(j.id));

  const renderJobRow = (job: Job) => {
    const isMoving = movingJobId === job.id;
    const isChecked = activeSelected.has(job.id);
    return (
      <li
        key={job.id}
        draggable={!organizing && !isMoving}
        onDragStart={(e) => onDragStartJob(e, job.id)}
        onDragEnd={onDragEndJob}
        className={`transition-colors duration-150 hover:bg-inkwell/70 ${job.enabled ? "" : "opacity-60"} ${
          draggingJobId === job.id ? "opacity-40" : ""
        }`}
      >
        <div className="grid items-center gap-x-5 gap-y-2 px-4 py-3.5 sm:px-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1.2fr)_minmax(140px,0.9fr)_auto]">
          <div className="flex min-w-0 items-center gap-3">
            {organizing && (
              <label className="tick">
                <input
                  type="checkbox"
                  checked={isChecked}
                  aria-label={`Select ${job.name}`}
                  onChange={(e) => toggleSelect(job.id, e.target.checked)}
                />
              </label>
            )}
            <div className="min-w-0 flex-1">
              <Link to={`/jobs/${job.id}`} className="block truncate text-[15px] font-semibold hover:text-amber">
                {job.name}
              </Link>
              {job.description && <p className="mt-0.5 line-clamp-2 text-[13px] leading-snug break-words text-bone/80">{job.description}</p>}
              <div className="truncate font-mono text-[12px] text-fog" title={job.repoPath}>
                {job.kind === "command" ? `Command · ${repoName(job.repoPath)}` : `${repoName(job.repoPath)} · ${job.baseRef}`}
              </div>
            </div>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
            <span className="inline-flex items-center gap-1.5 text-bone">
              {job.watchCommand ? (
                <RadioTower aria-hidden className={`size-3.5 ${job.watchError ? "text-red" : "text-fog"}`} />
              ) : (
                <CalendarClock aria-hidden className="size-3.5 text-fog" />
              )}
              {job.watchCommand && job.schedule ? `Watches ${describeSchedule(job.schedule).toLowerCase()}` : describeSchedule(job.schedule)}
            </span>
            {job.nextRunAt && <span className="text-fog">next {relativeTime(job.nextRunAt, now)}</span>}
            {job.watchError && (
              <span className="inline-flex items-center gap-1 font-semibold text-red" title={job.watchError}>
                <AlertTriangle aria-hidden className="size-3.5" />
                Watch failing
              </span>
            )}
            {job.autoRelease && (
              <span className="text-[12px] font-semibold text-amber" title="Releases automatically when check and verify pass">
                Auto-release
              </span>
            )}
          </div>

          <div className="flex min-w-0 items-center gap-2.5 overflow-hidden text-[13px]">
            {job.lastRun ? (
              <Link to={`/runs/${job.lastRun.id}`} className="flex min-w-0 items-center gap-2.5 hover:text-bone">
                <span className="shrink-0">
                  <StatusPill run={job.lastRun} />
                </span>
                <span className="min-w-0 truncate text-fog">{relativeTime(job.lastRun.createdAt, now)}</span>
              </Link>
            ) : (
              <span className="text-fog">Never run</span>
            )}
          </div>

          <div className="flex items-center gap-2 lg:justify-end">
            <button
              type="button"
              className="icon-btn"
              aria-expanded={isMoving}
              aria-label={`Move ${job.name} to folder`}
              title={job.folder ? `Folder: ${job.folder} (change)` : "Move to folder"}
              onClick={() => {
                setMovingJobId(isMoving ? null : job.id);
                setRowFolderInput("");
              }}
            >
              <FolderInput aria-hidden className={`size-4 ${isMoving ? "text-amber" : ""}`} />
            </button>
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
        </div>

        {isMoving && (
          <div className="flex flex-wrap items-center gap-2 border-t border-steel/25 bg-abyss/50 px-4 py-2.5 sm:px-5">
            <span className="text-[12px] font-semibold text-fog">Move to:</span>
            {allFolders.map((folder) => {
              const current = job.folder === folder;
              return (
                <button
                  key={folder}
                  type="button"
                  disabled={savingMove || current}
                  onClick={() => void moveJobToFolder(job, folder)}
                  className={`chip transition-colors ${
                    current ? "chip-current" : "cursor-pointer hover:bg-steel/50 hover:text-bone"
                  }`}
                >
                  {folder}
                </button>
              );
            })}
            {job.folder && (
              <button
                type="button"
                disabled={savingMove}
                onClick={() => void moveJobToFolder(job, null)}
                className="chip cursor-pointer border border-steel/45 bg-transparent hover:text-bone"
              >
                Unfiled
              </button>
            )}
            <form
              className="flex flex-1 items-center gap-1.5 sm:max-w-[260px]"
              onSubmit={(e) => {
                e.preventDefault();
                if (rowFolderInput.trim()) void moveJobToFolder(job, rowFolderInput);
              }}
            >
              <input
                type="text"
                aria-label={`New folder for ${job.name}`}
                className="field !min-h-[30px] !py-1 !text-[12.5px]"
                placeholder="New folder…"
                value={rowFolderInput}
                autoFocus
                onChange={(e) => setRowFolderInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setMovingJobId(null);
                }}
              />
              <button type="submit" className="btn btn-primary btn-sm" disabled={savingMove || !rowFolderInput.trim()}>
                Move
              </button>
            </form>
            <button
              type="button"
              className="icon-btn ml-auto !size-7"
              aria-label="Cancel move"
              onClick={() => setMovingJobId(null)}
            >
              <X aria-hidden className="size-3.5" />
            </button>
          </div>
        )}
      </li>
    );
  };

  return (
    <>
      <PageHeader
        title="Jobs"
        actions={
          <>
            {jobs && jobs.length > 0 && (
              <>
                <button
                  type="button"
                  className="btn btn-ghost"
                  aria-pressed={organizing}
                  onClick={() => {
                    setOrganizing((on) => !on);
                    setSelectedIds(new Set());
                    setAiScopeChoice(null);
                    setMovingJobId(null);
                  }}
                >
                  <FolderInput aria-hidden className="size-4" />
                  {organizing ? "Done" : "Organize"}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  aria-expanded={aiPanelOpen}
                  title="Ask AI to organize jobs into folders"
                  onClick={() => setAiPanelOpen((open) => !open)}
                >
                  <Sparkles aria-hidden className="size-4 text-amber" />
                  {aiPanelOpen ? "Hide AI organize" : aiChatId !== null ? "Resume AI organize" : "AI organize"}
                </button>
              </>
            )}
            <Link to={newJobHref} className="btn btn-primary">
              <Plus aria-hidden className="size-4" />
              New job
            </Link>
          </>
        }
      />

      <datalist id={folderDatalistId}>
        {allFolders.map((folder) => (
          <option key={folder} value={folder} />
        ))}
      </datalist>

      <div className="grid gap-3">
        <ErrorNote error={actionError ?? error} />
        {notice && (
          <p role="status" className="rounded-[10px] border border-steel/40 bg-inkwell/60 px-3.5 py-2 text-[13px] text-bone">
            {notice}
          </p>
        )}

        {jobs && jobs.length > 0 && (
          <div className="grid gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[180px] flex-1">
                <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-fog" />
                <input
                  type="search"
                  aria-label="Filter jobs"
                  placeholder="Filter by name, repo, folder…"
                  value={query}
                  onChange={(e) => updateParam("q", e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && query) {
                      e.preventDefault();
                      updateParam("q", null);
                    }
                  }}
                  className="field !min-h-[34px] !py-1.5 !pr-8 !pl-8 !text-[13px]"
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => updateParam("q", null)}
                    className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-fog hover:text-bone"
                  >
                    <X aria-hidden className="size-3.5" />
                  </button>
                )}
              </div>

              <select
                aria-label="Filter by status"
                value={statusFilter}
                onChange={(e) => updateParam("status", e.target.value === "all" ? null : e.target.value)}
                className="field !min-h-[34px] !w-auto !py-1.5 !text-[13px]"
              >
                <option value="all">All statuses</option>
                <option value="enabled">Enabled</option>
                <option value="paused">Paused</option>
                <option value="attention">Needs attention</option>
                <option value="active">Active runs</option>
              </select>

              <select
                aria-label="Filter by kind"
                value={kindFilter}
                onChange={(e) => updateParam("kind", e.target.value === "all" ? null : e.target.value)}
                className="field !min-h-[34px] !w-auto !py-1.5 !text-[13px]"
              >
                <option value="all">All kinds</option>
                <option value="agent">Agent</option>
                <option value="command">Command</option>
              </select>

              <div className="relative flex items-center">
                <ArrowUpDown aria-hidden className="pointer-events-none absolute left-2.5 size-3.5 text-fog" />
                <select
                  aria-label="Order jobs"
                  value={sortOrder}
                  onChange={(e) => setSortOrder(e.target.value as JobSortOrder)}
                  className="field !min-h-[34px] !w-auto !py-1.5 !pl-8 !text-[13px]"
                >
                  <option value="name">Name (A–Z)</option>
                  <option value="name_desc">Name (Z–A)</option>
                  <option value="attention">Attention first</option>
                  <option value="last_run">Recently run</option>
                  <option value="next_run">Next scheduled</option>
                  <option value="updated">Recently updated</option>
                </select>
              </div>
            </div>

            {hasAnyFilter && (
              <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-fog">
                <span className="tabular-nums">
                  Showing {visibleJobs.length} of {jobs.length} job{jobs.length === 1 ? "" : "s"}
                </span>
                <button
                  type="button"
                  onClick={clearAllFilters}
                  className="font-semibold text-bone underline decoration-steel hover:text-amber hover:decoration-amber"
                >
                  Clear filters
                </button>
              </div>
            )}
          </div>
        )}

        {organizing && jobs && jobs.length > 0 && (
          <div className="grid gap-3 rounded-[12px] border border-steel/50 bg-inkwell/70 px-4 py-3">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (bulkFolder.trim()) void moveSelectedToFolder(bulkFolder);
              }}
              className="flex flex-wrap items-center gap-2.5"
            >
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setAiScopeChoice(null);
                  setSelectedIds(allVisibleSelected ? new Set() : new Set(visibleJobs.map((j) => j.id)));
                }}
              >
                {allVisibleSelected ? "Clear selection" : "Select all"}
              </button>
              <span className="text-[13px] text-fog tabular-nums">{activeSelected.size} selected</span>
              <div className="flex flex-1 flex-wrap items-center gap-2 sm:justify-end">
                <input
                  type="text"
                  list={folderDatalistId}
                  aria-label="Destination folder"
                  className="field !min-h-[32px] !w-full !py-1 !text-[13px] sm:!w-[210px]"
                  placeholder="Folder name…"
                  value={bulkFolder}
                  onChange={(e) => setBulkFolder(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={savingMove || activeSelected.size === 0 || !bulkFolder.trim()}
                >
                  Move to folder
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={savingMove || activeSelected.size === 0}
                  onClick={() => void moveSelectedToFolder(null)}
                >
                  Unfile
                </button>
              </div>
            </form>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void startAiOrganize();
              }}
              className="grid gap-2.5 border-t border-steel/35 pt-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-bone">
                  <Sparkles aria-hidden className="size-3.5 text-amber" />
                  AI organize
                </span>
                <div role="group" aria-label="AI organize scope" className="flex flex-wrap items-center gap-1">
                  {activeSelected.size > 0 && (
                    <button
                      type="button"
                      aria-pressed={aiScope === "selected"}
                      disabled={startingAi}
                      onClick={() => setAiScopeChoice("selected")}
                      className={`chip cursor-pointer transition-colors ${
                        aiScope === "selected" ? "chip-current" : "hover:bg-steel/50 hover:text-bone"
                      }`}
                    >
                      Selected ({activeSelected.size})
                    </button>
                  )}
                  <button
                    type="button"
                    aria-pressed={aiScope === "all"}
                    disabled={startingAi}
                    onClick={() => setAiScopeChoice("all")}
                    className={`chip cursor-pointer transition-colors ${
                      aiScope === "all" ? "chip-current" : "hover:bg-steel/50 hover:text-bone"
                    }`}
                  >
                    All ({jobs.length})
                  </button>
                  {hasFolders && totalUnfiledCount > 0 && (
                    <button
                      type="button"
                      aria-pressed={aiScope === "unfiled"}
                      disabled={startingAi}
                      onClick={() => setAiScopeChoice("unfiled")}
                      className={`chip cursor-pointer transition-colors ${
                        aiScope === "unfiled" ? "chip-current" : "hover:bg-steel/50 hover:text-bone"
                      }`}
                    >
                      Unfiled ({totalUnfiledCount})
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
                  {AI_ORGANIZE_PRESETS.filter((preset) => !preset.pausedOnly || pausedCount > 0).map((preset) => {
                    const active = aiGuidance.trim() === preset.guidance;
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        aria-pressed={active}
                        disabled={startingAi}
                        onClick={() => setAiGuidance(active ? "" : preset.guidance)}
                        className={`chip cursor-pointer transition-colors ${
                          active ? "chip-current" : "hover:bg-steel/50 hover:text-bone"
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label="AI organize instructions"
                  className="field !min-h-[32px] min-w-[200px] flex-1 !py-1 !text-[13px]"
                  placeholder="Optional instructions (e.g. group by repo, archive paused jobs)…"
                  value={aiGuidance}
                  disabled={startingAi}
                  onChange={(e) => setAiGuidance(e.target.value)}
                />
                <AgentSelect
                  ariaLabel="AI organize agent"
                  className="field !min-h-[32px] w-auto max-w-[220px] !py-1 !text-[12.5px]"
                  value={aiAgent}
                  defaultLabel="Default agent"
                  disabled={startingAi}
                  onChange={setAiAgent}
                />
                <button type="submit" className="btn btn-primary btn-sm" disabled={startingAi}>
                  <Sparkles aria-hidden className="size-3.5" />
                  {startingAi ? "Starting…" : "Suggest folders"}
                </button>
                {aiChatId !== null && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setAiPanelOpen((open) => !open)}
                  >
                    {aiPanelOpen ? "Hide panel" : "Resume"}
                  </button>
                )}
              </div>
            </form>
          </div>
        )}

        {hasFolders && jobs && jobs.length > 0 && (
          <div role="tablist" aria-label="Filter jobs by folder" className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              role="tab"
              aria-selected={activeFolderFilter === null}
              onClick={() => updateParam("folder", null)}
              className={`inline-flex min-h-8 items-center gap-1.5 rounded-[8px] border px-2.5 py-1 text-[12.5px] font-semibold transition-colors ${
                activeFolderFilter === null
                  ? "border-bone bg-bone text-midnight"
                  : "border-steel/45 bg-inkwell/40 text-fog hover:border-steel hover:text-bone"
              }`}
            >
              All
              <span className="tabular-nums opacity-75">{filteredJobs.length}</span>
            </button>
            {tabFolders.map((folder) => {
              const count = countsByFolder.get(folder) ?? 0;
              const selected = activeFolderFilter === folder;
              const targeted = dropTarget === `pill:${folder}`;
              return (
                <button
                  key={folder}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => updateParam("folder", selected ? null : folder)}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    setDropTarget(`pill:${folder}`);
                  }}
                  onDragLeave={() => setDropTarget((current) => (current === `pill:${folder}` ? null : current))}
                  onDrop={(e) => onDropIntoFolder(e, folder)}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-[8px] border px-2.5 py-1 text-[12.5px] font-semibold transition-colors ${
                    targeted
                      ? "border-amber bg-amber/15 text-bone"
                      : selected
                        ? "border-bone bg-bone text-midnight"
                        : "border-steel/45 bg-inkwell/40 text-fog hover:border-steel hover:text-bone"
                  }`}
                >
                  <Folder aria-hidden className={`size-3.5 ${selected ? "text-midnight" : "text-amber"}`} />
                  {folder}
                  <span className="tabular-nums opacity-75">{count}</span>
                </button>
              );
            })}
            {(unfiledCount > 0 || activeFolderFilter === UNFILED_PARAM) && (
              <button
                type="button"
                role="tab"
                aria-selected={activeFolderFilter === UNFILED_PARAM}
                onClick={() => updateParam("folder", activeFolderFilter === UNFILED_PARAM ? null : UNFILED_PARAM)}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  setDropTarget("pill:__unfiled__");
                }}
                onDragLeave={() => setDropTarget((current) => (current === "pill:__unfiled__" ? null : current))}
                onDrop={(e) => onDropIntoFolder(e, null)}
                className={`inline-flex min-h-8 items-center gap-1.5 rounded-[8px] border px-2.5 py-1 text-[12.5px] font-semibold transition-colors ${
                  dropTarget === "pill:__unfiled__"
                    ? "border-amber bg-amber/15 text-bone"
                    : activeFolderFilter === UNFILED_PARAM
                      ? "border-bone bg-bone text-midnight"
                      : "border-steel/45 bg-inkwell/40 text-fog hover:border-steel hover:text-bone"
                }`}
              >
                Unfiled
                <span className="tabular-nums opacity-75">{unfiledCount}</span>
              </button>
            )}
          </div>
        )}

        {jobs === null ? (
          <Skeleton />
        ) : jobs.length === 0 ? (
          <EmptyState />
        ) : visibleJobs.length === 0 ? (
          <div className="rounded-[14px] border border-dashed border-steel/60 px-6 py-10 text-center">
            <Search aria-hidden className="mx-auto size-7 text-fog" />
            <h2 className="mt-3 text-[15px] font-semibold">No jobs match your filters</h2>
            <p className="mx-auto mt-1 max-w-[420px] text-[13.5px] text-fog">
              Try clearing the search or switching status, kind, or folder filters.
            </p>
            <button type="button" className="btn btn-ghost mt-4" onClick={clearAllFilters}>
              Clear filters
            </button>
          </div>
        ) : !hasFolders ? (
          <ul className="divide-y divide-steel/35 overflow-hidden rounded-[14px] border border-steel/40 bg-inkwell/40">
            {sortedFlatJobs.map(renderJobRow)}
          </ul>
        ) : (
          <div className="grid gap-4">
            {visibleGroups.map((group) => {
              const key = group.name ?? UNFILED_COLLAPSE_KEY;
              const isOpen = activeFolderFilter !== null || hasNonFolderFilter || !collapsed.has(key);
              const isRenaming = group.name !== null && renamingFolder === group.name;
              const targeted = dropTarget === `section:${key}`;
              const watchFailures = group.jobs.filter((j) => j.watchError).length;
              return (
                <section
                  key={key}
                  aria-label={group.name ?? "Unfiled"}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    setDropTarget(`section:${key}`);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDropTarget((current) => (current === `section:${key}` ? null : current));
                    }
                  }}
                  onDrop={(e) => onDropIntoFolder(e, group.name)}
                  className={`overflow-hidden rounded-[14px] border transition-colors ${
                    targeted ? "border-amber bg-amber/5" : "border-steel/40 bg-inkwell/40"
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2 bg-inkwell/60 px-4 py-2.5 sm:px-5">
                    {isRenaming ? (
                      <form
                        className="flex flex-1 flex-wrap items-center gap-2"
                        onSubmit={(e) => void submitRenameFolder(e, group.name!)}
                      >
                        <FolderOpen aria-hidden className="size-4 shrink-0 text-amber" />
                        <input
                          type="text"
                          aria-label={`Rename folder ${group.name}`}
                          className="field !min-h-[30px] !w-full !py-1 !text-[13px] sm:!w-[240px]"
                          value={renameValue}
                          autoFocus
                          onChange={(e) => setRenameValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") setRenamingFolder(null);
                          }}
                        />
                        <button type="submit" className="btn btn-primary btn-sm" disabled={savingMove || !renameValue.trim()}>
                          <Check aria-hidden className="size-3.5" />
                          Save
                        </button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRenamingFolder(null)}>
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <>
                        {activeFolderFilter === null && !hasNonFolderFilter ? (
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() => toggleCollapsed(key)}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-amber"
                          >
                            <ChevronRight
                              aria-hidden
                              className={`size-4 shrink-0 text-fog transition-transform duration-150 ${isOpen ? "rotate-90" : ""}`}
                            />
                            {group.name ? (
                              isOpen ? (
                                <FolderOpen aria-hidden className="size-4 shrink-0 text-amber" />
                              ) : (
                                <Folder aria-hidden className="size-4 shrink-0 text-amber" />
                              )
                            ) : null}
                            <span className={`truncate text-[13.5px] font-bold ${group.name ? "text-bone" : "text-fog"}`}>
                              {group.name ?? "Unfiled"}
                            </span>
                            <span className="text-[12px] font-normal text-fog tabular-nums">{group.jobs.length}</span>
                            {!isOpen && watchFailures > 0 && (
                              <span className="inline-flex items-center gap-1 text-[12px] font-semibold text-red">
                                <AlertTriangle aria-hidden className="size-3.5" />
                                {watchFailures} failing
                              </span>
                            )}
                          </button>
                        ) : (
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            {group.name && <FolderOpen aria-hidden className="size-4 shrink-0 text-amber" />}
                            <span className={`truncate text-[13.5px] font-bold ${group.name ? "text-bone" : "text-fog"}`}>
                              {group.name ?? "Unfiled"}
                            </span>
                            <span className="text-[12px] font-normal text-fog tabular-nums">{group.jobs.length}</span>
                          </div>
                        )}

                        {group.name && (
                          <div className="flex items-center gap-0.5">
                            <Link
                              to={`/jobs/new?folder=${encodeURIComponent(group.name)}`}
                              className="icon-btn !size-8"
                              title={`New job in ${group.name}`}
                              aria-label={`New job in ${group.name}`}
                            >
                              <Plus aria-hidden className="size-3.5" />
                            </Link>
                            <button
                              type="button"
                              className="icon-btn !size-8"
                              title={`Rename folder ${group.name}`}
                              aria-label={`Rename folder ${group.name}`}
                              onClick={() => {
                                setRenamingFolder(group.name);
                                setRenameValue(group.name!);
                              }}
                            >
                              <Pencil aria-hidden className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              className="icon-btn !size-8"
                              title={`Remove folder ${group.name} (keeps jobs as unfiled)`}
                              aria-label={`Remove folder ${group.name}`}
                              onClick={() => void removeFolder(group.name!, group.jobs.length)}
                            >
                              <FolderX aria-hidden className="size-3.5" />
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {isOpen && <ul className="divide-y divide-steel/35 border-t border-steel/30">{group.jobs.map(renderJobRow)}</ul>}
                </section>
              );
            })}
          </div>
        )}
      </div>
      {aiPanelOpen && (
        <SideChat
          scope={{ jobs: true }}
          chatId={aiChatId}
          setChatId={setAiChatId}
          questions={aiSuggestions}
          onClose={closeAiPanel}
          onItemsChanged={refreshJobs}
        />
      )}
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
