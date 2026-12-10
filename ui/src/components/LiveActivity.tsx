import { AlertCircle, Check, LoaderCircle, MessageSquare, Sparkles, Terminal } from "lucide-react";
import { useEffect, useRef } from "react";
import { Markdown } from "@/components/Markdown";
import type { LiveActivityEntry, LiveStatus, PhaseName, RunPhase } from "@/lib/api";

const PHASE_LABELS: Record<PhaseName, string> = {
  setup: "Setup",
  agent: "Agent",
  checkpoint: "Commit",
  check: "Check",
  verify: "Verify",
  push: "Push",
};

function formatPhaseElapsed(phase: RunPhase, now: number): string {
  const start = Date.parse(phase.startedAt);
  const end = phase.finishedAt ? Date.parse(phase.finishedAt) : now;
  const sec = Math.max(0, Math.round((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${min}m` : `${min}m ${rem}s`;
}

function formatRecency(updatedAt: string, now: number): string {
  const sec = Math.max(0, Math.round((now - Date.parse(updatedAt)) / 1000));
  if (sec < 5) return "active";
  if (sec < 60) return `updated ${sec}s ago`;
  const min = Math.floor(sec / 60);
  return `updated ${min}m ago`;
}

function EntryIcon({ entry }: { entry: LiveActivityEntry }) {
  if (entry.status === "running") {
    return <LoaderCircle aria-hidden className="mt-0.5 size-3.5 shrink-0 animate-spin text-amber motion-reduce:animate-none" />;
  }
  if (entry.status === "error") {
    return <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-red" />;
  }
  if (entry.kind === "thought") {
    return <Sparkles aria-hidden className="mt-0.5 size-3 shrink-0 text-fog" />;
  }
  if (entry.kind === "text") {
    return <MessageSquare aria-hidden className="mt-0.5 size-3 shrink-0 text-fog" />;
  }
  if (entry.kind === "phase") {
    return <Terminal aria-hidden className="mt-0.5 size-3 shrink-0 text-fog" />;
  }
  return <Check aria-hidden className="mt-0.5 size-3.5 shrink-0 text-green" />;
}

/**
 * Real-time execution status for an active run or chat turn: phase progress, current action headline,
 * recent tool/thinking steps, and live output preview right inside the main conversation.
 */
export function LiveActivity({
  live,
  phases,
  fallback,
  compact = false,
  now,
}: {
  live?: LiveStatus | null;
  phases?: RunPhase[];
  fallback: string;
  compact?: boolean;
  now: number;
}) {
  const listRef = useRef<HTMLOListElement>(null);
  const followListRef = useRef(true);
  const previewRef = useRef<HTMLDivElement>(null);
  const followPreviewRef = useRef(true);

  const entries = live?.entries ?? [];
  const headline = live?.headline || fallback;
  const preview = live?.preview.trim() ?? "";
  const lastEntry = entries.at(-1);
  const lastEntryLabel = lastEntry?.label;
  const lastEntryStatus = lastEntry?.status;

  useEffect(() => {
    const el = listRef.current;
    if (el && followListRef.current) el.scrollTop = el.scrollHeight;
  }, [entries.length, lastEntryLabel, lastEntryStatus]);

  useEffect(() => {
    const el = previewRef.current;
    if (el && followPreviewRef.current) el.scrollTop = el.scrollHeight;
  }, [preview]);

  return (
    <div className="grid gap-2.5" aria-live="polite">
      {phases && phases.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]" aria-label="Run phases">
          {phases.map((phase, index) => {
            const label = PHASE_LABELS[phase.name] ?? phase.name;
            const tone =
              phase.status === "succeeded"
                ? "text-green"
                : phase.status === "running"
                  ? "font-semibold text-amber"
                  : phase.status === "failed" || phase.status === "timed_out"
                    ? "text-red"
                    : "text-fog";
            return (
              <span key={`${phase.name}-${index}`} className={`inline-flex items-center gap-1 ${tone}`}>
                {index > 0 && <span aria-hidden className="mr-1 text-steel">→</span>}
                {phase.status === "running" ? (
                  <LoaderCircle aria-hidden className="size-3 animate-spin motion-reduce:animate-none" />
                ) : phase.status === "succeeded" ? (
                  <Check aria-hidden className="size-3" />
                ) : phase.status === "failed" || phase.status === "timed_out" ? (
                  <AlertCircle aria-hidden className="size-3" />
                ) : null}
                <span>{label}</span>
                <span className="font-mono text-[11px] opacity-80">{formatPhaseElapsed(phase, now)}</span>
              </span>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p className="flex min-w-0 items-center gap-2 text-[13.5px] font-medium text-bone">
          <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin text-amber motion-reduce:animate-none" />
          <span className="min-w-0 break-words">{headline}</span>
        </p>
        {live && (
          <span className="flex shrink-0 items-center gap-2 text-[11.5px] text-fog">
            {live.toolCount > 0 && (
              <span className="chip">
                {live.toolCount} tool{live.toolCount === 1 ? "" : "s"}
              </span>
            )}
            <span>{formatRecency(live.updatedAt, now)}</span>
          </span>
        )}
      </div>

      {entries.length > 0 && (
        <ol
          ref={listRef}
          aria-label="Live activity"
          onScroll={(e) => {
            const el = e.currentTarget;
            followListRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
          }}
          className={`grid gap-1 overflow-y-auto rounded-[10px] border border-steel/30 bg-abyss/65 px-3 py-2 ${compact ? "max-h-32" : "max-h-48"}`}
        >
          {entries.map((entry, idx) => (
            <li key={`${entry.at}-${idx}`} className="flex items-start gap-2 text-[12px] leading-snug">
              <EntryIcon entry={entry} />
              <div className="min-w-0 flex-1">
                <span
                  className={
                    entry.status === "error"
                      ? "font-mono break-words text-red"
                      : entry.kind === "tool"
                        ? "font-mono break-words text-bone/90"
                        : entry.kind === "thought"
                          ? `break-words italic ${entry.status === "running" ? "text-bone/85" : "text-fog"}`
                          : entry.kind === "text"
                            ? "break-words text-bone/85"
                            : "break-words text-fog"
                  }
                >
                  {entry.label}
                </span>
                {entry.detail && (
                  <p className="mt-0.5 font-mono text-[11px] break-words text-red/90">{entry.detail}</p>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}

      {preview && (
        <div
          ref={previewRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            followPreviewRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
          }}
          className={
            live?.previewKind === "terminal"
              ? `log-view overflow-auto rounded-[10px] border border-steel/25 px-3 py-2 whitespace-pre-wrap break-words text-bone/85 ${compact ? "max-h-36" : "max-h-52"}`
              : `overflow-y-auto rounded-[10px] border border-steel/25 bg-inkwell/35 px-3.5 py-2.5 ${compact ? "max-h-44" : "max-h-72"}`
          }
        >
          {live?.previewKind === "terminal" ? <pre className="whitespace-pre-wrap break-words">{preview}</pre> : <Markdown text={preview} />}
        </div>
      )}
    </div>
  );
}
