import { Activity, ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ManagerState } from "../../../src/manager-types";
import { api } from "@/lib/api";
import { dateTime, relativeTime } from "@/lib/format";
import { useNow } from "@/lib/usePoll";
import { ErrorNote } from "./ui";

function ReviewTime({ label, at, now }: { label: string; at: number | null; now: number }) {
  if (at === null) return null;
  const iso = new Date(at).toISOString();
  return <div className="flex justify-between gap-3">
    <dt className="text-fog">{label}</dt>
    <dd><time dateTime={iso} title={dateTime(iso)}>{relativeTime(iso, now)}</time></dd>
  </div>;
}

export function ManagerHeader({ data, busy, offline }: {
  data: ManagerState;
  busy: boolean;
  offline: boolean;
}) {
  const { heartbeat, lastCheck, lastReview, live } = data;
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reviews = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const now = Math.max(useNow(), lastCheck ?? 0, lastReview ?? 0);
  const mode = !heartbeat ? "On demand" : live?.review ? "In progress" : "Automatic";
  const warning = offline ? "Disconnected. Reconnecting…" : error ?? (heartbeat ? data.reviewError : null);

  useEffect(() => {
    if (!open) return;
    function outside(event: Event) {
      if (!reviews.current?.contains(event.target as Node)) setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  async function changeHeartbeat() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try { await api.changeManager({ heartbeat: !heartbeat }); }
    catch (err) { setError(err instanceof Error ? err.message : "Couldn’t change Inbox reviews. Try again."); }
    finally { setSaving(false); }
  }

  return <>
    <header className="relative z-10 flex shrink-0 flex-wrap items-center gap-x-2 border-b border-steel/40 pb-1 sm:pb-3">
      <h1 className="page-heading">Manager</h1>
      <div className="ml-auto" ref={reviews}>
        <button ref={trigger} type="button" aria-expanded={open} aria-controls="manager-reviews" aria-label={`Inbox reviews: ${mode}`}
          className="group flex min-h-11 cursor-pointer items-center gap-1 rounded-md text-[13px] text-fog hover:text-bone aria-expanded:text-bone"
          onClick={() => setOpen(!open)}>
          <Activity aria-hidden className={`size-4 ${heartbeat ? "text-green" : ""}`} />
          <span><span className="@max-[28rem]:hidden">Inbox reviews:</span><span className="@min-[28rem]:hidden">Reviews:</span></span> <strong aria-live="polite" className="font-medium text-bone">{mode}</strong>
          <ChevronDown aria-hidden className="size-3.5 group-aria-expanded:rotate-180" />
        </button>
        <div id="manager-reviews" hidden={!open}
          className="absolute top-full right-0 max-h-[calc(100cqh-5.5rem)] w-92 max-w-full space-y-3 overflow-y-auto overscroll-contain rounded-xl border border-steel bg-inkwell p-4 text-sm shadow-lg @min-[32rem]:max-h-[calc(100cqh-3.25rem)]">
          <p><strong className="font-semibold">The heartbeat is optional.</strong> Jobs, watches and chat work without it.</p>
          <p className="text-fog">When it’s on, Pi posts Inbox updates here even with the app closed. These reviews can’t approve work.</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-[13px]">
            <dt className="text-fog">Local check</dt><dd className="text-right">Every 5 minutes</dd>
            <dt className="text-fog">Pi review</dt><dd className="text-right">On key changes or hourly</dd>
          </dl>
          <p id="manager-review-cost">Reviews use model tokens: about 24 calls on a quiet day.</p>
          {open && <ErrorNote error={warning} />}
          <button type="button" disabled={offline || busy} aria-disabled={saving} aria-describedby="manager-review-cost"
            className="btn btn-pi aria-disabled:opacity-50" onClick={() => void changeHeartbeat()}>
            {saving ? "Saving…" : heartbeat ? "Pause heartbeat" : "Start heartbeat"}
          </button>
          {(lastCheck !== null || lastReview !== null) && <dl className="space-y-1 border-t border-steel/50 pt-3 text-[13px]">
            <ReviewTime label="Last local check" at={lastCheck} now={now} />
            <ReviewTime label="Last Pi review" at={lastReview} now={now} />
          </dl>}
        </div>
      </div>
    </header>
    {!open && warning && <p className="py-2 text-sm text-coral" role="alert">{warning}</p>}
  </>;
}
