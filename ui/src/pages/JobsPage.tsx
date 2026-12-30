import {
  AlertTriangle,
  ArrowUpDown,
  Ellipsis,
  Upload,
  CalendarClock,
  Check,
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  FolderX,
  ListFilter,
  Pencil,
  Play,
  Plus,
  RadioTower,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type DragEvent, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AgentSelect } from "@/components/AgentSelect";
import { LegacyFactory } from "./WorkspacePage";
import { OpenInPi } from "@/components/OpenInPi";
import { ExportJobs, JobBatch, type BatchAction } from "@/components/JobBatch";
import { SideChat } from "@/components/SideChat";
import { ErrorNote, PageHeader, Skeleton, StatusPill, Switch } from "@/components/ui";
import { agentLabel, api, type AgentId, type Job } from "@/lib/api";
import { setCachedChat } from "@/lib/chatState";
import { dateTime, describeSchedule, flowUrl, relativeTime, repoName } from "@/lib/format";
import { jobPages } from "@/lib/navigation";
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
  needsAttention,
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
  const [params] = useSearchParams();
  return params.get("view") === "factory" ? <LegacyFactory /> : <JobList />;
}

function JobList() {
  const { data: jobs, error, refresh, setData } = usePoll(api.jobs, 5000);
  useRefreshOnChange(refresh);
  const [params, setParams] = useSearchParams();
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [checkingId, setCheckingId] = useState<number | null>(null);
  const [confirmRowAction, setConfirmRowAction] = useState<{ jobId: number; kind: "run" | "watch" | "pause" | "enable" } | null>(null);
  const [confirmRemoveFolder, setConfirmRemoveFolder] = useState<string | null>(null);
  const [actingJobId, setActingJobId] = useState<number | null>(null);

  // Saved sort preference (URL ?sort= overrides if present)
  const [savedSort, setSavedSort] = useState<JobSortOrder>(readSavedSort);

  // Local search input state so fast typing/paste never loses characters or caret to React Router transitions.
  const urlQuery = params.get("q") ?? "";
  const [queryInput, setQueryInput] = useState(urlQuery);
  const prevUrlQueryRef = useRef(urlQuery);
  const pendingQueriesRef = useRef<string[]>([]);
  const searchTimerRef = useRef<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (urlQuery === prevUrlQueryRef.current) return;
    prevUrlQueryRef.current = urlQuery;
    const matchIdx = pendingQueriesRef.current.indexOf(urlQuery);
    if (matchIdx !== -1) {
      pendingQueriesRef.current = pendingQueriesRef.current.slice(matchIdx + 1);
      return;
    }
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    pendingQueriesRef.current = [];
    setQueryInput(urlQuery);
  }, [urlQuery]);

  useEffect(() => () => {
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
  }, []);

  // Folder UI state
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);
  const [movingJobId, setMovingJobId] = useState<number | null>(null);
  const [rowFolderInput, setRowFolderInput] = useState("");
  const [savingMove, setSavingMove] = useState(false);

  // Inline folder rename state
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [folderTargets, setFolderTargets] = useState<Job[]>([]);

  const [organizing, setOrganizing] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [batch, setBatch] = useState<{ action: BatchAction; jobs: Job[] } | null>(null);
  const [expandedRow, setExpandedRow] = useState<number | null>(null);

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

  // Filter & sort state: search filters immediately from local input; other filters read URL params
  const query = queryInput;
  const rawStatus = params.get("status");
  const statusFilter: JobStatusFilter =
    rawStatus && (VALID_STATUS_FILTERS as readonly string[]).includes(rawStatus) ? (rawStatus as JobStatusFilter) : "all";
  const rawKind = params.get("kind");
  const kindFilter: JobKindFilter =
    rawKind && (VALID_KIND_FILTERS as readonly string[]).includes(rawKind) ? (rawKind as JobKindFilter) : "all";
  const rawSort = params.get("sort");
  const sortOrder: JobSortOrder =
    rawSort && (VALID_SORT_ORDERS as readonly string[]).includes(rawSort) ? (rawSort as JobSortOrder) : savedSort;

  const updateParam = useCallback(
    (key: string, value: string | null) => {
      setParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          if (value === null || value === "") updated.delete(key);
          else updated.set(key, value);
          return updated;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  const syncQueryToUrl = useCallback(
    (next: string, immediate = false) => {
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current);
        searchTimerRef.current = null;
      }
      const commit = () => {
        searchTimerRef.current = null;
        if (next === prevUrlQueryRef.current && pendingQueriesRef.current.length === 0) return;
        pendingQueriesRef.current.push(next);
        updateParam("q", next || null);
      };
      if (immediate) commit();
      else searchTimerRef.current = window.setTimeout(commit, 150);
    },
    [updateParam],
  );

  const handleQueryChange = (next: string) => {
    setQueryInput(next);
    syncQueryToUrl(next, false);
  };

  const clearQuery = () => {
    setQueryInput("");
    syncQueryToUrl("", true);
    searchInputRef.current?.focus();
  };

  const setSortOrder = (next: JobSortOrder) => {
    setSavedSort(next);
    writeSavedSort(next);
    updateParam("sort", next === "name" ? null : next);
  };

  // All folders across all jobs (for datalists, quick-move pills, and knowing whether folder UI is active)
  const allFolders = useMemo(
    () =>
      [...new Set((jobs ?? []).filter((j) => !!j.archived === (statusFilter === "archived")).map((j) => j.folder).filter((f): f is string => Boolean(f)))].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "base" }),
      ),
    [jobs, statusFilter],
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
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setQueryInput("");
    if (prevUrlQueryRef.current !== "") pendingQueriesRef.current.push("");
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

  // Discard deleted IDs. Filtered jobs remain selected and are counted explicitly.
  if (activeSelected.size !== selectedIds.size) setSelectedIds(activeSelected);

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
    () => selectedJobs.length ? [buildAiOrganizePrompt({ scope: "selected", selectedJobs })]
      : aiOrganizeSuggestions({ hasFolders, unfiledCount: totalUnfiledCount, pausedCount }),
    [selectedJobs, hasFolders, totalUnfiledCount, pausedCount],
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
    setActingJobId(job.id);
    try {
      const run = await api.runJob(job.id);
      setConfirmRowAction(null);
      navigate(`/runs/${run.id}`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActingJobId(null);
    }
  };

  const checkWatchNow = async (job: Job) => {
    setActionError(null);
    setNotice(null);
    setCheckingId(job.id);
    try {
      const result = await api.checkWatch(job.id);
      setConfirmRowAction(null);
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
    setNotice(null);
    setActingJobId(job.id);
    setData((current) => current?.map((j) => (j.id === job.id ? { ...j, enabled } : j)) ?? null);
    try {
      await api.patchJob(job.id, { enabled });
      setConfirmRowAction(null);
      setNotice(enabled ? `Enabled "${job.name}". Triggers are active again.` : `Paused "${job.name}". Scheduled runs, webhooks, and watch checks are paused.`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActingJobId(null);
      await refresh();
    }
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
      const res = await api.renameFolder(from, to, folderTargets.map((job) => job.id));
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

  const removeFolder = async (folder: string) => {
    setActionError(null);
    setNotice(null);
    setSavingMove(true);
    try {
      await api.renameFolder(folder, null, folderTargets.map((job) => job.id));
      setConfirmRemoveFolder(null);
      if (activeFolderFilter === folder) updateParam("folder", null);
      setNotice(`Removed folder "${folder}". Its jobs are now unfiled.`);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMove(false);
    }
  };

  const selectJobs = (group: Job[], checked: boolean) => {
    setAiScopeChoice(null);
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const job of group) {
        if (checked) next.add(job.id);
        else next.delete(job.id);
      }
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
    if (job && !job.archived && draggingJobId === job.id) void moveJobToFolder(job, targetFolder);
  };

  const newJobHref =
    activeFolderFilter && activeFolderFilter !== UNFILED_PARAM
      ? `/jobs/new?folder=${encodeURIComponent(activeFolderFilter)}`
      : "/jobs/new";
  const selectedVisible = visibleJobs.filter((j) => activeSelected.has(j.id)).length;
  const hiddenCount = selectedJobs.length - selectedVisible;
  const selectionBox = (group: Job[], label: string) => {
    const count = group.filter((j) => activeSelected.has(j.id)).length;
    return <label className="tick">
      <input type="checkbox" aria-label={label} checked={count === group.length}
        ref={(node) => { if (node) node.indeterminate = count > 0 && count < group.length; }}
        onChange={(e) => selectJobs(group, e.target.checked)} />
    </label>;
  };
  const startBatch = (action: BatchAction) => {
    setActionError(null);
    setNotice(null);
    setBatch({ action, jobs: action === "import" ? [] : selectedJobs });
  };
  const mutable = !selectedJobs.some((job) => job.archived);

  const renderJobRow = (job: Job) => {
    const isMoving = movingJobId === job.id;
    const isChecked = activeSelected.has(job.id);
    const pendingConfirm = confirmRowAction?.jobId === job.id ? confirmRowAction.kind : null;
    const expectsPayload = job.kind === "agent" && job.prompt.includes("{{payload}}");
    const rowBusy = actingJobId === job.id || checkingId === job.id;
    return (
      <li
        key={job.id}
        draggable={!job.archived && !organizing && !isMoving && !pendingConfirm}
        onDragStart={(e) => onDragStartJob(e, job.id)}
        onDragEnd={onDragEndJob}
        className={`transition-colors hover:bg-inkwell/70 ${isChecked ? "bg-channel/60" : ""} ${draggingJobId === job.id ? "opacity-40" : ""}`}
      >
        <div className="job-grid">
          {selectionBox([job], `Select ${job.name}`)}
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <Link to={`/jobs/${job.id}`} className="text-sm font-semibold wrap-anywhere hover:text-amber">{job.name}</Link>
              {job.flow && <Link to={flowUrl(job.id)} aria-label={`View flow for ${job.name}`} className="text-xs font-medium text-fog underline-offset-4 hover:text-amber hover:underline">Flow</Link>}
              {job.autoRelease && <span className="text-xs font-medium text-amber">Auto-release</span>}
            </div>
            <p className="truncate text-xs text-fog" title={job.repoPath}>
              {job.kind === "command" ? "Command" : <>
                {job.profile && <><Link className="underline decoration-steel underline-offset-4 hover:text-amber" to={`/team#agent-${job.profile.profile}`}>{job.profile.profileName}</Link> · </>}
                {agentLabel(job.effectiveAgent)}
              </>} · {repoName(job.repoPath)}
              {job.kind === "agent" && job.baseRef && ` · ${job.baseRef}`}
            </p>
            {job.lastRun?.failureSummary && (job.lastRun.status === "failed" || job.lastRun.status === "timed_out")
              ? <p className="line-clamp-2 text-[13px] text-coral wrap-anywhere">{job.lastRun.failureSummary}</p>
              : job.description && <p className="line-clamp-2 text-[13px] text-bone/85 wrap-anywhere">{job.description}</p>}
          </div>
          <div className="job-trigger min-w-0 wrap-anywhere">
            {job.watchCommand ? `Watch · ${describeSchedule(job.schedule)}` : job.feedback ? "Feedback" : job.schedule ? describeSchedule(job.schedule) : !job.webhookToken && "Manual"}
            {job.webhookToken && `${job.schedule || job.watchCommand ? " + " : ""}Webhook`}
            {job.watchError && <span className="block text-red" title={job.watchError}>Watch failing</span>}
          </div>
          <div className="job-result min-w-0">
            {job.lastRun ? <Link to={`/runs/${job.lastRun.id}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 hover:text-bone"
              title={`Last run #${job.lastRun.id}: ${dateTime(job.lastRun.createdAt)}`}>
              <StatusPill run={job.lastRun} />
              <span className="whitespace-nowrap text-fog">{relativeTime(job.lastRun.createdAt, now)}</span>
            </Link> : <span className="text-fog">Never run</span>}
          </div>
          <span className="job-next text-fog" title={job.nextRunAt ? dateTime(job.nextRunAt) : undefined}>
            {job.archived ? "Archived" : !job.enabled ? "Paused" : job.nextRunAt ?
              <><span className="job-next-prefix">Next </span>{relativeTime(job.nextRunAt, now)}</> : "Enabled"}
          </span>
          <button type="button" className="job-more icon-btn" aria-label={`Actions for ${job.name}`}
            aria-expanded={expandedRow === job.id} onClick={() => {
              setExpandedRow(expandedRow === job.id ? null : job.id);
              setConfirmRowAction(null);
              setMovingJobId(null);
            }}>
            <Ellipsis aria-hidden className="size-4" />
          </button>
        </div>
        {expandedRow === job.id && (
          <div className="flex flex-wrap items-center gap-2 border-t border-steel/30 bg-abyss/40 px-4 py-2">
            <OpenInPi scope="jobs" jobIds={[job.id]} title={job.name} className="btn-sm" />
            <Link className="btn btn-ghost btn-sm" to={`/jobs/${job.id}?view=history`}>History</Link>
            {!job.archived && <>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-expanded={isMoving}
              aria-label={`Move ${job.name} to folder`}
              title={job.folder ? `Folder: ${job.folder} (change)` : "Move to folder"}
              onClick={() => {
                setConfirmRowAction(null);
                setMovingJobId(isMoving ? null : job.id);
                setRowFolderInput("");
              }}
            >
              <FolderInput aria-hidden className={`size-3.5 ${isMoving ? "text-amber" : ""}`} />
              <span>Folder</span>
            </button>

            {job.watchCommand ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-expanded={pendingConfirm === "watch"}
                disabled={!job.enabled || checkingId === job.id}
                title={job.enabled ? "Check watch command now" : "Enable this job before checking its watch"}
                onClick={() => {
                  setMovingJobId(null);
                  setConfirmRowAction(pendingConfirm === "watch" ? null : { jobId: job.id, kind: "watch" });
                }}
              >
                <RadioTower aria-hidden className="size-3.5" />
                {checkingId === job.id ? "Checking…" : "Check watch"}
              </button>
            ) : expectsPayload ? (
              <Link
                to={`/jobs/${job.id}`}
                className="btn btn-ghost btn-sm"
                title="Opens job page so you can provide a payload before running"
              >
                <span>Open to run…</span>
                <ChevronRight aria-hidden className="size-3.5" />
              </Link>
            ) : (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-expanded={job.kind === "agent" && !job.autoRelease && !job.approveRuns && job.enabled ? undefined : pendingConfirm === "run"}
                disabled={rowBusy}
                onClick={() => {
                  setMovingJobId(null);
                  if (job.kind === "agent" && !job.autoRelease && !job.approveRuns && job.enabled) {
                    void runNow(job);
                  } else {
                    setConfirmRowAction(pendingConfirm === "run" ? null : { jobId: job.id, kind: "run" });
                  }
                }}
              >
                <Play aria-hidden className="size-3.5" />
                {actingJobId === job.id ? "Starting…" : "Run now"}
              </button>
            )}

            <div className="flex items-center gap-2 px-2">
              <span className="text-[12.5px] font-semibold">Triggers</span>
              <Switch
                checked={job.enabled}
                disabled={rowBusy}
                label={job.enabled ? `Pause ${job.name}` : `Resume ${job.name}`}
                onChange={(value) => {
                  setMovingJobId(null);
                  setConfirmRowAction({ jobId: job.id, kind: value ? "enable" : "pause" });
                }}
              />
            </div>
            </>}
          </div>
        )}

        {pendingConfirm && (
          <div
            role="region"
            aria-label={`Confirm action for ${job.name}`}
            onKeyDown={(e) => {
              if (e.key === "Escape") setConfirmRowAction(null);
            }}
            className="flex flex-wrap items-center justify-between gap-3 border-t border-amber/35 bg-abyss/70 px-4 py-3 text-[13px] sm:px-5"
          >
            <p className="max-w-[66ch] leading-snug text-bone">
              {pendingConfirm === "run" ? (
                job.kind === "command" ? (
                  <>
                    <strong>Run “{job.name}” now?</strong> Executes its shell command directly in{" "}
                    <code className="font-mono text-[12px]">{job.repoPath}</code> (no worktree isolation) and bypasses start approval.
                  </>
                ) : (
                  <>
                    <strong>Run “{job.name}” now?</strong> Starts {agentLabel(job.effectiveAgent)} in a fresh git worktree from{" "}
                    <code className="font-mono text-[12px]">{job.baseRef}</code> of {repoName(job.repoPath)}.{" "}
                    {job.autoRelease ? (
                      <span className="text-amber">Auto-release is on: eligible changes can ship automatically after checks pass.</span>
                    ) : (
                      "Changes stay on a branch for your review."
                    )}{" "}
                    Manual runs bypass start approval.
                  </>
                )
              ) : pendingConfirm === "watch" ? (
                <>
                  <strong>Check watch for “{job.name}” now?</strong> Runs the watch command and queues a new run for each unseen item.
                </>
              ) : pendingConfirm === "pause" ? (
                <>
                  <strong>Pause “{job.name}”?</strong> Future schedules, webhooks, and watch checks will be ignored. Runs in progress finish, and items waiting for approval stay held until re-enabled.
                </>
              ) : (
                <>
                  <strong>Enable “{job.name}”?</strong> Resumes its configured triggers
                  {job.schedule && job.catchUp ? " (missed scheduled runs may catch up once)." : "."}
                </>
              )}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                autoFocus
                disabled={rowBusy}
                onClick={() => {
                  if (pendingConfirm === "run") void runNow(job);
                  else if (pendingConfirm === "watch") void checkWatchNow(job);
                  else if (pendingConfirm === "pause") void setEnabled(job, false);
                  else void setEnabled(job, true);
                }}
              >
                {pendingConfirm === "run"
                  ? rowBusy
                    ? "Starting…"
                    : "Start run"
                  : pendingConfirm === "watch"
                    ? rowBusy
                      ? "Checking…"
                      : "Run watch check"
                    : pendingConfirm === "pause"
                      ? rowBusy
                        ? "Pausing…"
                        : "Pause job"
                      : rowBusy
                        ? "Enabling…"
                        : "Enable job"}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={rowBusy} onClick={() => setConfirmRowAction(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}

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
        tabs={{ label: "Jobs views", pages: jobPages }}
        actions={
          <>
            {!selectedJobs.length && jobs && (!hasAnyFilter || !!visibleJobs.length) &&
              <OpenInPi scope="jobs" jobIds={hasAnyFilter ? visibleJobs.map((j) => j.id) : undefined}
                title={hasAnyFilter ? `${visibleJobs.length} matching ${visibleJobs.length === 1 ? "job" : "jobs"}` : "All jobs"} />}
            {!jobs?.length && <button type="button" className="btn btn-ghost" onClick={() => startBatch("import")}>
              <Upload aria-hidden className="size-4" />Import
            </button>}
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

      <div className="jobs-list grid min-w-0 gap-3">
        <ErrorNote error={actionError ?? error} />
        {notice && (
          <p role="status" className="rounded-[10px] border border-steel/40 bg-inkwell/60 px-3.5 py-2 text-[13px] text-bone">
            {notice}
          </p>
        )}

        {jobs && jobs.length > 0 && (
          <div className="grid min-w-0 gap-2">
            <div className="jobs-filters flex min-w-0 flex-wrap items-center gap-2">
              <div className="relative min-w-[130px] flex-1">
                <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-fog" />
                <input
                  ref={searchInputRef}
                  type="search"
                  aria-label="Filter jobs"
                  placeholder="Filter by name, repo, folder…"
                  value={queryInput}
                  onChange={(e) => handleQueryChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && queryInput) {
                      e.preventDefault();
                      clearQuery();
                    }
                  }}
                  className="field !min-h-[34px] !py-1.5 !pr-8 !pl-8 !text-[13px]"
                />
                {queryInput && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={clearQuery}
                    className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded text-fog hover:text-bone"
                  >
                    <X aria-hidden className="size-3.5" />
                  </button>
                )}
              </div>

              <button type="button" className="btn btn-ghost jobs-filter-toggle" aria-expanded={filtersOpen} aria-controls="job-filters"
                onClick={() => setFiltersOpen(!filtersOpen)}>
                <ListFilter aria-hidden className="size-4" /> Filters
              </button>
              <div id="job-filters" className={`jobs-filter-options ${filtersOpen ? "jobs-show-options" : ""}`}>
              <select
                aria-label="Filter by status"
                value={statusFilter}
                onChange={(e) => updateParam("status", e.target.value === "all" ? null : e.target.value)}
                className="field !min-h-[34px] !w-auto !py-1.5 !text-[13px]"
              >
                <option value="all">All statuses ({jobs.filter((j) => !j.archived).length})</option>
                <option value="enabled">Enabled ({jobs.filter((j) => j.enabled).length})</option>
                <option value="paused">Paused ({jobs.filter((j) => !j.enabled && !j.archived).length})</option>
                <option value="attention">Needs attention ({jobs.filter((j) => !j.archived && needsAttention(j)).length})</option>
                <option value="active">Active runs</option>
                <option value="archived">Archived ({jobs.filter((j) => j.archived).length})</option>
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

        {jobs && jobs.length > 0 && (
          <div className="jobs-toolbar">
            {hasFolders && (
              <div role="tablist" aria-label="Filter jobs by folder" className="jobs-folders">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeFolderFilter === null}
                  onClick={() => updateParam("folder", null)}
                  className="job-folder-tab"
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
                      className="job-folder-tab" data-targeted={targeted}
                    >
                      <Folder aria-hidden className="size-3.5 shrink-0" />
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
                    className="job-folder-tab" data-targeted={dropTarget === "pill:__unfiled__"}
                  >
                    Unfiled
                    <span className="tabular-nums opacity-75">{unfiledCount}</span>
                  </button>
                )}
              </div>
            )}
            <div className="jobs-tools">
              <button type="button" className="btn btn-ghost btn-sm" aria-expanded={organizing}
                onClick={() => { setOrganizing((on) => !on); setAiScopeChoice(null); setMovingJobId(null); }}>
                <FolderInput aria-hidden className="size-3.5" />{organizing ? "Done" : "Organize"}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" aria-expanded={aiPanelOpen}
                onClick={() => setAiPanelOpen((open) => !open)}>
                <Sparkles aria-hidden className="size-3.5" />
                {aiPanelOpen ? "Hide folder chat" : aiChatId !== null ? "Resume folder chat" : "Folder chat"}
              </button>
              {!selectedJobs.length && <>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => startBatch("import")}><Upload aria-hidden className="size-3.5" />Import</button>
                <ExportJobs onError={setActionError} />
              </>}
            </div>
          </div>
        )}

        {organizing && jobs && jobs.length > 0 && (
          <div className="grid gap-3 rounded-lg border border-steel/50 bg-inkwell/50 px-4 py-3">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void startAiOrganize();
              }}
              className="grid gap-2.5"
            >
              <p className="text-[12.5px] text-fog">
                Read-only triage: suggests folder moves as reviewable cards. Nothing changes until you click Apply.
              </p>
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

        {!!visibleJobs.length && <div className="job-grid job-head">
          {selectionBox(visibleJobs, hasAnyFilter ? "Select all matching jobs" : "Select all jobs")}
          <button type="button" onClick={() => selectJobs(visibleJobs, selectedVisible !== visibleJobs.length)}
            className="justify-self-start font-semibold hover:text-amber">
            {selectedVisible === visibleJobs.length ? "Deselect" : "Select"} {hasAnyFilter ? `${visibleJobs.length} ${visibleJobs.length === 1 ? "match" : "matches"}` : "all"}
          </button>
          <span className="job-trigger">Trigger</span>
          <span className="job-result">Last run</span>
          <span className="job-next">Next run / state</span>
        </div>}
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
          <ul className="divide-y divide-steel/35 border-y border-steel/40">
            {sortedFlatJobs.map(renderJobRow)}
          </ul>
        ) : (
          <div className="grid min-w-0 grid-cols-1 gap-4">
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
                  className={`border-y border-steel/35 transition-colors ${targeted ? "bg-amber/5" : ""}`}
                >
                  <div className="folder-header flex flex-wrap items-center gap-3 bg-inkwell/60 px-4 py-2">
                    {selectionBox(group.jobs, `Select ${group.name ?? "Unfiled"} folder`)}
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
                        <details className="order-last basis-full text-xs text-fog">
                          <summary className="cursor-pointer">Applies to all {folderTargets.length} non-archived jobs in this folder</summary>
                          {folderTargets.map((job) => <p key={job.id}>#{job.id} · {job.name}</p>)}
                        </details>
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

                        {group.name && statusFilter !== "archived" && (
                          <div className={`folder-actions ${organizing ? "show-actions" : ""}`}>
                            <Link
                              to={`/jobs/new?folder=${encodeURIComponent(group.name)}`}
                              className="btn btn-ghost btn-sm"
                              title={`Create a new job in ${group.name}`}
                              aria-label={`New job in ${group.name}`}
                            >
                              <Plus aria-hidden className="size-3.5" />
                              <span>New job</span>
                            </Link>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              title={`Rename folder ${group.name}`}
                              aria-label={`Rename folder ${group.name}`}
                              onClick={() => {
                                setConfirmRemoveFolder(null);
                                setFolderTargets(jobs.filter((j) => !j.archived && j.folder === group.name));
                                setRenamingFolder(group.name);
                                setRenameValue(group.name!);
                              }}
                            >
                              <Pencil aria-hidden className="size-3.5" />
                              <span>Rename</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              aria-expanded={confirmRemoveFolder === group.name}
                              title={`Remove folder ${group.name} (keeps jobs as unfiled)`}
                              aria-label={`Remove folder ${group.name}`}
                              onClick={() => {
                                setFolderTargets(jobs.filter((j) => !j.archived && j.folder === group.name));
                                setConfirmRemoveFolder(confirmRemoveFolder === group.name ? null : group.name);
                              }}
                            >
                              <FolderX aria-hidden className="size-3.5" />
                              <span>Remove</span>
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {group.name && confirmRemoveFolder === group.name && (
                    <div
                      role="region"
                      aria-label={`Confirm removing folder ${group.name}`}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setConfirmRemoveFolder(null);
                      }}
                      className="flex flex-wrap items-center justify-between gap-3 border-t border-amber/35 bg-abyss/70 px-4 py-2.5 text-[13px] sm:px-5"
                    >
                      <div className="grid gap-1 text-bone">
                        <strong>Remove folder “{group.name}”?</strong>
                        <span>Move {folderTargets.length} non-archived {folderTargets.length === 1 ? "job" : "jobs"} to Unfiled, including any hidden by filters.</span>
                        <details><summary className="cursor-pointer">Affected jobs</summary>
                          {folderTargets.map((job) => <p key={job.id}>#{job.id} · {job.name}</p>)}
                        </details>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          autoFocus
                          disabled={savingMove}
                          onClick={() => void removeFolder(group.name!)}
                        >
                          {savingMove ? "Removing…" : "Remove folder"}
                        </button>
                        <button type="button" className="btn btn-ghost btn-sm" disabled={savingMove} onClick={() => setConfirmRemoveFolder(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {isOpen && <ul className="divide-y divide-steel/35 border-t border-steel/30">{group.jobs.map(renderJobRow)}</ul>}
                </section>
              );
            })}
          </div>
        )}
        {selectedJobs.length > 0 && (
          <div role="group" aria-label="Selected jobs" className="save-bar job-selection">
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <button type="button" className="icon-btn" aria-label="Clear selection" onClick={() => setSelectedIds(new Set())}>
                <X aria-hidden className="size-4" />
              </button>
              <span aria-live="polite" className="text-sm font-semibold tabular-nums">{selectedJobs.length} selected</span>
              {hiddenCount > 0 && <button type="button" className="text-xs text-amber underline"
                onClick={() => setSelectedIds(new Set(visibleJobs.filter((j) => activeSelected.has(j.id)).map((j) => j.id)))}>
                Exclude {hiddenCount} hidden
              </button>}
              <OpenInPi scope="jobs" jobIds={selectedJobs.map((j) => j.id)} title={`${selectedJobs.length} selected ${selectedJobs.length === 1 ? "job" : "jobs"}`}
                className="ml-auto sm:ml-2" />
            </div>
            {mutable && <>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => startBatch("run")}>Run</button>
              {selectedJobs.some((j) => j.enabled) && <button type="button" className="btn btn-ghost btn-sm" onClick={() => startBatch("pause")}>Pause</button>}
              {selectedJobs.some((j) => !j.enabled) && <button type="button" className="btn btn-ghost btn-sm" onClick={() => startBatch("resume")}>Resume</button>}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => startBatch("edit")}>Edit</button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => startBatch("move")}>Move</button>
            </>}
            <ExportJobs ids={selectedJobs.map((j) => j.id)} onError={setActionError} />
            {mutable && <select aria-label="More selected job actions" value="" className="field !min-h-8 !w-auto !py-1 text-xs"
              onChange={(event) => { if (event.target.value) startBatch(event.target.value as BatchAction); }}>
              <option value="">More…</option><option value="archive">Archive…</option><option value="delete">Delete…</option>
            </select>}
          </div>
        )}
      </div>
      {batch && <JobBatch {...batch} folders={allFolders} onClose={() => setBatch(null)} onDone={(message) => {
        setBatch(null);
        setSelectedIds(new Set());
        setNotice(message);
        setExpandedRow(null);
        setConfirmRowAction(null);
        setMovingJobId(null);
        void refresh();
      }} />}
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
    <div className="border-y border-steel/40 px-6 py-12 text-center">
      <CalendarClock aria-hidden className="mx-auto size-8 text-fog" />
      <h2 className="mt-3 text-[16px] font-semibold">No jobs yet</h2>
      <p className="mx-auto mt-1.5 max-w-[460px] text-[14px] text-fog">
        Create a job or import definitions from a JSON or YAML file.
      </p>
    </div>
  );
}
