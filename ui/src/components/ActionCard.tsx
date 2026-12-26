import { Check, ChevronRight, Folder, ShieldAlert, X } from "lucide-react";
import { Fragment, useContext, useMemo, useState } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { CopyButton } from "@/components/ui";
import { parseJobFlow } from "../../../shared/job-flow";
import { FlowDetails } from "./flow/FlowDetails";
import { agentLabel, type ChatAction } from "@/lib/api";
import { OpenChatContext } from "@/lib/dock";
import { diffLines } from "@/lib/diff";
import { describeSchedule, formatValue } from "@/lib/format";

const STATUS: Record<ChatAction["status"], [string, string] | null> = {
  proposed: null,
  applied: ["Applied", "pill-green"],
  failed: ["Failed", "pill-red"],
  dismissed: ["Dismissed", "pill-muted"],
  invalid: ["Can't apply", "pill-red"],
};

type FieldKind = "scalar" | "code" | "prose";

interface FieldMeta {
  label: string;
  kind: FieldKind;
  mono?: boolean;
}

const FIELD_META: Record<string, FieldMeta> = {
  name: { label: "Name", kind: "scalar" },
  description: { label: "Description", kind: "scalar" },
  folder: { label: "Folder", kind: "scalar" },
  jobs: { label: "Jobs", kind: "scalar" },
  moves: { label: "Folder moves", kind: "prose" },
  kind: { label: "Kind", kind: "scalar" },
  repoPath: { label: "Repository", kind: "scalar", mono: true },
  cwd: { label: "Folder", kind: "scalar", mono: true },
  allowedDirs: { label: "Folders", kind: "code", mono: true },
  baseRef: { label: "Base branch", kind: "scalar", mono: true },
  prompt: { label: "Instructions", kind: "prose" },
  flow: { label: "Suggested flow", kind: "code" },
  instructions: { label: "Message", kind: "prose" },
  message: { label: "Message", kind: "prose" },
  items: { label: "Items", kind: "prose" },
  command: { label: "Command", kind: "code", mono: true },
  agent: { label: "Agent", kind: "scalar" },
  defaultAgent: { label: "Default agent", kind: "scalar" },
  schedule: { label: "Schedule", kind: "scalar" },
  webhookEnabled: { label: "Webhook", kind: "scalar" },
  timeoutMinutes: { label: "Timeout", kind: "scalar" },
  retries: { label: "Retries", kind: "scalar" },
  catchUp: { label: "Catch up missed runs", kind: "scalar" },
  checkCommand: { label: "Check command", kind: "code", mono: true },
  pushBranch: { label: "Push result branch", kind: "scalar" },
  watchCommand: { label: "Watch command", kind: "code", mono: true },
  approveRuns: { label: "Approve before running", kind: "scalar" },
  proposeBeforeApproval: { label: "Propose before approval", kind: "scalar" },
  releaseInstructions: { label: "Release instructions", kind: "prose" },
  verifyCommand: { label: "Verify command", kind: "code", mono: true },
  autoRelease: { label: "Release automatically", kind: "scalar" },
  autoReverify: { label: "Re-check pending releases every 15 minutes", kind: "scalar" },
  enabled: { label: "Status", kind: "scalar" },
  maxConcurrent: { label: "Max concurrent runs", kind: "scalar" },
  notifyCommand: { label: "Notify command", kind: "code", mono: true },
  publicUrl: { label: "UI address", kind: "scalar", mono: true },
};

function fieldMeta(field: string): FieldMeta {
  if (Object.hasOwn(FIELD_META, field)) return FIELD_META[field]!;
  const agentCmd = /^agents\.([^.]+)\.command$/.exec(field);
  if (agentCmd) return { label: `Agent ${agentCmd[1]} command`, kind: "code", mono: true };
  const agentEntry = /^agents\.([^.]+)$/.exec(field);
  if (agentEntry) return { label: `Agent ${agentEntry[1]}`, kind: "code", mono: true };
  const words = field
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/[_.-]+/g, " ")
    .trim()
    .toLowerCase();
  return { label: words ? words[0]!.toUpperCase() + words.slice(1) : field, kind: "scalar" };
}

function formatHumanScalar(field: string, value: unknown): string {
  if (value === null || value === undefined || value === "") {
    if (field === "agent") return "Default";
    if (field === "folder") return "(unfiled)";
    return "(none)";
  }
  if (typeof value === "boolean") {
    if (field === "enabled") return value ? "Enabled" : "Paused";
    return value ? "On" : "Off";
  }
  if (field === "kind" && (value === "agent" || value === "command")) {
    return value === "agent" ? "Agent" : "Command";
  }
  if ((field === "agent" || field === "defaultAgent") && typeof value === "string") {
    return agentLabel(value);
  }
  if (field === "schedule" && typeof value === "string") {
    const described = describeSchedule(value);
    return described === value ? value : `${described} (${value})`;
  }
  if (field === "timeoutMinutes" && typeof value === "number") {
    return `${value} min`;
  }
  return formatValue(value);
}

/** Makes raw camelCase field names in server-generated action titles human-readable. */
function formatActionTitle(action: ChatAction): string {
  if ((action.type === "update_job" || action.type === "update_settings") && action.changes.length > 0) {
    const rawList = action.changes.map((c) => c.field).join(", ");
    const suffix = `: ${rawList}`;
    if (action.title.endsWith(suffix)) {
      const humanList = action.changes.map((c) => fieldMeta(c.field).label).join(", ");
      return `${action.title.slice(0, -suffix.length)}: ${humanList}`;
    }
  }
  if (action.type === "follow_up") {
    return action.title.replace(/ of (job #\d+ "[^"]+")'s item$/, " · $1");
  }
  return action.title;
}

function rawString(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function isLongOrMultiline(change: ChatAction["changes"][number], kind: FieldKind): boolean {
  const before = rawString(change.before);
  const after = rawString(change.after);
  if (before.includes("\n") || after.includes("\n")) return true;
  if (kind === "prose") return true;
  const maxInline = kind === "code" ? 90 : 120;
  return before.length > maxInline || after.length > maxInline;
}

function snippet(text: string, maxChars = 190): { preview: string; truncated: boolean } {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars && !text.includes("\n")) return { preview: collapsed, truncated: false };
  if (collapsed.length <= maxChars) return { preview: collapsed, truncated: text.trim().split("\n").length > 3 };
  const cut = collapsed.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  const clean = lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut;
  return { preview: `${clean.replace(/[,;:\s]+$/, "")}…`, truncated: true };
}

/** Renders an `organize_jobs` proposal grouped by destination folder so the owner can scan it at a glance. */
function OrganizeMovesView({ text }: { text: string }) {
  const groups = useMemo(() => {
    const byDest = new Map<string, { label: string; from: string | null }[]>();
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^(.+?):\s+(.+?)\s+→\s+(.+)$/.exec(line);
      if (!match) {
        const list = byDest.get("") ?? [];
        list.push({ label: line, from: null });
        byDest.set("", list);
        continue;
      }
      const [, jobLabel, fromRaw, toRaw] = match;
      const dest = toRaw === "(unfiled)" ? "(unfiled)" : toRaw!;
      const from = fromRaw === "(unfiled)" ? null : fromRaw!;
      const list = byDest.get(dest) ?? [];
      list.push({ label: jobLabel!, from });
      byDest.set(dest, list);
    }
    return [...byDest.entries()].sort(([a], [b]) => {
      if (a === "(unfiled)") return 1;
      if (b === "(unfiled)") return -1;
      return a.localeCompare(b, undefined, { sensitivity: "base" });
    });
  }, [text]);

  return (
    <div className="grid gap-2">
      {groups.map(([folder, items]) => (
        <div key={folder} className="rounded-[9px] border border-steel/30 bg-abyss/40 px-3 py-2">
          <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-bone">
            <Folder aria-hidden className={`size-3.5 shrink-0 ${folder === "(unfiled)" ? "text-fog" : "text-amber"}`} />
            <span>{folder === "(unfiled)" ? "Unfiled" : folder}</span>
            <span className="text-[11.5px] font-normal text-fog">({items.length})</span>
          </div>
          <ul className="mt-1.5 grid gap-1 text-[12.5px] text-bone/90">
            {items.map((item, idx) => (
              <li key={idx} className="flex flex-wrap items-baseline gap-x-2">
                <span>{item.label}</span>
                {item.from && <span className="text-[11.5px] text-fog">from {item.from}</span>}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** A single prose message (e.g. a follow-up instruction): readable text by default, expandable if long. */
function MessageChange({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const { preview, truncated } = useMemo(() => snippet(text, 220), [text]);
  if (!truncated) {
    return <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-bone/90">{text}</p>;
  }
  return (
    <div className="grid gap-1.5">
      <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-bone/90">{expanded ? text : preview}</p>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="inline-flex items-center gap-1 text-[12px] font-semibold text-fog hover:text-bone"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          <ChevronRight aria-hidden className={`size-3.5 transition-transform duration-150 ${expanded ? "rotate-90" : ""}`} />
          {expanded ? "Hide full message" : "Show full message"}
        </button>
        {expanded && <CopyButton value={text} label="Copy message" />}
      </div>
    </div>
  );
}

/** A long prose or code field (prompt, watch script, command, release instructions): concise summary with expandable diff & full view. */
function ExpandableChange({
  change,
  meta,
  isNew,
  defaultOpen = false,
}: {
  change: ChatAction["changes"][number];
  meta: FieldMeta;
  isNew: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const before = rawString(change.before);
  const after = rawString(change.after);
  const flow = useMemo(() => {
    if (change.field !== "flow") return null;
    try { return parseJobFlow(change.after); } catch { return null; }
  }, [change.field, change.after]);
  const isUpdate = !isNew && before.length > 0 && after.length > 0;
  const isRemoved = !isNew && before.length > 0 && after.length === 0;
  const [view, setView] = useState<"diff" | "full">(isUpdate ? "diff" : "full");
  const diff = useMemo(() => (isUpdate ? diffLines(before, after, 2) : null), [isUpdate, before, after]);
  const lineCount = after ? after.split("\n").length : before.split("\n").length;
  const isCode = meta.kind === "code";
  const expandLabel = isUpdate ? "Show diff" : isCode ? "Show full code" : "Show full";
  const fullTabLabel = isCode ? "Full code" : "Full text";
  const previewText = !isCode && after ? snippet(after, 150).preview : null;

  return (
    <div className="overflow-hidden rounded-[9px] border border-steel/30 bg-abyss/40">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left transition-colors duration-150 hover:bg-inkwell/50"
      >
        <ChevronRight aria-hidden className={`size-3.5 shrink-0 text-fog transition-transform duration-150 ${open ? "rotate-90" : ""}`} />
        <span className="text-[13px] font-semibold text-bone">{meta.label}</span>
        {isUpdate && diff ? (
          <span className="font-mono text-[12px] tabular-nums">
            <span className="text-green">+{diff.additions}</span>{" "}
            <span className="text-red">−{diff.deletions}</span>
          </span>
        ) : isRemoved ? (
          <span className="text-[12px] text-red">Removed · {lineCount} line{lineCount === 1 ? "" : "s"}</span>
        ) : (
          <span className="text-[12px] text-fog">
            {lineCount} line{lineCount === 1 ? "" : "s"}
          </span>
        )}
        <span className="ml-auto shrink-0 text-[12px] font-semibold text-fog">{open ? "Hide" : expandLabel}</span>
      </button>

      {!open && previewText && !isUpdate && (
        <p className="border-t border-steel/20 px-3 py-2 text-[12.5px] leading-snug text-fog">{previewText}</p>
      )}

      {open && (
        <div className="border-t border-steel/30">
          {flow && <div className="p-3"><FlowDetails flow={flow} /></div>}
          <div className="flex flex-wrap items-center justify-between gap-2 bg-inkwell/40 px-3 py-1.5">
            {isUpdate ? (
              <div role="group" aria-label={`${meta.label} view`} className="segmented">
                <button type="button" aria-pressed={view === "diff"} onClick={() => setView("diff")}>
                  Diff
                </button>
                <button type="button" aria-pressed={view === "full"} onClick={() => setView("full")}>
                  {fullTabLabel}
                </button>
              </div>
            ) : (
              <span className="text-[12px] text-fog">{isRemoved ? "Previous value" : fullTabLabel}</span>
            )}
            <CopyButton value={after || before} label={`Copy ${meta.label.toLowerCase()}`} />
          </div>

          {isUpdate && view === "diff" && diff ? (
            <div className="diff-view max-h-96 overflow-auto border-t border-steel/25">
              {diff.hunks.length === 0 ? (
                <p className="px-3 py-2 text-[12px] text-fog">No line differences.</p>
              ) : (
                <pre className={isCode ? "" : "!min-w-0"}>
                  {diff.hunks.map((hunk, hunkIndex) => (
                    <Fragment key={hunkIndex}>
                      {hunk.skippedBefore > 0 && (
                        <span className="diff-hunk py-0.5 text-[11.5px]">
                          … {hunk.skippedBefore} unchanged line{hunk.skippedBefore === 1 ? "" : "s"} …
                        </span>
                      )}
                      {hunk.lines.map((line, lineIndex) => (
                        <span
                          key={lineIndex}
                          className={`${line.kind === "add" ? "diff-add" : line.kind === "del" ? "diff-del" : ""} ${
                            isCode ? "" : "!whitespace-pre-wrap break-words"
                          }`}
                        >
                          {line.kind === "add" ? "+ " : line.kind === "del" ? "− " : "  "}
                          {line.text || " "}
                        </span>
                      ))}
                    </Fragment>
                  ))}
                </pre>
              )}
            </div>
          ) : isCode ? (
            <pre className="log-view max-h-96 overflow-auto border-t border-steel/25 px-3.5 py-2.5 text-bone whitespace-pre">
              {isRemoved ? before : after}
            </pre>
          ) : (
            <div className="max-h-96 overflow-auto border-t border-steel/25 bg-abyss/70 px-3.5 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap break-words text-bone">
              {isRemoved ? before : after}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ActionResult({ action }: { action: ChatAction }) {
  const inRouter = useInRouterContext();
  const openChat = useContext(OpenChatContext);
  if (!action.result) return null;
  const chatId = action.resultChatId ?? (/\bchat #(\d+)\b/.exec(action.result)?.[1] ? Number(/\bchat #(\d+)\b/.exec(action.result)![1]) : undefined);
  const runId =
    chatId === undefined
      ? (action.resultRunId ?? (/\brun #(\d+)\b/.exec(action.result)?.[1] ? Number(/\brun #(\d+)\b/.exec(action.result)![1]) : undefined))
      : undefined;
  const jobId =
    chatId === undefined && runId === undefined
      ? (action.resultJobId ?? (/\bjob #(\d+)\b/.exec(action.result)?.[1] ? Number(/\bjob #(\d+)\b/.exec(action.result)![1]) : undefined))
      : undefined;
  const to = chatId !== undefined ? `/chats/${chatId}` : runId !== undefined ? `/runs/${runId}` : jobId !== undefined ? `/jobs/${jobId}` : null;
  const linkLabel =
    chatId !== undefined ? `Open chat #${chatId}` : runId !== undefined ? `Open run #${runId}` : jobId !== undefined ? `Open job #${jobId}` : null;
  return (
    <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-green">
      <span>{action.result}</span>
      {to && linkLabel && inRouter && (
        <Link to={to} onClick={(event) => {
          if (!openChat || !action.resultChatId || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          openChat(action.resultChatId);
        }} className="text-[12px] font-semibold text-bone underline decoration-steel hover:text-amber hover:decoration-amber">
          {linkLabel} →
        </Link>
      )}
    </p>
  );
}

/**
 * One proposed change: human-readable summary and fields by default, with one-click expansion
 * for diffs and full code/instructions. Risky ones are marked for a careful read.
 */
export function ActionCard({
  action,
  secret,
  busy,
  onDecide,
}: {
  action: ChatAction;
  /** A token the action created, shown once. */
  secret?: string;
  busy: boolean;
  onDecide: (decision: "apply" | "dismiss") => void;
}) {
  const status = STATUS[action.status];
  const isNew = action.changes.every((change) => change.before === null);
  const decidedQuiet = action.status === "applied" || action.status === "dismissed";
  const [showDetails, setShowDetails] = useState(false);

  const scalarChanges: { change: ChatAction["changes"][number]; meta: FieldMeta }[] = [];
  const blockChanges: { change: ChatAction["changes"][number]; meta: FieldMeta }[] = [];
  for (const change of action.changes) {
    const meta = fieldMeta(change.field);
    if (isLongOrMultiline(change, meta.kind)) blockChanges.push({ change, meta });
    else scalarChanges.push({ change, meta });
  }

  const singleFollowUpMessage =
    action.type === "follow_up" &&
    action.changes.length === 1 &&
    action.changes[0]!.field === "instructions" &&
    typeof action.changes[0]!.after === "string";

  const organizeMoves =
    action.type === "organize_jobs" &&
    action.changes.length === 1 &&
    action.changes[0]!.field === "moves" &&
    typeof action.changes[0]!.after === "string"
      ? action.changes[0]!.after
      : null;

  const hasChanges = action.changes.length > 0;
  const detailsVisible = !decidedQuiet || showDetails;

  return (
    <div
      className={`grid gap-2.5 rounded-[10px] border px-4 py-3 ${
        action.risky && action.status === "proposed" ? "border-amber/60 bg-amber/5" : "border-steel/35 bg-inkwell/50"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        {action.risky && action.status === "proposed" && (
          <span className="pill pill-amber" title="Runs commands, publishes, ships, deletes or handles tokens: inspect before applying">
            <ShieldAlert aria-hidden className="size-3" />
            Review carefully
          </span>
        )}
        {status && (
          <span className={`pill ${status[1]}`}>
            <span aria-hidden className="size-1.5 rounded-full bg-current" />
            {status[0]}
          </span>
        )}
        <span className="min-w-0 flex-1 text-[14px] font-semibold text-bone">{formatActionTitle(action)}</span>
        {decidedQuiet && hasChanges && (
          <button
            type="button"
            aria-expanded={showDetails}
            onClick={() => setShowDetails((open) => !open)}
            className="inline-flex items-center gap-1 text-[12px] font-semibold text-fog hover:text-bone"
          >
            <ChevronRight aria-hidden className={`size-3.5 transition-transform duration-150 ${showDetails ? "rotate-90" : ""}`} />
            {showDetails ? "Hide details" : "Details"}
          </button>
        )}
      </div>

      {action.summary && <p className="text-[13.5px] leading-relaxed text-bone/90">{action.summary}</p>}

      {detailsVisible && hasChanges && (
        <div className="grid gap-2.5">
          {singleFollowUpMessage ? (
            <MessageChange text={action.changes[0]!.after as string} />
          ) : organizeMoves !== null ? (
            <OrganizeMovesView text={organizeMoves} />
          ) : (
            <>
              {scalarChanges.length > 0 && (
                <dl className={isNew ? "grid gap-x-6 gap-y-1.5 text-[13px] sm:grid-cols-2" : "grid gap-1.5 text-[13px]"}>
                  {scalarChanges.map(({ change, meta }) => {
                    const beforeLabel = formatHumanScalar(change.field, change.before);
                    const afterLabel = formatHumanScalar(change.field, change.after);
                    const valueClass = meta.mono ? "font-mono text-[12.5px] break-all" : "break-words";
                    return (
                      <div key={change.field} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <dt className="text-fog">{meta.label}</dt>
                        <dd className="min-w-0 text-bone">
                          {!isNew && (
                            <>
                              <span className={`${valueClass} text-fog line-through decoration-fog/60`}>{beforeLabel}</span>
                              <span aria-hidden className="mx-1.5 text-fog">
                                →
                              </span>
                            </>
                          )}
                          <span className={valueClass}>{afterLabel}</span>
                        </dd>
                      </div>
                    );
                  })}
                </dl>
              )}

              {blockChanges.length > 0 && (
                <div className="grid gap-2">
                  {blockChanges.map(({ change, meta }) => (
                    <ExpandableChange
                      key={change.field}
                      change={change}
                      meta={meta}
                      isNew={isNew}
                      defaultOpen={(action.type === "start_session" || change.field === "flow") && action.status === "proposed"}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <ActionResult action={action} />
      {action.error && <p className="text-[13px] text-red">{action.error}</p>}
      {secret && (
        <div className="grid gap-1.5 rounded-[8px] border border-amber/50 px-3 py-2">
          <p className="text-[12px] text-fog">Shown once, and never to the agent. Copy it now.</p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="font-mono text-[13px] break-all text-bone">{secret}</code>
            <CopyButton value={secret} />
          </div>
        </div>
      )}

      {action.status === "proposed" && (
        <div className="flex flex-wrap gap-2 pt-0.5">
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => onDecide("apply")}>
            <Check aria-hidden className="size-3.5" />
            Apply
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onDecide("dismiss")}>
            <X aria-hidden className="size-3.5" />
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
