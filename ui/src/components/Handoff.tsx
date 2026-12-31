import { Check, Copy, ExternalLink, FolderGit2, Terminal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { AgentSelect } from "@/components/AgentSelect";
import { CopyButton, ErrorNote, Skeleton } from "@/components/ui";
import {
  ApiError,
  agentLabel,
  api,
  type AgentId,
  type HandoffCwdKind,
  type HandoffPromptPreview,
  type HandoffRecord,
  type HandoffSummary,
  type ManagementContext,
} from "@/lib/api";
import { dateTime, relativeTime } from "@/lib/format";
import { canResume, focusLabel, formatTmuxTarget, handoffStatus, openHandoffSession } from "@/lib/handoff";
import { useNow } from "@/lib/usePoll";

const CWD_KIND_LABELS: Record<HandoffCwdKind, string> = {
  kept_worktree: "Reusing item worktree",
  branch_worktree: "Will attach worktree on item branch",
  repo: "Repository / job directory",
  triage: "Separate directory for work across repositories",
};

export type HandoffTarget =
  | { kind: "manage"; context: ManagementContext; title: string }
  | { kind: "triage"; runIds: number[]; note: string; agent: AgentId | null; title: string }
  | { kind: "item"; runId: number; title: string }
  | { kind: "job"; jobId: number; title: string };

type ScopeItems = NonNullable<HandoffPromptPreview["items"]>;
const reviewLabels = { batch: "batch", release: "release attempt" };

function ScopeList({ items, exceptions = false }: { items: ScopeItems; exceptions?: boolean }) {
  const rows = items.map(({ itemId, title, reviewReason }) => (
    <li key={itemId} className="wrap-anywhere">
      <span className="text-fog">#{itemId}</span> {title}
      {reviewReason && <span className="text-fog"> · {reviewLabels[reviewReason]}</span>}
    </li>
  ));
  if (rows.length <= 3) return <ul>{rows}</ul>;
  const visible = exceptions ? 3 : 0;
  return <>
    {exceptions && <ul>{rows.slice(0, visible)}</ul>}
    <details>
      <summary className="cursor-pointer text-bone">{exceptions ? `${rows.length - visible} more` : `See these ${rows.length} items`}</summary>
      <ul>{rows.slice(visible)}</ul>
    </details>
  </>;
}

function HandoffScope({ preview }: { preview: HandoffPromptPreview }) {
  const { items, kind } = preview;
  if (!items?.length) return <p className="text-[13px] text-amber">Return batches and existing release attempts to pi-jobs for final review.</p>;
  const review = items.filter((item) => item.reviewReason);
  const other = items.filter((item) => !item.reviewReason);
  const reason = review.length === 1 && review[0]?.reviewReason;
  return <div className="grid gap-2 text-[13px]">
    {review.length > 0 && <div>
      <p className="font-semibold text-amber">
        Pi can’t close {reason ? `this ${reviewLabels[reason]}` : `these ${review.length} items`}. Return to pi-jobs for final review.
      </p>
      {kind === "triage" && <ScopeList items={review} exceptions />}
    </div>}
    {other.length > 0 && <div>
      <p className="text-fog">Pi can close {kind === "item" ? "this item" : `${other.length} ${other.length === 1 ? "item" : "items"}`} only after verifying an approved release.</p>
      {kind === "triage" && <ScopeList items={other} />}
    </div>}
  </div>;
}

/** Modal showing the generated "Prompt for agent" (copyable & editable) and one-click handoff to a new tmux Pi session. */
export function HandoffDialog({
  target: initialTarget,
  onClose,
  onHandedOff,
}: {
  target: HandoffTarget;
  onClose: () => void;
  onHandedOff?: (handoff: HandoffRecord) => void;
}) {
  // Parent pages poll for new data. Do not regenerate a briefing the owner is editing.
  const [target] = useState(initialTarget);
  const [preview, setPreview] = useState<HandoffPromptPreview | null>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [prompt, setPrompt] = useState("");
  const [instructions, setInstructions] = useState("");
  const briefing = instructions.trim() ? prompt.trimEnd() + "\n\nOwner request:\n" + instructions.trim() : prompt;
  const [agent, setAgent] = useState<AgentId | null>(null);
  const [copied, setCopied] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [stalePreview, setStalePreview] = useState<string | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [launched, setLaunched] = useState<HandoffRecord | null>(null);
  const [opening, setOpening] = useState(false);
  const [openNote, setOpenNote] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stale = false;
    const req = target.kind === "manage" ? api.managePrompt(target.context) : target.kind === "triage"
      ? api.triageHandoffPrompt(target.runIds, target.note, target.agent)
      : target.kind === "item" ? api.runHandoffPrompt(target.runId) : api.jobHandoffPrompt(target.jobId);
    req.then(
      (loaded) => {
        if (stale) return;
        setPreview(loaded);
        setPrompt(loaded.prompt);
        setAgent(null);
      },
      (err: unknown) => {
        if (!stale) setLoadError(err instanceof Error ? err : new Error(String(err)));
      },
    );
    return () => {
      stale = true;
    };
  }, [target]);

  useEffect(() => {
    const opener = document.activeElement;
    closeRef.current?.focus();
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab" && dialogRef.current) {
        const nodes = dialogRef.current.querySelectorAll<HTMLElement>("button:enabled, a[href], input:enabled, textarea:enabled, select:enabled, summary");
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (document.activeElement === (e.shiftKey ? first : last)) {
          e.preventDefault();
          (e.shiftKey ? last : first)?.focus();
        }
      }
      if (e.key === "Escape" && !e.isComposing && !launching) {
        // Don't let the same key dismiss the dialog that regains focus.
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [launching, onClose]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copyPrompt = () => {
    if (!prompt) return;
    void navigator.clipboard.writeText(briefing).then(() => setCopied(true), () => setLaunchError("Could not copy. Select the text and copy it manually."));
  };

  const launch = async () => {
    if (!preview || launching || stalePreview) return;
    setLaunching(true);
    setLaunchError(null);
    setAgentError(null);
    try {
      const payload = {
        prompt: briefing,
        ...(agent ? { agent } : {}),
        ...(preview.revision !== undefined && { expectedRevision: preview.revision }),
      };
      const record = target.kind === "manage" ? await api.manageHandoff(target.context, payload) : target.kind === "triage"
        ? await api.handoffTriage(target.runIds, { ...payload, note: target.note, agent: agent ?? preview.defaultAgent })
        : target.kind === "item" ? await api.handoffRun(target.runId, { ...payload, agent: agent ?? preview.defaultAgent }) : await api.handoffJob(target.jobId, payload);
      setLaunched(record);
      onHandedOff?.(record);
    } catch (err) {
      if (err instanceof ApiError && err.fields.agent) setAgentError(err.fields.agent);
      if (err instanceof ApiError && err.fields.expectedRevision) setStalePreview(err.message);
      else setLaunchError(err instanceof Error ? err.message : String(err));
    } finally {
      setLaunching(false);
    }
  };

  const openSession = async () => {
    if (!launched || opening) return;
    setOpening(true);
    setLaunchError(null);
    setOpenNote(null);
    try {
      const res = await openHandoffSession(launched);
      if (res.message) setOpenNote(res.message);
    } catch (err) {
      setLaunchError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-abyss/75 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget && !launching) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="handoff-dialog-title"
        className="grid max-h-[90dvh] w-full max-w-[740px] grid-cols-1 gap-4 overflow-y-auto rounded-[16px] border border-steel/60 bg-inkwell p-5 text-bone shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="grid min-w-0 gap-1">
            <h2 id="handoff-dialog-title" className="flex items-center gap-2 text-[17px] font-semibold text-bone">
              <Terminal aria-hidden className="size-4 text-amber" />
              {launched ? "Pi session opened" : target.kind === "manage" ? "Open in Pi" : target.kind === "job" ? "Open job in Pi" : "Continue in Pi"}
            </h2>
            <p className="wrap-anywhere text-[12.5px] text-fog">
              {target.kind === "item" ? preview?.items?.[0]?.title ?? target.title : target.title}
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="icon-btn shrink-0"
            aria-label="Close"
            disabled={launching}
            onClick={onClose}
          >
            <X className="size-4" />
          </button>
        </div>

        <ErrorNote error={loadError ?? launchError} />

        {!preview && !loadError && <Skeleton rows={4} />}

        {launched ? (
          <div className="grid min-w-0 gap-4">
            <div className="grid min-w-0 gap-2 rounded-[12px] border border-green/40 bg-green/10 p-4 text-[13px]">
              <p className="font-semibold text-green">
                Opened tmux window <span className="font-mono">{launched.tmuxWindowName}</span> ({launched.currentTarget ?? launched.tmuxTarget})
              </p>
              <details className="min-w-0">
              <summary className="cursor-pointer text-bone">Session details</summary>
              <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[12.5px]">
                <dt className="text-fog">Agent</dt>
                <dd className="text-bone">{agentLabel(launched.agent)}</dd>
                {launched.sessionId && (
                  <>
                    <dt className="text-fog">Session ID</dt>
                    <dd className="break-all font-mono text-bone">{launched.sessionId}</dd>
                  </>
                )}
                <dt className="text-fog">Directory</dt>
                <dd className="min-w-0 truncate font-mono text-bone" title={launched.cwd}>
                  {launched.cwd}
                </dd>
                {launched.branch && (
                  <>
                    <dt className="text-fog">Branch</dt>
                    <dd className="min-w-0 truncate font-mono text-bone">{launched.branch}</dd>
                  </>
                )}
                <dt className="text-fog">Handoff file</dt>
                <dd className="min-w-0 truncate font-mono text-bone" title={launched.handoffFile}>
                  {launched.handoffFile}
                </dd>
              </dl>
              </details>
            </div>

            <div className="flex min-w-0 items-center justify-between gap-2 rounded-[10px] border border-steel/40 bg-inkwell/60 px-3 py-2">
              <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[12px] text-bone">{launched.attachCommand}</code>
              <CopyButton value={launched.attachCommand} label="Copy tmux command" />
            </div>

            {openNote && <p className="text-[12.5px] text-green">{openNote}</p>}
            {!launched.terminalUrl && (
              <p className="text-[12px] text-fog">
                Set a web terminal URL (such as <code className="font-mono text-bone">/terminal/</code>) in{" "}
                <Link to="/settings" onClick={onClose} className="text-bone underline hover:text-amber">
                  Settings
                </Link>{" "}
                to open Pi sessions in a browser tab directly.
              </p>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button type="button" className="btn btn-ghost" onClick={copyPrompt}>
                {copied ? <Check aria-hidden className="size-3.5 text-green" /> : <Copy aria-hidden className="size-3.5" />}
                {copied ? "Copied prompt" : "Copy prompt"}
              </button>
              <button type="button" className="btn btn-primary" disabled={opening} onClick={() => void openSession()}>
                <ExternalLink aria-hidden className="size-3.5" />
                {opening ? "Opening…" : launched.terminalUrl ? "Open Pi session" : "Focus in tmux"}
              </button>
              <button type="button" className="btn btn-ghost" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        ) : preview ? (
          <>
            {(target.kind === "item" || target.kind === "triage") && <HandoffScope preview={preview} />}
            <details open={!preview.tmuxAvailable} className="min-w-0">
            <summary className="cursor-pointer text-[13px] text-fog">Session location</summary>
            <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-lg border border-steel/35 bg-inkwell/45 px-4 py-3 text-[12.5px]">
              <dt className="text-fog">Directory</dt>
              <dd className="min-w-0 break-all font-mono text-bone">
                {preview.cwd}
                <span className="ml-2 font-sans text-[11.5px] text-amber">· {CWD_KIND_LABELS[preview.cwdKind]}</span>
              </dd>
              {preview.branch && (
                <>
                  <dt className="text-fog">Branch</dt>
                  <dd className="min-w-0 truncate font-mono text-bone">{preview.branch}</dd>
                </>
              )}
              <dt className="text-fog">tmux target</dt>
              <dd className="min-w-0 font-mono text-bone">
                session {preview.tmuxSession} · window {preview.windowName}
                {!preview.tmuxAvailable && <span className="ml-2 font-sans text-red">(tmux not found on server PATH)</span>}
              </dd>
            </dl>
            </details>

            {target.kind === "manage" && <>
              <label className="grid gap-2 text-sm font-semibold">
                What should Pi look into?
                <textarea className="field min-h-24 resize-y font-normal" disabled={launching}
                  placeholder="Optional instructions" value={instructions} onChange={(e) => setInstructions(e.target.value)} />
              </label>
              <p className="text-[13px] text-fog">This interactive session won’t reserve items or approve changes.</p>
            </>}
            {(target.kind === "item" || target.kind === "triage") && (
              <p className="text-[13px] text-fog">
                {target.kind === "triage" && "One session covers the selection. You decide which items to approve. "}
                Pi will investigate and recommend a solution and checks. Say “Proceed” to implement and test,
                or “Proceed and release” to also ship the agreed work without approving each commit.
                New runs wait until the item is closed or returned.
                Opening Pi grants no approval. These are instructions, not a sandbox.
              </p>
            )}
            <div className="grid gap-1.5">
              <label htmlFor="handoff-agent" className="text-[12px] font-semibold text-fog">
                Pi agent or model
              </label>
              <AgentSelect
                id="handoff-agent"
                ariaLabel="Pi agent for handoff"
                piOnly
                className="field max-w-[340px] text-[13px]"
                value={agent}
                defaultLabel={`Default (${agentLabel(preview.defaultAgent)})`}
                error={agentError}
                disabled={launching}
                onChange={(next) => {
                  setAgent(next);
                  setAgentError(null);
                }}
              />
            </div>

            <details className="min-w-0" open={target.kind === "job" || !!stalePreview}>
              <summary className="cursor-pointer text-[13px] font-semibold text-bone">Review or edit briefing</summary>
              <label className="sr-only" htmlFor="handoff-prompt">Prompt for agent</label>
              <textarea
                id="handoff-prompt"
                className="field mt-2 min-h-48 resize-y font-mono text-[12px] leading-relaxed"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                disabled={launching}
              />
              <p className="text-[11.5px] text-fog">
                Pi saves this prompt locally and opens a tmux window.
                {(target.kind === "item" || target.kind === "triage") && " Copying the prompt alone does not reserve work in pi-jobs."}
              </p>
            </details>

            <ErrorNote error={stalePreview} />
            <div className="sticky -bottom-5 -mx-5 -mb-5 flex flex-wrap items-center justify-end gap-2 border-t border-steel/50 bg-inkwell px-4 py-3">
              <button type="button" className="btn btn-ghost" disabled={launching} onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn btn-ghost" onClick={copyPrompt}>
                {copied ? <Check aria-hidden className="size-3.5 text-green" /> : <Copy aria-hidden className="size-3.5" />}
                {copied ? "Copied prompt" : "Copy prompt"}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={launching || !!stalePreview || !prompt.trim() || !preview.tmuxAvailable}
                onClick={() => void launch()}
              >
                <Terminal aria-hidden className="size-3.5" />
                {launching ? "Starting Pi session…" : target.kind === "triage" ? "Open one Pi session" : target.kind === "job" || target.kind === "manage" ? "Open Pi session" : "Continue in Pi"}
              </button>
            </div>
          </>
        ) : null}
      </div>
    </div>, document.body,
  );
}

function SessionDetails({ handoff }: { handoff: HandoffRecord }) {
  return (
    <div className="grid min-w-0 gap-1 text-[12px] text-fog">
      <span>
        {dateTime(handoff.createdAt)}
        {handoff.requestedBy && ` · ${handoff.requestedBy}`}
        {handoff.runId && ` · Run #${handoff.runId}`}
      </span>
      {handoff.sessionId && (
        <div className="flex flex-wrap items-center gap-2">
          <code className="break-all text-bone">{handoff.sessionId}</code>
          <CopyButton value={handoff.sessionId} label="Copy Pi session ID" />
        </div>
      )}
      {handoff.resumeCommand && (!handoff.alive || handoff.exitCode != null) && (
        <div className="flex min-w-0 items-center gap-2">
          <span>Resume</span>
          <code className="min-w-0 overflow-x-auto whitespace-nowrap text-bone">{handoff.resumeCommand}</code>
          <CopyButton value={handoff.resumeCommand} label="Copy Pi resume command" />
        </div>
      )}
    </div>
  );
}

export function ReturnToJobs({ ids, onReturned, bulk = false }: { ids: number[]; onReturned: () => void; bulk?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const countLabel = `${ids.length} item${ids.length === 1 ? "" : "s"}`;
  const giveBack = async () => {
    if (
      !window.confirm(
        `Return ${ids.length === 1 ? "this item" : countLabel} to the pi-jobs Inbox? Save the outcome and stop Pi work on ${ids.length === 1 ? "this item" : "these items"} first. pi-jobs will regain control to approve, combine, or run ${ids.length === 1 ? "it" : "them"}. Returning does not stop your Pi terminal, copy the conversation, or start a run.`,
      )
    )
      return;
    setBusy(true);
    setError(null);
    try {
      await api.returnHandoffs(ids);
      onReturned();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={busy}
        title={`Return control of ${ids.length === 1 ? "this item" : countLabel} to the pi-jobs Inbox so it can be approved, combined, or run again. Does not stop Pi or start runs.`}
        onClick={() => void giveBack()}
      >
        {busy ? "Returning…" : bulk ? `Return ${countLabel} to Inbox` : "Return item to Inbox"}
      </button>
      {error && <span role="alert" className="text-[12px] text-red">{error}</span>}
    </>
  );
}

/** Status line on an item page marking it as handed to a bespoke Pi session, with a direct link to open/focus it. */
export function HandoffBanner({
  handoffs,
  onNewHandoff,
  onReturned,
}: {
  handoffs: HandoffRecord[];
  onNewHandoff?: () => void;
  onReturned?: () => void;
}) {
  const now = useNow(30_000);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  if (handoffs.length === 0) return null;
  const latest = handoffs[0]!;
  const earlier = handoffs.slice(1);
  const live = latest.alive && latest.exitCode == null && latest.sessionId;
  const targetLabel = latest.currentTarget ?? latest.tmuxTarget;

  const handleOpen = async (h: HandoffRecord) => {
    setBusyId(h.id);
    setError(null);
    setNote(null);
    try {
      const res = await openHandoffSession(h);
      if (res.message) setNote(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      aria-label={latest.returnedAt ? "Returned to pi-jobs Inbox" : "Held by interactive Pi"}
      className={`grid gap-2.5 rounded-[12px] border px-4 py-3 text-[13px] ${
        latest.alive ? "border-amber/45 bg-amber/10" : "border-steel/45 bg-inkwell/45"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="grid min-w-0 gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Terminal aria-hidden className={`size-4 shrink-0 ${latest.alive ? "text-amber" : "text-fog"}`} />
            <span className={`font-semibold ${latest.alive ? "text-amber" : "text-bone"}`}>
              {latest.returnedAt ? "Returned to pi-jobs Inbox" : "Held by interactive Pi"}
            </span>
            <span className={`chip ${live ? "border-green/40 text-green" : ""}`}>
              <span aria-hidden className={`mr-1 inline-block size-1.5 rounded-full ${live ? "bg-green" : "bg-fog"}`} />
              {handoffStatus(latest)}
            </span>
            <span className="font-mono text-[12px] text-bone">{latest.tmuxWindowName}</span>
            <span className="text-[12px] text-fog">({formatTmuxTarget(targetLabel)})</span>
            <span className="text-[12px] text-fog">
              · {agentLabel(latest.agent)} · {relativeTime(latest.createdAt, now)}
            </span>
          </div>
          {!latest.returnedAt && (
            <p className="text-[12.5px] leading-snug text-bone/85">
              Owned by your interactive Pi terminal. Approvals, follow-ups, and releases stay paused in pi-jobs until Pi resolves this item or you return it to the Inbox.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-fog">
            <FolderGit2 aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate font-mono text-bone/90" title={latest.cwd}>
              {latest.cwd}
            </span>
            {latest.branch && (
              <>
                <span aria-hidden>·</span>
                <span className="font-mono text-bone/90">{latest.branch}</span>
              </>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!latest.returnedAt && onReturned && <ReturnToJobs ids={[latest.id]} onReturned={onReturned} />}
          {canResume(latest) && <ResumeInPi handoff={latest} onResumed={onReturned} />}
          {latest.alive ? (
            <button
              type="button"
              className={`btn btn-sm ${live ? "btn-pi" : "btn-ghost"}`}
              disabled={busyId !== null}
              onClick={() => void handleOpen(latest)}
            >
              <ExternalLink aria-hidden className="size-3.5" />
              {busyId === latest.id ? "Opening…" : focusLabel(latest)}
            </button>
          ) : (
            latest.returnedAt && onNewHandoff && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={onNewHandoff}>
                <Terminal aria-hidden className="size-3.5" />
                Continue in Pi
              </button>
            )
          )}
          {latest.alive && <CopyButton value={latest.attachCommand} label="Copy tmux command" />}
        </div>
      </div>

      {note && <p className="text-[12px] text-green">{note}</p>}
      {error && <p className="text-[12px] text-red">{error}</p>}

      <details className="text-[12px] text-fog">
        <summary className="cursor-pointer hover:text-bone">
          Session details{earlier.length > 0 ? ` · ${earlier.length} earlier` : ""}
        </summary>
        <div className="mt-2 grid gap-2">
          <SessionDetails handoff={latest} />
          <div className="flex items-center justify-between gap-2 rounded-[8px] border border-steel/35 bg-midnight/50 px-3 py-1.5">
            <span className="min-w-0 truncate font-mono text-[11.5px] text-bone" title={latest.handoffFile}>
              {latest.handoffFile}
            </span>
            <CopyButton value={latest.handoffFile} label="Copy handoff file path" />
          </div>
          {latest.alive && (
            <code className="min-w-0 overflow-x-auto font-mono text-[11.5px] text-bone">{latest.attachCommand}</code>
          )}
          {earlier.length > 0 && (
            <ul className="grid gap-1 pt-1">
              {earlier.map((h) => (
                <li key={h.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-[11.5px] text-bone">
                    {h.tmuxWindowName} ({h.currentTarget ?? h.tmuxTarget}) · {agentLabel(h.agent)} · {handoffStatus(h)}
                  </span>
                  <span className="flex items-center gap-2">
                    <span className="text-fog">{relativeTime(h.createdAt, now)}</span>
                    {h.alive && (
                      <button
                        type="button"
                        className="font-semibold text-amber hover:underline"
                        disabled={busyId !== null}
                        onClick={() => void handleOpen(h)}
                      >
                        {h.terminalUrl ? "Open" : "Focus"}
                      </button>
                    )}
                  </span>
                  <div className="w-full">
                    <SessionDetails handoff={h} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </details>
    </section>
  );
}

/** Compact chip shown on item pills / Inbox cards when an item has been handed to a bespoke Pi session. */
export function HandoffChip({ handoff }: { handoff: HandoffSummary }) {
  if (handoff.returnedAt) return null;
  const target = formatTmuxTarget(handoff.tmuxTarget);
  return (
    <span
      className={`chip ${handoff.alive ? "border-amber/45 text-amber" : ""}`}
      title={`Owned by interactive Pi (${target}, ${handoffStatus(handoff)}). Automatic runs wait until returned to the pi-jobs Inbox.`}
    >
      <Terminal aria-hidden className="mr-1 inline-block size-3" />
      {handoff.alive && handoff.exitCode == null ? `Held by Pi · ${target}` : "Held by Pi"}
    </span>
  );
}

export function ResumeInPi({ handoff, onResumed }: { handoff: HandoffRecord | HandoffSummary; onResumed?: (message: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  async function resume() {
    setBusy(true);
    setError(null);
    try {
      const result = await openHandoffSession(handoff, true);
      setMessage(result.message);
      onResumed?.(result.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return <div className="grid min-w-0 gap-1">
    <button type="button" className="btn btn-pi btn-sm" disabled={busy} onClick={() => void resume()}>
      <Terminal aria-hidden className="size-4" />{busy ? "Resuming…" : "Resume in Pi"}
    </button>
    {message && <span role="status" className="text-xs text-fog">{message}</span>}
    <ErrorNote error={error} />
  </div>;
}

export function JobHandoffs({ handoffs }: { handoffs: HandoffRecord[] }) {
  const now = useNow(30_000);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  if (handoffs.length === 0) return null;

  const open = async (h: HandoffRecord) => {
    setBusyId(h.id);
    setError(null);
    setNote(null);
    try {
      const res = await openHandoffSession(h);
      if (res.message) setNote(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="grid max-w-[760px] gap-2.5">
      <h2 className="section-label">Pi sessions</h2>
      {note && <p className="text-[12.5px] text-green">{note}</p>}
      {error && <p className="text-[12.5px] text-red">{error}</p>}
      <ul className="divide-y divide-steel/30 overflow-hidden rounded-[12px] border border-steel/30 bg-inkwell/30">
        {handoffs.map((h) => (
          <li key={h.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-[13px]">
            <div className="grid min-w-0 gap-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <Terminal aria-hidden className={`size-3.5 shrink-0 ${h.alive ? "text-amber" : "text-fog"}`} />
                <span className="font-mono font-semibold text-bone">{h.tmuxWindowName}</span>
                <span className="font-mono text-[12px] text-fog">({h.currentTarget ?? h.tmuxTarget})</span>
                <span className={`chip ${h.alive && h.exitCode == null && h.sessionId ? "border-green/40 text-green" : ""}`}>{handoffStatus(h)}</span>
                <span className="text-[12px] text-fog">· {agentLabel(h.agent)}</span>
              </div>
              <span className="truncate font-mono text-[11.5px] text-fog" title={h.handoffFile}>
                {h.handoffFile} · {relativeTime(h.createdAt, now)}
              </span>
              <SessionDetails handoff={h} />
            </div>
            <div className="flex items-center gap-2">
              {canResume(h) ? <ResumeInPi handoff={h} /> : h.alive && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busyId !== null}
                  onClick={() => void open(h)}
                >
                  <ExternalLink aria-hidden className="size-3.5" />
                  {busyId === h.id ? "Opening…" : focusLabel(h)}
                </button>
              )}
              {h.alive && <CopyButton value={h.attachCommand} label="Copy tmux command" />}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
