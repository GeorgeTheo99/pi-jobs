import { AlertTriangle, ChevronRight, Folder, MessagesSquare, Play, Plus, RadioTower, RefreshCw, ShieldCheck, Terminal, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { HandoffDialog, JobHandoffs } from "@/components/Handoff";
import { ItemPill, ReleaseChecks } from "@/components/Items";
import { JobViews } from "@/components/JobViews";
import { FlowEditor } from "@/components/flow/FlowEditor";
import { flowGuide, parseJobFlow } from "../../../shared/job-flow";
import { readFlowProposal } from "@/lib/flowProposal";
import { RelatedChats } from "@/components/RelatedChats";
import { SideChat } from "@/components/SideChat";
import { Submission } from "@/components/Submission";
import { useSideChat } from "@/lib/useSideChat";
import { PathPicker } from "@/components/PathPicker";
import { PiModelSelect } from "@/components/PiModelSelect";
import { CopyButton, ErrorNote, Field, PageHeader, Skeleton, Switch } from "@/components/ui";
import {
  TRIGGER_LABELS,
  agentLabel,
  ApiError,
  piModelOf,
  settingsAgentOf,
  api,
  apiUrl,
  jobToDraft,
  type AgentId,
  type Finding,
  type Job,
  type JobDraft,
  type JobPreflightResult,
  type SchedulePreview,
  type WatchResult,
  type WatchRunRecord,
} from "@/lib/api";
import { SCHEDULE_PRESETS, dateTime, describeSchedule, relativeTime, repoName, runDelaySummary, runDuration, summarizePayload } from "@/lib/format";
import { failureText } from "@/lib/inbox";
import { isPendingRelease, itemFields, type Item } from "@/lib/items";
import { useNow, usePoll } from "@/lib/usePoll";
import { useItems } from "@/lib/useItems";

const EMPTY_DRAFT: JobDraft = {
  name: "",
  description: "",
  folder: "",
  kind: "agent",
  repoPath: "",
  baseRef: "main",
  prompt: "",
  command: "",
  agent: null,
  schedule: "",
  webhookEnabled: false,
  timeoutMinutes: 30,
  setupCommand: "",
  checkCommand: "",
  checkTimeoutMinutes: null,
  pushBranch: false,
  catchUp: true,
  retries: 2,
  watchCommand: "",
  releaseInstructions: "",
  verifyCommand: "",
  autoRelease: false,
  autoReverify: false,
  approveRuns: false,
  proposeBeforeApproval: false,
  enabled: true,
};

type StartGate = "immediate" | "approve" | "propose";

function startGateOf(draft: Pick<JobDraft, "kind" | "approveRuns" | "proposeBeforeApproval">): StartGate {
  if (!draft.approveRuns) return "immediate";
  if (draft.kind !== "command" && draft.proposeBeforeApproval) return "propose";
  return "approve";
}

export function JobPage() {
  const { id } = useParams();
  const location = useLocation();
  const [params] = useSearchParams();
  const initialFolder = params.get("folder")?.trim() ?? "";
  const jobId = id === undefined ? null : Number(id);
  const { data: job, error: loadError, setData: setJob } = usePoll(
    () => jobId === null ? Promise.resolve(null) : api.job(jobId), jobId === null ? null : 8000, [jobId],
  );

  if (jobId === null) return <JobEditor key={JSON.stringify([initialFolder, params.get("profile")])} job={null} initialFolder={initialFolder} onSaved={setJob} />;
  if (loadError && job?.id !== jobId) return <ErrorNote error={loadError} />;
  if (!job || job.id !== jobId) return <Skeleton rows={6} />;
  const reviewKey = location.state?.flowProposal ? location.key : location.state?.reviewKey;
  const editorKey = reviewKey ? `${job.id}:${reviewKey}` : job.id;
  return <><ErrorNote error={loadError} /><JobEditor key={editorKey} job={job} onSaved={setJob} /></>;
}

function JobEditor({ job, initialFolder = "", onSaved }: { job: Job | null; initialFolder?: string; onSaved: (job: Job) => void }) {
  const navigate = useNavigate();
  const panel = useSideChat();
  const [finding, setFinding] = useState<Finding>();
  const folderListId = useId();
  const location = useLocation();
  const [proposal] = useState(() => {
    const candidate = readFlowProposal(location.state?.flowProposal);
    return job && job.kind === "agent" && !job.archived && candidate?.jobId === job.id ? candidate : null;
  });
  const [draft, updateDraft] = useState<JobDraft>(() => job ? { ...jobToDraft(job), flow: proposal?.flow ?? job.flow ?? null }
    : { ...EMPTY_DRAFT, folder: initialFolder });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(!job || !!proposal);
  const [flowOnly, setFlowOnly] = useState(!!proposal);
  const [reviewing, setReviewing] = useState(!!proposal);
  const reviewState = reviewing ? { reviewKey: location.key } : null;
  const [flowStep, setFlowStep] = useState(() => proposal?.flow.steps.find((s, i) =>
    JSON.stringify(s) !== JSON.stringify(job?.flow?.steps[i]))?.id);
  const [params] = useSearchParams();
  const [editBase, setEditBase] = useState(proposal?.updatedAt ?? job?.updatedAt);
  const outdated = !!job && editing && job.updatedAt !== editBase;
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [checkingWatch, setCheckingWatch] = useState(false);
  const [watchBanner, setWatchBanner] = useState<string | null>(null);
  const [showPayloadBox, setShowPayloadBox] = useState(false);
  const [manualPayload, setManualPayload] = useState("");
  const preflightVersion = useRef(0);
  const [preflighting, setPreflighting] = useState(false);
  const [preflight, setPreflight] = useState<JobPreflightResult | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [watchExpanded, setWatchExpanded] = useState(() => Boolean(job?.watchCommand));
  const [releaseExpanded, setReleaseExpanded] = useState(() => Boolean(job?.releaseInstructions || job?.verifyCommand));
  const settings = usePoll(api.settings, null);
  // Keep the team snapshot the owner chose from. Never silently rebase a responsibility.
  const team = usePoll(() => job ? Promise.resolve(null) : api.team(), null);
  const ownerSelect = useRef<HTMLSelectElement>(null);
  const fromAgent = !job && params.has("profile");
  const [choice, setChoice] = useState(() => fromAgent ? params.get("profile") || ":review" : null);
  const [startPaused, setStartPaused] = useState(false);
  const isCommand = draft.kind === "command";
  const creatingAgent = !job && !isCommand;
  const profiles = team.data?.config.profiles ?? [];
  const origin = profiles.find(p => p.key === params.get("profile"));
  const agentName = (profile: typeof profiles[number]) => profiles.some(p => p.key !== profile.key && p.name === profile.name)
    ? `${profile.name} (${profile.key})` : profile.name;
  // null follows the repository as it is typed; "" explicitly opts out of matching.
  const matches = profiles.filter(p => choice === null ? !!draft.repoPath && p.repoPath === draft.repoPath : p.key === choice);
  const owner = creatingAgent && matches.length === 1 ? matches[0] : undefined;
  const lockedRepo = job?.profile?.repoPath ?? (choice ? owner?.repoPath : undefined);
  const repoPath = creatingAgent && lockedRepo ? lockedRepo : draft.repoPath;
  const delegated = [owner?.permissions?.approve && "approve runs", owner?.permissions?.release && "release changes"].filter(Boolean).join(" and ");
  const loadingAgents = !team.data && !team.error;
  const ownerError = !creatingAgent || choice === "" ? undefined
    : team.error ? "Couldn’t load agents. Retry or choose Unassigned."
    : !team.data ? undefined
    : !team.data.revision ? "Missing agent revision. Reload agents or choose Unassigned."
    : choice && !owner ? "Choose an available agent, match by repository or select Unassigned."
    : matches.length > 1 ? "Several agents use this repository. Choose one or select Unassigned."
    : delegated && owner ? `${agentName(owner)} can ${delegated}. Create the job paused and unassigned, then review the assignment in Agents.`
    : undefined;
  const listener = choice === "" && profiles.find(p => p.repoPath === repoPath && p.wakeOnEvents);
  const matchHint = listener ? `${agentName(listener)} will receive status alerts only.`
    : choice === null && draft.repoPath && !loadingAgents
      ? <span className="wrap-anywhere">{owner ? `Matched ${agentName(owner)}.` : "No match. This job will be unassigned."}</span>
      : undefined;
  const ownerBlocked = !!ownerError || (creatingAgent && choice !== "" && loadingAgents);
  const responsibility = owner && team.data ? { profile: owner.key, revision: team.data.revision } : undefined;
  const allJobs = usePoll(api.jobs, null);
  const existingFolders = useMemo(
    () =>
      [...new Set((allJobs.data ?? []).map((j) => j.folder).filter((f): f is string => Boolean(f)))].sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: "base" }),
      ),
    [allJobs.data],
  );

  const clearPreflight = () => {
    preflightVersion.current++;
    setPreflighting(false);
    setPreflight(null);
  };

  const setDraft = (next: Parameters<typeof updateDraft>[0]) => {
    clearPreflight();
    updateDraft(next);
  };

  const set = <K extends keyof JobDraft>(key: K, value: JobDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setSavedAt(null);
  };

  const chooseOwner = (key: string | null) => {
    // Keep the current checkout when unlocking it for a specialist or a standalone job.
    set("repoPath", repoPath);
    setChoice(key);
    setError(null);
    setFields(current => ({ ...current, responsibility: "" }));
  };

  const setStartGate = (gate: StartGate) => {
    setDraft((d) => ({
      ...d,
      approveRuns: gate !== "immediate",
      proposeBeforeApproval: gate === "propose" && d.kind !== "command",
    }));
    setSavedAt(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (outdated || saving || invalidFlow || ownerBlocked) return;
    clearPreflight();
    setSaving(true);
    setError(null);
    setFields({});
    try {
      const changes: Partial<JobDraft> = flowOnly ? { flow: draft.flow ?? null } :
        draft.kind === "command"
          ? {
              ...draft,
              agent: null,
              baseRef: "",
              prompt: "",
              flow: null,
              setupCommand: "",
              checkCommand: "",
              checkTimeoutMinutes: null,
              watchCommand: "",
              pushBranch: false,
              proposeBeforeApproval: false,
              releaseInstructions: "",
              verifyCommand: "",
              autoRelease: false,
              autoReverify: false,
            }
          : { ...draft, command: "", proposeBeforeApproval: draft.approveRuns && draft.proposeBeforeApproval };
      delete changes.enabled;
      const saved = job ? await api.patchJob(job.id, { ...changes, expectedUpdatedAt: editBase }).catch((error: unknown) => {
        if (!(error instanceof ApiError && error.status === 409 && error.message.includes("reviewWorkspace"))) throw error;
        if (!window.confirm("Keep this job’s private memory, specification and history for the changed task? Cancel and clone for a different responsibility.")) throw error;
        return api.patchJob(job.id, { ...changes, expectedUpdatedAt: editBase, reviewWorkspace: true });
      }) : await api.createJob({
        ...draft, ...changes, repoPath,
        ...(creatingAgent && startPaused ? { enabled: false } : {}),
        ...(responsibility ? { responsibility } : {}),
      });
      onSaved(saved);
      setSavedAt(Date.now());
      if (job) {
        setEditing(false);
        if (flowOnly) navigate("?view=flow", { replace: true, state: reviewState });
        setReviewing(false);
      }
      setDraft(jobToDraft(saved));
      if (!job) navigate(`/jobs/${saved.id}`, { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        setFields(err.fields);
        if (responsibility && err.status === 409) {
          chooseOwner(":review");
          team.setData(null);
          void team.refresh();
        }
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const expectsPayload = Boolean(job && job.kind === "agent" && (job.watchCommand || job.prompt.includes("{{payload}}")));

  const runNow = async (options?: { payload?: string; allowEmptyPayload?: boolean }) => {
    if (!job) return;
    if (expectsPayload && !options) {
      setShowPayloadBox((open) => !open);
      return;
    }
    if ((job.autoRelease || job.pushBranch || job.approveRuns || !job.enabled || job.kind === "command") &&
        !window.confirm(`Run “${job.name}” now?${!job.enabled ? " Runs once while paused." : ""}${job.approveRuns ? " Bypasses start approval." : ""}${job.kind === "command" ? " Executes directly in the job directory." : ""}${job.pushBranch ? " Pushes its branch." : ""}${job.autoRelease ? " Eligible changes release automatically." : ""}`)) return;
    setError(null);
    try {
      const run = await api.runJob(job.id, options);
      navigate(`/runs/${run.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const checkWatchNow = async () => {
    if (!job?.watchCommand) return;
    setCheckingWatch(true);
    setError(null);
    setWatchBanner(null);
    try {
      const res = await api.checkWatch(job.id);
      const refreshed = await api.job(job.id);
      onSaved(refreshed);
      if (res.runs.length === 1 && !res.error) {
        navigate(`/runs/${res.runs[0]!.id}`);
        return;
      }
      if (res.error) setError(res.error);
      else setWatchBanner(`Watch checked: ${res.runs.length} new item${res.runs.length === 1 ? "" : "s"}, ${res.seen} already seen.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingWatch(false);
    }
  };

  const runPreflight = async () => {
    const version = ++preflightVersion.current;
    setPreflight(null);
    setPreflighting(true);
    setError(null);
    setFields({});
    try {
      const res = job ? await api.preflightJob(job.id) : await api.preflightDraft({
        ...draft, repoPath, agent: draft.agent ?? owner?.launcher ?? null,
      });
      if (version === preflightVersion.current) setPreflight(res);
    } catch (err) {
      if (version !== preflightVersion.current) return;
      if (err instanceof ApiError) setFields(err.fields);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (version === preflightVersion.current) setPreflighting(false);
    }
  };

  const remove = async () => {
    if (!job || !window.confirm(`Delete "${job.name}" and its run history?${job.kind === "command" ? "" : " Branches it created stay in the repo."}`)) return;
    try {
      try {
        await api.deleteJob(job.id);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 409 && /workspace/i.test(err.message))) throw err;
        if (!window.confirm(`Permanently delete “${job.name}”, including its workspace, private notes, reports, findings and evidence? This cannot be undone.`)) return;
        await api.deleteJob(job.id, "delete");
      }
      navigate("/jobs");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  let invalidFlow = false;
  if (!isCommand && editing && draft.flow) {
    try { parseJobFlow(draft.flow); } catch { invalidFlow = true; }
  }
  const gate = startGateOf(draft);
  const profileName = job?.profile?.profileName ?? owner?.name;
  const defaultAgent = job?.profile?.launcher ?? owner?.launcher ?? settings.data?.defaultAgent;
  const agentIds = Object.keys(settings.data?.agents ?? { pi: null, claude: null, codex: null });
  const chosen = draft.agent === null ? null : settingsAgentOf(draft.agent);
  if (chosen && !agentIds.includes(chosen)) agentIds.push(chosen);

  const showWatch = watchExpanded || Boolean(draft.watchCommand.trim() || fields.watchCommand);
  const showRelease = releaseExpanded || Boolean(draft.releaseInstructions.trim() || draft.verifyCommand.trim() || fields.releaseInstructions || fields.verifyCommand || fields.autoRelease || fields.autoReverify);
  const advancedHasError = Boolean(fields.agent || fields.setupCommand || fields.checkTimeoutMinutes || fields.timeoutMinutes || fields.retries);
  const effectiveAgentLabel = isCommand
    ? null
    : draft.agent === null
      ? `${profileName ? "Agent default" : "Default"} (${agentLabel(defaultAgent ?? "pi")})`
      : agentLabel(draft.agent);
  const advancedSummary = [
    effectiveAgentLabel,
    `${draft.timeoutMinutes}m timeout`,
    `${draft.retries} retr${draft.retries === 1 ? "y" : "ies"}`,
    !isCommand && draft.setupCommand.trim() ? "setup set" : null,
    !isCommand && draft.pushBranch ? "pushes branch" : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const cancelEditing = job && <button type="button" className="btn btn-ghost" disabled={saving} onClick={() => {
    if (JSON.stringify(draft) !== JSON.stringify(jobToDraft(job)) && !window.confirm("Discard your unsaved job changes?")) return;
    clearPreflight();
    setEditing(false);
    if (reviewing) navigate("?view=flow", { replace: true, state: null });
    setReviewing(false);
    setError(null);
    setFields({});
  }}>Cancel editing</button>;

  return (
    <>
      <PageHeader
        title={job ? job.name : "New job"}
        meta={
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            {fromAgent ? <Link to={origin ? `/team#agent-${origin.key}` : "/team"} className="wrap-anywhere hover:text-bone">
              ← {origin ? agentName(origin) : "Agents"}
            </Link> : <Link to="/jobs" className="hover:text-bone">← Jobs</Link>}
            {job?.kind === "agent" && (job.profile
              ? <span className="wrap-anywhere">Agent: <Link className="underline decoration-steel underline-offset-4 hover:text-amber" to={`/team#agent-${job.profile.profile}`}>{[job.profile.productName, job.profile.profileName].filter(Boolean).join(" / ")}</Link></span>
              : !job.archived && <Link className="underline decoration-steel underline-offset-4 hover:text-amber" to="/team">Assign in Agents</Link>)}
            {job?.folder && (
              <>
                <span aria-hidden className="text-steel">
                  /
                </span>
                <Link
                  to={`/jobs?folder=${encodeURIComponent(job.folder)}`}
                  className="inline-flex items-center gap-1 hover:text-bone"
                >
                  <Folder aria-hidden className="size-3.5 text-amber" />
                  {job.folder}
                </Link>
              </>
            )}
          </div>
        }
        actions={
          job && (
            <>
              {editing && !flowOnly && cancelEditing}
              {!editing && (
                <>
                  <button type="button" className="btn btn-pi" onClick={() => setHandoffOpen(true)}>
                    <Terminal aria-hidden className="size-3.5" />
                    Open in Pi
                  </button>
                  <button type="button" className="btn btn-ghost" onClick={() => { setFinding(undefined); panel.setChatId(null); }}>
                    <MessagesSquare aria-hidden className="size-3.5" />
                    New chat
                  </button>
                  {job.archived ? <Link className="btn btn-ghost" to="?view=workspace">Archived · Clone job</Link> : <>
                  <label className="flex items-center gap-2 text-[13px] text-fog">
                    {job.enabled ? "Enabled" : "Paused"}
                    <Switch
                      checked={job.enabled}
                      label={job.enabled ? `Pause ${job.name}` : `Resume ${job.name}`}
                      onChange={(value) =>
                        void api.patchJob(job.id, { enabled: value }).then(onSaved, (err: Error) => setError(err.message))
                      }
                    />
                  </label>
                  {job.watchCommand && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!job.enabled || checkingWatch}
                      onClick={() => void checkWatchNow()}
                    >
                      <RadioTower aria-hidden className="size-3.5" />
                      {checkingWatch ? "Checking…" : "Check watch"}
                    </button>
                  )}
                  <button type="button" className="btn btn-ghost" onClick={() => void runNow()}>
                    <Play aria-hidden className="size-3.5" />
                    {expectsPayload ? "Run with payload…" : "Run now"}
                  </button>
                  </>}
                </>
              )}
            </>
          )
        }
      />

      {job && !editing && savedAt && <p role="status" className="mb-3 text-[13px] text-green">Changes saved.</p>}
      {job && !editing && error && <ErrorNote error={error} />}
      {job && !editing && showPayloadBox && (
        <div className="mb-6 grid max-w-[760px] gap-3 rounded-[12px] border border-steel/50 bg-inkwell/60 p-4">
          <div className="text-[13px] text-bone">Payload for manual run:</div>
          <textarea
            className="field min-h-[88px] resize-y font-mono text-[12px]"
            placeholder='{"id": "test-1", "title": "Sample item"}'
            value={manualPayload}
            onChange={(e) => setManualPayload(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!manualPayload.trim()}
              onClick={() => void runNow({ payload: manualPayload })}
            >
              <Play aria-hidden className="size-3.5" />
              Start run with payload
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => void runNow({ allowEmptyPayload: true })}>
              Run without payload
            </button>
            <button type="button" className="btn btn-ghost ml-auto" onClick={() => setShowPayloadBox(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {watchBanner && (
        <p role="status" className="mb-4 max-w-[760px] rounded-[10px] border border-steel/40 bg-inkwell/60 px-3.5 py-2 text-[13px] text-bone">
          {watchBanner}
        </p>
      )}

      <div className="grid gap-8">
        {job && !editing && (
          <JobViews job={job} investigate={(f) => { setFinding(f); panel.setChatId(null); }}
            onEdit={(onlyFlow = false, step, flow) => {
              setFlowStep(step);
              panel.onClose();
              setFlowOnly(onlyFlow);
              setError(null);
              setFields({});
              setEditBase(job.updatedAt);
              setDraft({ ...jobToDraft(job), flow: flow ?? job.flow ?? null });
              setEditing(true);
            }}
            history={<>
              <JobItems job={job} />
              {!!job.handoffs?.length && <JobHandoffs handoffs={job.handoffs} />}
            </>}>
            <JobOverview job={job} />
            <JobItems job={job} recent />
            {job.chats && job.chats.length > 0 && (
              <details className="min-w-0 border-y border-steel/30">
                <summary className="cursor-pointer py-3 text-[13px] font-semibold text-bone hover:text-amber">
                  Related chats ({job.chats.length})
                </summary>
                <RelatedChats chats={job.chats} selected={panel.chatId} onOpen={panel.setChatId} />
              </details>
            )}
          </JobViews>
        )}
        {editing && (
          <form onSubmit={(e) => void submit(e)} className={`grid min-w-0 ${flowOnly ? "max-w-[1060px] gap-4 [&_fieldset_:is(input,select,textarea,button)]:scroll-mb-40" : "max-w-[760px] gap-7"}`} noValidate>
            {outdated && job && <div className="grid gap-2 text-sm text-amber" role="alert">
              This job changed elsewhere. Copy your edits before reloading the latest settings.
              <button type="button" className="btn btn-ghost justify-self-start" onClick={() => {
                setDraft(jobToDraft(job));
                if (reviewing) navigate("?view=flow", { replace: true, state: null });
                setReviewing(false);
                setEditBase(job.updatedAt);
                setFields({});
                setError(null);
              }}>Reload settings</button>
            </div>}
            {flowOnly ? <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-semibold">{reviewing ? "Review proposed flow" : job?.flow ? "Edit flow" : "Create flow"}</h2>
                {draft.flow && <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={() => set("flow", null)}>Clear flow</button>}
              </div>
              <p className="max-w-[72ch] text-sm text-fog">This guide applies to future and queued work. The agent may adapt it. Checks and approvals stay in effect.</p>
              {reviewing && job?.flow && <details className="text-sm">
                <summary className="cursor-pointer font-semibold hover:text-amber">Current flow</summary>
                <p className="mt-2 leading-relaxed wrap-anywhere whitespace-pre-wrap text-fog">{flowGuide(job.flow)}</p>
              </details>}
              <fieldset disabled={saving} className="min-w-0">
                <FlowEditor initialStep={flowStep} value={draft.flow ?? null} onChange={(flow) => set("flow", flow)} />
              </fieldset>
              {job?.flow && !draft.flow && <p role="status" className="text-sm text-amber">Saving will remove the flow from future runs. Previous runs keep their original flow.</p>}
              <div className="save-bar flex flex-wrap items-center gap-3 bg-midnight">
                <button className="btn btn-primary" type="submit" disabled={saving || outdated || invalidFlow || JSON.stringify(draft.flow ?? null) === JSON.stringify(job?.flow ?? null)}>
                  {saving ? "Saving…" : job?.flow && !draft.flow ? "Remove flow" : "Save flow"}
                </button>
                {cancelEditing}
                <ErrorNote error={fields.flow ?? (Object.keys(fields).length ? `Check the job settings: ${Object.values(fields).join("; ")}` : error)} />
              </div>
            </> : <>
            <Section title="Task">
              {!job && (
                <div className="grid gap-1.5">
                  <div role="radiogroup" aria-label="Kind of job" className="segmented justify-self-start">
                    <SegmentButton checked={!isCommand} onClick={() => set("kind", "agent")}>
                      Agent
                    </SegmentButton>
                    <SegmentButton checked={isCommand} onClick={() => set("kind", "command")}>
                      Command
                    </SegmentButton>
                  </div>
                  {fields.kind && <p className="text-[12px] text-red">{fields.kind}</p>}
                </div>
              )}
              <div className="grid items-start gap-4 sm:grid-cols-[minmax(0,1fr)_220px]">
                <Field label="Name" error={fields.name}>
                  {(p) => (
                    <input
                      {...p}
                      className="field"
                      autoFocus={fromAgent}
                      value={draft.name}
                      onChange={(e) => set("name", e.target.value)}
                      placeholder={isCommand ? "Publish Mac package" : "Support triage"}
                    />
                  )}
                </Field>
                <Field label="Folder (optional)" error={fields.folder}>
                  {(p) => (
                    <>
                      <input
                        {...p}
                        list={folderListId}
                        className="field"
                        value={draft.folder}
                        onChange={(e) => set("folder", e.target.value)}
                        placeholder="Backups"
                      />
                      <datalist id={folderListId}>
                        {existingFolders.map((folder) => (
                          <option key={folder} value={folder} />
                        ))}
                      </datalist>
                    </>
                  )}
                </Field>
              </div>
              <Field label="Description (optional)" error={fields.description} hint="For people reading this job. This doesn’t change what runs.">
                {(p) => (
                  <textarea
                    {...p}
                    rows={2}
                    maxLength={1000}
                    className="field resize-y"
                    value={draft.description}
                    onChange={(e) => set("description", e.target.value)}
                    placeholder={isCommand ? "Backs up the project before the team starts work." : "Checks new support reports and proposes fixes for review."}
                  />
                )}
              </Field>
              {isCommand ? (
                <>
                  <Field label="Directory" error={fields.repoPath}>
                    {(p) => (
                      <PathPicker
                        {...p}
                        mode="directory"
                        value={draft.repoPath}
                        onChange={(value) => set("repoPath", value)}
                        placeholder="/Users/me/local_code/my-app"
                      />
                    )}
                  </Field>
                  <Field label="Shell command" error={fields.command}>
                    {(p) => (
                      <textarea
                        {...p}
                        className="field min-h-[88px] resize-y font-mono text-[13px] leading-relaxed"
                        value={draft.command}
                        onChange={(e) => set("command", e.target.value)}
                        placeholder="scripts/publish.sh"
                        spellCheck={false}
                        autoCapitalize="off"
                      />
                    )}
                  </Field>
                </>
              ) : (
                <>
                  {!job && <Field label="Responsible agent" error={ownerError || fields.responsibility || undefined} hint={matchHint}>
                    {p => <>
                      <select {...p} ref={ownerSelect} className="field min-w-0 scroll-mb-52" disabled={saving || loadingAgents}
                        value={choice === null ? ":auto" : choice && !owner ? ":review" : choice}
                        onChange={e => chooseOwner(e.target.value === ":auto" ? null : e.target.value)}>
                        {choice && !owner && <option disabled value=":review">{loadingAgents ? "Loading agents…" : "Choose agent"}</option>}
                        <option disabled={!team.data?.revision} value=":auto">
                          {loadingAgents && !choice ? "Loading agents…" : "Match by repository"}
                        </option>
                        <option value="">Unassigned</option>
                        {profiles.map(profile => <option key={profile.key} value={profile.key}>{agentName(profile)}</option>)}
                      </select>
                      {(team.error || (team.data && !team.data.revision)) && <button type="button" className="btn btn-ghost btn-sm justify-self-start" onClick={() => void team.refresh()}>Reload agents</button>}
                      {delegated && <button type="button" className="btn btn-ghost btn-sm justify-self-start whitespace-normal" onClick={() => {
                        chooseOwner("");
                        setStartPaused(true);
                      }}>Leave unassigned and start paused</button>}
                    </>}
                  </Field>}
                  <div className="grid items-start gap-4 sm:grid-cols-[minmax(0,1fr)_160px]">
                    <Field label="Repository" error={fields.repoPath}>
                      {(p) => lockedRepo || (creatingAgent && choice && loadingAgents) ? (
                        <textarea {...p} rows={2} className="field min-w-0 field-sizing-content resize-none font-mono text-[13px] wrap-anywhere" value={repoPath} readOnly />
                      ) : (
                        <PathPicker
                          {...p}
                          mode="repo"
                          value={draft.repoPath}
                          onChange={(value) => set("repoPath", value)}
                          placeholder="/Users/me/local_code/my-app"
                        />
                      )}
                    </Field>
                    <Field label="Base branch" error={fields.baseRef}>
                      {(p) => (
                        <input
                          {...p}
                          className="field font-mono text-[13px]"
                          value={draft.baseRef}
                          onChange={(e) => set("baseRef", e.target.value)}
                          spellCheck={false}
                          autoCapitalize="off"
                        />
                      )}
                    </Field>
                  </div>
                  <Field label="Instructions" error={fields.prompt} hint="Keep brief (5 to 10 lines); point to repo docs or scripts. Use {{payload}} for watch or webhook input.">
                    {(p) => (
                      <textarea
                        {...p}
                        className="field min-h-[150px] resize-y leading-relaxed"
                        value={draft.prompt}
                        onChange={(e) => set("prompt", e.target.value)}
                        placeholder="Triage and implement {{payload}} following docs/support-triage.md."
                      />
                    )}
                  </Field>
                  <details className="min-w-0 text-[13px]">
                    <summary className="cursor-pointer py-2 font-semibold hover:text-amber">
                      {draft.flow ? `Edit flow · ${draft.flow.steps.length} steps` : "Add a flow (optional)"}
                    </summary>
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <p className="text-fog">Suggested steps for the agent. Checks and approvals are separate.</p>
                      {draft.flow && <button type="button" className="btn btn-ghost btn-sm" disabled={saving}
                        onClick={() => set("flow", null)}>Clear flow</button>}
                    </div>
                    <FlowEditor value={draft.flow ?? null} onChange={(flow) => set("flow", flow)} />
                  </details>
                  {invalidFlow && <p className="text-[13px] text-red" role="alert">Fix the highlighted flow or clear it before saving.</p>}
                  <ErrorNote error={fields.flow} />
                </>
              )}
            </Section>

            <Section title="Triggers & gate">
              <ScheduleField value={draft.schedule} error={fields.schedule} onChange={(v) => set("schedule", v)} />
              {!isCommand && (
                showWatch ? (
                  <div className="grid gap-3">
                    <Field label="Watch filter command (JSON lines with id)" error={fields.watchCommand}>
                      {(p) => (
                        <input
                          {...p}
                          className="field font-mono text-[13px]"
                          value={draft.watchCommand}
                          onChange={(e) => set("watchCommand", e.target.value)}
                          placeholder="node scripts/watch-feed.mjs"
                          spellCheck={false}
                          autoCapitalize="off"
                        />
                      )}
                    </Field>
                    {job?.watchCommand && <WatchStatus job={job} />}
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm justify-self-start"
                    onClick={() => setWatchExpanded(true)}
                  >
                    <Plus aria-hidden className="size-3.5" />
                    Filter schedule with a watch command
                  </button>
                )
              )}
              <div className="grid gap-3">
                <ToggleRow
                  label="Webhook trigger"
                  checked={draft.webhookEnabled}
                  onChange={(v) => set("webhookEnabled", v)}
                />
                {draft.webhookEnabled && <WebhookDetails job={job} onRotated={(fresh) => { onSaved(fresh); setEditBase(fresh.updatedAt); }} />}
              </div>
              <div className="grid gap-2">
                <span className="text-[13px] font-semibold text-bone">When a trigger fires (schedule, watch, or webhook)</span>
                <div role="radiogroup" aria-label="Trigger start gate" className="segmented justify-self-start">
                  <SegmentButton checked={gate === "immediate"} onClick={() => setStartGate("immediate")}>
                    Start when triggered
                  </SegmentButton>
                  <SegmentButton checked={gate === "approve"} onClick={() => setStartGate("approve")}>
                    Approve first
                  </SegmentButton>
                  {!isCommand && (
                    <SegmentButton checked={gate === "propose"} onClick={() => setStartGate("propose")}>
                      Propose, then approve
                    </SegmentButton>
                  )}
                </div>
                <p className="text-[12.5px] leading-snug text-fog">
                  {gate === "immediate"
                    ? "Starts work automatically whenever a schedule, watch item, or webhook fires (no Inbox approval step). Creating or saving this job does not start a run right away."
                    : gate === "approve"
                      ? "Holds each triggered run in the Inbox as Needs approval."
                      : "Runs a read-only investigation first, then waits for approval before making changes."}{" "}
                  {gate !== "immediate" && job?.profile?.permissions?.approve && `${job.profile.profileName} can approve without asking you. `}
                  Manual runs (Run now) always start immediately.
                </p>
              </div>
            </Section>

            {!isCommand && (
              <Section title="Checks & release">
                <Field label="Check command" error={fields.checkCommand}>
                  {(p) => (
                    <input
                      {...p}
                      className="field font-mono text-[13px]"
                      value={draft.checkCommand}
                      onChange={(e) => set("checkCommand", e.target.value)}
                      placeholder="scripts/check-changes.sh"
                      spellCheck={false}
                      autoCapitalize="off"
                    />
                  )}
                </Field>
                {showRelease ? (
                  <div className="grid gap-4">
                    <Field label="Release instructions" error={fields.releaseInstructions}>
                      {(p) => (
                        <textarea
                          {...p}
                          className="field min-h-[104px] resize-y leading-relaxed"
                          value={draft.releaseInstructions}
                          onChange={(e) => set("releaseInstructions", e.target.value)}
                          placeholder='Rebase onto origin/main, run eval "$PI_JOBS_CHECK_COMMAND", deploy per AGENTS.md.'
                        />
                      )}
                    </Field>
                    <Field label="Verify command (runs on clean base after release)" error={fields.verifyCommand}>
                      {(p) => (
                        <input
                          {...p}
                          className="field font-mono text-[13px]"
                          value={draft.verifyCommand}
                          onChange={(e) => set("verifyCommand", e.target.value)}
                          placeholder="scripts/release-status"
                          spellCheck={false}
                          autoCapitalize="off"
                        />
                      )}
                    </Field>
                    <ToggleRow
                      label="Re-check pending releases every 15 minutes"
                      hint="Runs only the verify command, even with the Inbox closed. Use a repeatable check that prints “Still to ship:” for each missing delivery. A pass without those lines means fully released."
                      checked={draft.autoReverify}
                      onChange={(on) => set("autoReverify", on)}
                    />
                    {fields.autoReverify && <p className="text-[12px] text-red">{fields.autoReverify}</p>}
                    <div className="grid gap-1.5">
                      <span className="control-label text-bone">Release gate</span>
                      <div role="radiogroup" aria-label="Release gate" className="segmented justify-self-start">
                        <SegmentButton checked={!draft.autoRelease} onClick={() => set("autoRelease", false)}>
                          {job?.profile?.permissions?.release ? "Require approval" : "Manual approval"}
                        </SegmentButton>
                        <SegmentButton
                          checked={draft.autoRelease}
                          onClick={() => {
                            if (!draft.autoRelease && !window.confirm("Release automatically when check and verify pass?")) return;
                            set("autoRelease", true);
                          }}
                        >
                          Auto-release on passing check
                        </SegmentButton>
                      </div>
                      {job?.profile?.permissions?.release && <p className="text-[12px] text-fog">{job.profile.profileName} can release eligible checked changes without asking you.</p>}
                      {fields.autoRelease && <p className="text-[12px] text-red">{fields.autoRelease}</p>}
                      {draft.autoRelease && !draft.approveRuns && (draft.webhookEnabled || draft.watchCommand.trim()) && (
                        <p className="text-[12px] leading-snug text-amber">
                          External {draft.watchCommand.trim() ? "watch" : "webhook"} payloads can run and release without human review. Keep a start gate on unless the source is trusted.
                        </p>
                      )}
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm justify-self-start"
                    onClick={() => setReleaseExpanded(true)}
                  >
                    <Plus aria-hidden className="size-3.5" />
                    Add release step
                  </button>
                )}
              </Section>
            )}

            <details open={advancedHasError || undefined} className="rounded-[12px] border border-steel/30 bg-inkwell/25">
              <summary className="flex min-h-11 cursor-pointer flex-wrap items-center justify-between gap-2 px-4 py-2 text-[13px] font-semibold text-bone hover:text-amber">
                <span>Advanced</span>
                <span className="font-normal text-fog">{advancedSummary}</span>
              </summary>
              <div className="grid gap-5 border-t border-steel/30 px-4 py-4">
                {!isCommand && (
                  <div className="grid gap-3">
                    <span className="control-label text-bone">Launcher &amp; model</span>
                    <div role="radiogroup" aria-label="Launcher" className="segmented justify-self-start">
                      <SegmentButton checked={draft.agent === null} onClick={() => set("agent", null)}>
                        {profileName ? "Agent default" : "Default"}{defaultAgent ? ` (${agentLabel(defaultAgent)})` : ""}
                      </SegmentButton>
                      {agentIds.map((agent: AgentId) => (
                        <SegmentButton key={agent} checked={chosen === agent} onClick={() => chosen !== agent && set("agent", agent)}>
                          {agentLabel(agent)}
                        </SegmentButton>
                      ))}
                    </div>
                    {(chosen === "pi" || (draft.agent === null && (!defaultAgent || settingsAgentOf(defaultAgent) === "pi"))) && (
                      <div className="grid gap-1.5">
                        <label htmlFor="job-pi-model" className="text-[12px] font-semibold text-fog">
                          Pi model override
                        </label>
                        <PiModelSelect
                          id="job-pi-model"
                          value={draft.agent === null ? null : piModelOf(draft.agent)}
                          placeholder={draft.agent === null ? `${profileName ?? "Server default"} (${agentLabel(defaultAgent ?? "pi")})` : undefined}
                          onChange={(alias) => {
                            if (draft.agent === null) set("agent", alias ? `pi:${alias}` : null);
                            else set("agent", alias ? `pi:${alias}` : "pi");
                          }}
                        />
                      </div>
                    )}
                    {fields.agent && <p className="text-[12px] text-red">{fields.agent}</p>}
                  </div>
                )}

                {!isCommand && (
                  <Field label="Worktree setup command" error={fields.setupCommand}>
                    {(p) => (
                      <input
                        {...p}
                        className="field font-mono text-[13px]"
                        value={draft.setupCommand}
                        onChange={(e) => set("setupCommand", e.target.value)}
                        placeholder="npm ci --ignore-scripts --silent"
                        spellCheck={false}
                        autoCapitalize="off"
                      />
                    )}
                  </Field>
                )}

                <div className={`grid gap-4 ${isCommand ? "sm:grid-cols-2" : "sm:grid-cols-3"}`}>
                  <Field label="Timeout (awake min)" error={fields.timeoutMinutes}>
                    {(p) => (
                      <input
                        {...p}
                        type="number"
                        min={1}
                        max={1440}
                        className="field tabular-nums"
                        value={draft.timeoutMinutes}
                        onChange={(e) => set("timeoutMinutes", Number(e.target.value))}
                      />
                    )}
                  </Field>
                  {!isCommand && (
                    <Field label="Check timeout (min)" error={fields.checkTimeoutMinutes}>
                      {(p) => (
                        <input
                          {...p}
                          type="number"
                          min={1}
                          max={1440}
                          placeholder="20"
                          className="field tabular-nums"
                          value={draft.checkTimeoutMinutes ?? ""}
                          onChange={(e) => set("checkTimeoutMinutes", e.target.value === "" ? null : Number(e.target.value))}
                        />
                      )}
                    </Field>
                  )}
                  <Field label="Retries" error={fields.retries}>
                    {(p) => (
                      <input
                        {...p}
                        type="number"
                        min={0}
                        max={5}
                        className="field tabular-nums"
                        value={draft.retries}
                        onChange={(e) => set("retries", Number(e.target.value))}
                      />
                    )}
                  </Field>
                </div>

                {draft.schedule.trim() && (
                  <ToggleRow
                    label="Catch up missed scheduled runs after sleep or downtime"
                    checked={draft.catchUp}
                    onChange={(v) => set("catchUp", v)}
                  />
                )}
                {!isCommand && (
                  <ToggleRow
                    label="Push result branch to origin"
                    checked={draft.pushBranch}
                    onChange={(v) => set("pushBranch", v)}
                  />
                )}
              </div>
            </details>

            {preflight && (
              <div className="grid gap-1.5 rounded-[12px] border border-steel/40 bg-inkwell/50 p-3.5 text-[13px]">
                <div className="font-semibold text-bone">
                  {preflight.ok
                    ? "Preflight passed (nothing was saved and no run was started)"
                    : "Preflight found issues (nothing was saved and no run was started)"}
                </div>
                <ul className="grid gap-1 text-[12.5px]">
                  {preflight.steps.map((s) => (
                    <li
                      key={s.name}
                      className={s.status === "passed" ? "text-green" : s.status === "warning" ? "text-amber" : "text-red"}
                    >
                      <span className="font-mono">[{s.name}]</span> {s.detail}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="save-bar grid gap-2">
              <div className="flex flex-wrap items-center gap-3">
                <button type="submit" className="btn btn-primary" disabled={saving || outdated || invalidFlow || ownerBlocked}>
                  {saving ? "Saving…" : job ? "Save changes" : "Create job"}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  aria-describedby="preflight-effect-note"
                  disabled={saving || preflighting || ownerBlocked}
                  onClick={() => void runPreflight()}
                >
                  <ShieldCheck aria-hidden className="size-3.5" />
                  {preflighting ? "Checking…" : "Preflight"}
                </button>
                {creatingAgent && <label className="flex items-center gap-2 text-[13px]">
                  <input type="checkbox" checked={startPaused} disabled={saving} onChange={e => setStartPaused(e.target.checked)} />Start paused
                </label>}
                {ownerError ? <button type="button" className="min-h-9 text-[13px] text-red underline underline-offset-4" onClick={() => ownerSelect.current?.focus()}>
                  Check the responsible agent
                </button> : owner && <span role="status" className="text-[13px] wrap-anywhere text-fog">Agent: {agentName(owner)}</span>}
                {invalidFlow && <span className="text-[13px] text-red">Check the flow under Instructions.</span>}
                {savedAt && <span className="text-[13px] text-green">Saved</span>}
                {error && <span className="text-[13px] text-red">{error}</span>}
                {job && (
                  <button type="button" className="btn btn-danger ml-auto" disabled={outdated || saving} onClick={() => void remove()}>
                    <Trash2 aria-hidden className="size-3.5" />
                    Delete job
                  </button>
                )}
              </div>
              <p id="preflight-effect-note" className="text-[12.5px] leading-snug text-fog">
                {isCommand
                  ? "Preflight checks directory access and shell syntax without saving the job or executing the command."
                  : draft.watchCommand.trim()
                    ? "Preflight checks repo, base branch, agent binary, and syntax, and executes the watch command once read-only (up to 30s) without saving or queuing runs."
                    : "Preflight checks repo access, base branch, agent binary, and syntax without saving the job or starting a run."}
              </p>
            </div>
            </>}
          </form>
        )}
        {job && !editing && panel.chatId !== undefined && (
          <SideChat key={panel.chatId ?? `new:${finding?.id ?? ""}`} scope={{ jobId: job.id }} suggestedDir={job.repoPath} chatId={panel.chatId} finding={finding}
            setChatId={panel.setChatId} onClose={panel.onClose}
            questions={params.get("view") === "flow" && job.kind === "agent" && !job.archived ? [
              job.flow ? "Review recent reported paths and propose a flow improvement for my approval. Keep the brief and job rules unchanged."
                : "Draft a flow from this job’s instructions for my approval. Keep the brief and job rules unchanged.",
            ] : []}
            onItemsChanged={() => void api.job(job.id).then((fresh) => {
              onSaved(fresh);
              setDraft((current) => JSON.stringify(current) === JSON.stringify(jobToDraft(job)) ? jobToDraft(fresh) : current);
            }, (err: Error) => setError(err.message))} />
        )}
      </div>
      {job && handoffOpen && (
        <HandoffDialog
          target={{ kind: "job", jobId: job.id, title: job.name }}
          onClose={() => setHandoffOpen(false)}
          onHandedOff={() => void api.job(job.id).then(onSaved, () => undefined)}
        />
      )}
    </>
  );
}

function JobItems({ job, recent = false }: { job: Job; recent?: boolean }) {
  const { items, error } = useItems(4000, job.id);
  return (
    <section className="grid gap-3">
      {job.watchError && <p className="text-[13px] text-red">Watch failed: {job.watchError}</p>}
      {job.warnings && job.warnings.length > 0 && (
        <div className="grid gap-1 rounded-[10px] border border-amber/40 bg-amber/10 px-3.5 py-2.5 text-[12.5px] text-amber">
          {job.warnings.map((w, idx) => (
            <div key={idx} className="flex items-start gap-2">
              <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>{w}</span>
            </div>
          ))}
        </div>
      )}
      <div className="flex items-center justify-between gap-2">
        <h2 className="section-heading">Task history</h2>
        {recent && items && items.length > 3 && <Link to="?view=history" className="text-sm font-medium text-amber hover:underline">All history</Link>}
      </div>
      <ErrorNote error={error} />
      {items === null ? (
        <Skeleton />
      ) : items.length === 0 ? (
        <p className="rounded-[12px] border border-dashed border-steel/50 px-4 py-6 text-center text-[13px] text-fog">
          No runs yet.
        </p>
      ) : (
        <JobTaskHistory items={recent ? items.slice(0, 3) : items} job={job} />
      )}
    </section>
  );
}

/** Task history for a single job: leads with distinguishing time, outcome, and duration instead of repeating the job title. */
export function JobTaskHistory({ items, job }: { items: Item[]; job: Job }) {
  const now = useNow(30_000);
  return (
    <ul className="divide-y divide-steel/30 overflow-hidden rounded-[12px] border border-steel/35 bg-inkwell/35">
      {items.map((item) => {
        const latest = item.latest;
        const work = item.latestWork;
        const dur = runDuration(work, now);
        const delay = runDelaySummary(latest, now);
        const { reference } = itemFields(item.root);
        const payloadHeadline = summarizePayload(item.root.payload).headline;
        const fail = item.state === "failed" || work.status === "failed" || work.status === "timed_out" ? failureText(item) : null;
        const changes = item.withChanges?.commits ?? 0;
        const liveHeadline =
          item.state === "running"
            ? item.runs.find((r) => r.status === "running")?.live?.headline ?? null
            : null;
        // Pick the most distinguishing detail without repeating the job's own name.
        const detail =
          fail ??
          payloadHeadline ??
          work.summaryHeadline ??
          (changes > 0
            ? `${changes} commit${changes === 1 ? "" : "s"} on branch`
            : work.mode === "command" && work.exitCode !== null
              ? `Exit code ${work.exitCode}`
              : null);
        return (
          <li key={item.root.id} className="grid gap-1">
            <Link
              to={`/runs/${item.id}`}
              className="grid items-center gap-x-4 gap-y-2 px-4 py-3 transition-colors duration-150 hover:bg-inkwell/75 sm:grid-cols-[minmax(160px,auto)_minmax(0,1fr)_auto_auto] sm:px-5"
            >
              {/* 1. Time leads */}
              <div className="grid gap-0.5">
                <span className="text-[13.5px] font-semibold text-bone tabular-nums">
                  {dateTime(latest.startedAt ?? latest.createdAt)}
                </span>
                <span className="text-[12.5px] text-fog">
                  {relativeTime(latest.createdAt, now)} · #{item.id}
                </span>
              </div>

              {/* 2. Outcome & distinguishing detail */}
              <div className="grid min-w-0 gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ItemPill item={item} />
                  {reference && <span className="chip chip-mono">{reference}</span>}
                  <span className="text-[12.5px] text-fog">
                    {TRIGGER_LABELS[item.root.trigger]}
                    {item.runs.length > 1 && ` · ${item.runs.length} runs`}
                  </span>
                </div>
                {liveHeadline && <span className="font-mono text-[12.5px] break-words text-amber">{liveHeadline}</span>}
                {detail && (
                  <span className={`line-clamp-2 text-[13px] leading-snug break-words ${fail ? "text-red" : "text-bone/90"}`}>
                    {detail}
                  </span>
                )}
                {delay && <span className="text-[12.5px] text-amber">{delay}</span>}
                {isPendingRelease(item) && (
                  <>
                    <span className="line-clamp-2 text-[13px] break-words text-bone">
                      {work.stillToShip?.split("\n").join(" · ") ?? "Waiting for verification"}
                    </span>
                    <ReleaseChecks item={item} job={job} now={now} />
                  </>
                )}
              </div>

              {/* 3. Duration */}
              <div className={`text-[13px] font-medium tabular-nums sm:text-right ${dur.slept ? "text-amber" : "text-fog"}`}>
                {dur.text}
              </div>

              <ChevronRight aria-hidden className="hidden size-4 text-fog sm:block" />
            </Link>
            <Submission payload={item.root.payload} inboxItem={item.id} className="-mt-2 px-4 pb-2 sm:px-5" />
          </li>
        );
      })}
    </ul>
  );
}

/** Explain saved settings, not the unsaved draft or a guess about the job's purpose. */
export function JobOverview({ job }: { job: Job }) {
  const agent = job.kind === "agent";
  const scheduled = describeSchedule(job.schedule);
  const when = scheduled === job.schedule ? `on cron schedule ${scheduled}` : scheduled.toLowerCase();
  const trigger = [
    job.schedule && `${job.watchCommand ? "Checks for new items" : "Runs"} ${when}.`,
    job.watchCommand && !job.schedule && "Checks for new items on demand.",
    job.webhookToken && "A webhook can trigger a run.",
    job.feedback && "Receives reports from the Feedback button.",
    !job.feedback && !job.schedule && !job.webhookToken && !job.watchCommand && "Runs only when started manually.",
    job.enabled && job.nextRunAt && `Next: ${dateTime(job.nextRunAt)}.`,
  ].filter(Boolean).join(" ");
  const assigned = job.profile;
  const approval = assigned?.permissions?.approve ? `approval from you or ${assigned.profileName}` : "your approval";
  const gate = job.feedback
    ? "Feedback waits for approval. Open in Pi skips the proposal."
    : job.approveRuns
    ? job.proposeBeforeApproval ? `The agent prepares a proposal and waits for ${approval}.` : `New items wait for ${approval}.`
    : "New items start automatically.";
  const results = [
    job.checkCommand && "Runs checks before review.",
    job.pushBranch && "Pushes the working branch.",
    job.releaseInstructions
      ? job.autoRelease
        ? assigned?.permissions?.approve && !assigned.permissions.release ? `Work approved by ${assigned.profileName} waits for your release decision. Other eligible changes release automatically.` : "Releases eligible changes automatically."
        : job.localFixReleases ? "Main Chat can deploy independently reviewed UI fixes to your local server when autonomous work is on. Other releases need your approval."
        : assigned?.permissions?.release && job.checkCommand && job.verifyCommand ? `You or ${assigned.profileName} can release checked changes.` : "Requires your approval to release."
      : "Leaves changes on a branch for review.",
    job.verifyCommand && (job.autoReverify
      ? "Verifies the release and re-checks every 15 minutes until fully shipped."
      : "Verifies the release afterwards."),
  ].filter(Boolean).join(" ");
  const details = [
    ["Directory", job.repoPath], ["Schedule", job.schedule], ["Watch command", job.watchCommand],
    ["Setup", job.setupCommand], [agent ? "Agent instructions" : "Command", agent ? job.prompt : job.command],
    ["Checks", job.checkCommand], ["Release instructions", job.releaseInstructions], ["Verification", job.verifyCommand],
  ];
  return (
    <section aria-label="Job overview" className="grid min-w-0 gap-4">
      {job.description && <p className="max-w-[72ch] text-[16px] leading-relaxed break-words whitespace-pre-line text-bone">{job.description}</p>}
      <dl className="grid gap-3 border-y border-steel/40 py-4 text-[14px] leading-relaxed sm:grid-cols-[8rem_minmax(0,1fr)] sm:gap-x-5 sm:gap-y-2">
        {[
          ["When", (job.archived ? "Archived. " : job.enabled ? "" : "Paused. ") + trigger],
          ["Work", agent ? `Runs ${agentLabel(job.effectiveAgent)} in ${repoName(job.repoPath)} from ${job.baseRef}.` : `Runs a shell command in ${repoName(job.repoPath)}.`],
          ...(job.schedule || job.watchCommand || job.webhookToken ? [["Approval", gate]] : []),
          ...(agent ? [["Results", results]] : []),
        ].map(([label, text]) => (
          <div key={label} className="grid gap-0.5 sm:contents">
            <dt className="text-[13px] font-medium text-fog">{label}</dt>
            <dd className="min-w-0 break-words text-bone">{text}</dd>
          </div>
        ))}
      </dl>
      <details className="min-w-0 text-[13px]">
        <summary className="cursor-pointer font-semibold text-bone hover:text-amber">
          {agent ? "View instructions and configuration" : "View command and configuration"}
        </summary>
        <dl className="mt-4 grid gap-4">
          {details.map(([label, value]) => value && (
            <div className="grid min-w-0 gap-1" key={label}>
              <dt className="text-fog">{label}</dt>
              <dd className="max-h-64 overflow-auto rounded-md bg-abyss/70 px-3 py-2 font-mono text-[12px] break-words whitespace-pre-wrap">{value}</dd>
            </div>
          ))}
          <div>
            <dt className="text-fog">Run limits</dt>
            <dd>{job.timeoutMinutes} min timeout · {job.retries} {job.retries === 1 ? "retry" : "retries"}
              {job.checkCommand && job.checkTimeoutMinutes ? ` · ${job.checkTimeoutMinutes} min check timeout` : ""}
              {job.schedule && (job.catchUp ? " · Catches up missed runs" : " · Skips missed runs")}
            </dd>
          </div>
        </dl>
      </details>
    </section>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="grid gap-4">
      <legend className="section-label mb-3">{title}</legend>
      {children}
    </fieldset>
  );
}

function SegmentButton({ checked, onClick, children }: { checked: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" role="radio" aria-checked={checked} onClick={onClick}>
      {children}
    </button>
  );
}

function ToggleRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-5">
      <div>
        <div className="text-[13px] font-semibold">{label}</div>
        {hint && <p className="text-[12px] text-fog">{hint}</p>}
      </div>
      <Switch checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

function ScheduleField({ value, error, onChange }: { value: string; error?: string; onChange: (v: string) => void }) {
  const [preview, setPreview] = useState<SchedulePreview | null>(null);
  const expression = value.trim();
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;

  useEffect(() => {
    if (!expression) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      api.schedulePreview(expression).then((p) => !stale && setPreview(p), () => {});
    }, 250);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [expression]);

  const tzLabel = preview?.timeZone ?? browserTz;
  const firstRun = preview?.valid && preview.next[0] ? dateTime(preview.next[0]) : null;
  const hint = !expression
    ? `No schedule set. Saving creates the job without starting a run; trigger it manually with Run now or via webhook. Cron schedules use server local time (${browserTz}).`
    : preview?.valid && firstRun
      ? `Evaluated in server timezone (${tzLabel}). First run fires ${firstRun} (saving does not run immediately). Next runs: ${preview.next.map(dateTime).join(" · ")}.`
      : `Evaluated in server timezone (${browserTz}). Saving does not run immediately.`;
  const invalidNote = expression && preview && !preview.valid ? (preview.error ?? "Invalid cron expression") : undefined;

  return (
    <Field label="Schedule" error={error ?? invalidNote} hint={hint}>
      {(p) => (
        <div className="grid gap-2">
          <input
            {...p}
            className="field font-mono text-[13px]"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder="Cron expression, e.g. 0 6 * * * (leave empty for manual/webhook only)"
            spellCheck={false}
            autoCapitalize="off"
          />
          <div className="flex flex-wrap gap-1.5">
            {[{ label: "None", expression: "" }, ...SCHEDULE_PRESETS].map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => onChange(preset.expression)}
                aria-pressed={expression === preset.expression}
                className="control-label rounded-full border border-steel/60 px-2.5 py-1 text-fog transition-colors duration-150 hover:bg-channel hover:text-bone aria-pressed:border-bone aria-pressed:bg-bone aria-pressed:text-midnight"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </Field>
  );
}

function WatchStatus({ job }: { job: Job }) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<WatchResult | null>(null);
  const [history, setHistory] = useState<WatchRunRecord[] | null>(job.watchRuns ?? null);
  const [error, setError] = useState<string | null>(null);
  const check = async () => {
    setChecking(true);
    setError(null);
    try {
      setResult(await api.checkWatch(job.id));
      const watches = await api.jobWatches(job.id);
      setHistory(watches.runs);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };
  const loadHistory = async () => {
    if (history !== null) return;
    const watches = await api.jobWatches(job.id).catch(() => ({ runs: [] }));
    setHistory(watches.runs);
  };
  const problem = error ?? (result ? result.error : job.watchError);
  const summary = result
    ? `Checked: ${result.runs.length} new, ${result.seen} seen.`
    : job.watchCheckedAt
      ? `Last checked ${dateTime(job.watchCheckedAt)}.`
      : "Not checked yet.";
  return (
    <div className="grid gap-2 rounded-[10px] border border-steel/40 bg-inkwell/40 px-3.5 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-[12.5px] text-fog" role="status">
          {summary}
        </span>
        <button type="button" className="btn btn-ghost btn-sm" disabled={checking || !job.enabled} onClick={() => void check()}>
          <RadioTower aria-hidden className="size-3.5" />
          {checking ? "Checking…" : "Check now"}
        </button>
      </div>
      {problem && <p className="text-[12px] leading-snug text-red">{problem}</p>}
      <details className="text-[12px] text-fog" onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && void loadHistory()}>
        <summary className="cursor-pointer hover:text-bone">Recent checks</summary>
        <div className="mt-2 grid gap-1.5">
          {!history || history.length === 0 ? (
            <span>No watch history yet.</span>
          ) : (
            history.slice(0, 6).map((w) => (
              <div key={w.id} className="rounded-[8px] border border-steel/30 bg-midnight/60 px-2.5 py-1.5">
                <div className="flex flex-wrap justify-between gap-2">
                  <span className={w.status === "failed" ? "text-red" : "text-green"}>
                    {w.status} · {w.startedCount} started, {w.seenCount} seen ({w.durationMs} ms)
                  </span>
                  <span>{dateTime(w.checkedAt)}</span>
                </div>
                {w.error && <div className="mt-0.5 text-red">{w.error}</div>}
                {w.stderr && <pre className="mt-1 max-h-36 overflow-auto font-mono text-[11px] whitespace-pre-wrap text-bone/80">{w.stderr}</pre>}
              </div>
            ))
          )}
        </div>
      </details>
    </div>
  );
}

function WebhookDetails({ job, onRotated }: { job: Job | null; onRotated: (job: Job) => void }) {
  if (!job?.webhookToken) {
    return <p className="text-[12.5px] text-fog">Save the job to generate its webhook URL and token.</p>;
  }
  const url = apiUrl(job.webhookPath);
  const curl = `curl -X POST ${url} \\\n  -H "Authorization: Bearer ${job.webhookToken}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"title": "Crash when saving"}'`;
  const rotate = async () => {
    if (window.confirm("Rotate webhook token? Callers using the current one will stop working.")) onRotated(await api.rotateToken(job.id));
  };
  return (
    <div className="grid gap-2 rounded-[10px] border border-steel/40 bg-inkwell/40 p-3">
      <div className="flex items-center justify-between gap-3">
        <span className="font-mono text-[12px] text-fog">{url}</span>
        <div className="flex shrink-0">
          <CopyButton value={curl} label="Copy curl command" />
          <button type="button" className="icon-btn" title="Make a new token" aria-label="Make a new token" onClick={() => void rotate()}>
            <RefreshCw className="size-4" />
          </button>
        </div>
      </div>
      <pre className="log-view overflow-x-auto rounded-[9px] px-3 py-2 text-bone">{curl}</pre>
    </div>
  );
}
