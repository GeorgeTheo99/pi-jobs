import { Activity, ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ManagerState } from "../../../src/manager-types";
import { DEFAULT_MANAGER_NAME } from "../../../shared/team";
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
  const mode = !heartbeat ? "On demand" : live?.review ? "In progress" : data.fullAuto ? "Full auto" : data.autonomous ? "Autonomous" : "Automatic";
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

  async function update(change: Parameters<typeof api.changeManager>[0]) {
    if (saving) return;
    setSaving(true);
    setError(null);
    try { await api.changeManager(change); }
    catch (err) { setError(err instanceof Error ? err.message : "Couldn’t change Inbox reviews. Try again."); }
    finally { setSaving(false); }
  }

  return <>
    <header className="relative z-10 flex shrink-0 flex-wrap items-center gap-x-2 border-b border-steel/40 pb-1 sm:pb-3">
      <h1 className="page-heading line-clamp-2 min-w-0 wrap-anywhere" title={data.name}>{data.name ?? DEFAULT_MANAGER_NAME}</h1>
      <div className="ml-auto" ref={reviews}>
        <button ref={trigger} type="button" aria-expanded={open} aria-controls="manager-reviews" aria-label={`Check-ins: ${mode}`}
          className="group flex min-h-11 cursor-pointer items-center gap-1 rounded-md text-[13px] text-fog hover:text-bone aria-expanded:text-bone"
          onClick={() => setOpen(!open)}>
          <Activity aria-hidden className={`size-4 ${heartbeat ? "text-green" : ""}`} />
          <strong aria-live="polite" className="font-medium text-bone">{mode}</strong>
          <ChevronDown aria-hidden className="size-3.5 group-aria-expanded:rotate-180" />
        </button>
        <div id="manager-reviews" hidden={!open}
          className="absolute top-full right-0 max-h-[calc(100cqh-5.5rem)] w-92 max-w-full space-y-3 overflow-y-auto overscroll-contain rounded-xl border border-steel bg-inkwell p-4 text-sm shadow-lg @min-[32rem]:max-h-[calc(100cqh-3.25rem)]">
          <p className="font-semibold">I can check in even when the app is closed.</p>
          <p className="text-fog">I’ll write when something needs your attention. Pausing turns off autonomous work, not scheduled jobs.</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-[13px]">
            <dt className="text-fog">Local check</dt><dd className="text-right">Every 5 minutes</dd>
            <dt className="text-fog">Pi review</dt><dd className="text-right">On key changes or hourly</dd>
          </dl>
          <p id="manager-review-cost">Reviews use model tokens: about 24 calls on a quiet day.</p>
          {open && <ErrorNote error={warning} />}
          {heartbeat && <div className="space-y-2.5 border-y border-steel/40 py-3">
            <div className="space-y-1">
              <label className="flex min-h-9 items-center gap-2 font-semibold">
                <input type="checkbox" checked={!!data.autonomous} disabled={saving || offline || busy}
                  aria-describedby="autonomy-cost" onChange={e => void update({ autonomous: e.target.checked })} />
                Start work and recover failures
              </label>
              <p id="autonomy-cost" className="text-fog">I can request plans, approve implementation and retry failed work on enabled agent jobs, including work already waiting. Jobs may push review branches. There’s no daily cap on model calls. {data.fullAuto
                ? "Verified changes release automatically."
                : data.fixReleaseJobs?.length
                  ? `Independently reviewed UI fixes can deploy to your local servers for ${data.fixReleaseJobs.join(", ")}. You approve other releases.`
                  : "You approve releases."}</p>
            </div>
            {data.autonomous && <div className="space-y-1 border-t border-steel/30 pt-2.5">
              <label className="flex min-h-9 items-center gap-2 font-semibold">
                <input type="checkbox" checked={!!data.fullAuto} disabled={saving || offline || busy}
                  aria-describedby="full-auto-note" onChange={e => void update({ fullAuto: e.target.checked })} />
                Triage Inbox to zero and auto-release
              </label>
              <p id="full-auto-note" className="text-fog">I’ll keep checking unfinished work in the background, start worktree tasks, follow up with agents and mark routine reports read. Eligible changes release automatically with checks and live verification.</p>
            </div>}
          </div>}
          {data.autonomous && data.followUp?.length ? <fieldset>
            <legend className="font-semibold">Follow up with agents</legend>
            <p className="mt-1 text-fog">I’ll review new reports, notifications and unanswered questions, and ask the sender for evidence. I won’t share your messages.</p>
            {data.followUp.map(contact => <label key={contact.key} className="flex min-h-11 items-center gap-2">
              <input type="checkbox" checked={contact.enabled} disabled={saving || offline || busy}
                onChange={e => void update({ followUp: { key: contact.key, enabled: e.target.checked } })} />
              <span className="min-w-0 wrap-anywhere">{contact.name}</span>
              {contact.enabled && <span className="ml-auto text-right text-[13px] text-fog">
                {contact.pending ? contact.pending > 1 ? `${contact.pending} waiting` : contact.read ? "Read, awaiting reply" : "Sent, awaiting reply"
                  : contact.answered ? "Reply received" : null}
              </span>}
            </label>)}
          </fieldset> : null}
          <button type="button" disabled={offline || busy} aria-disabled={saving} aria-describedby="manager-review-cost"
            className="btn btn-pi aria-disabled:opacity-50" onClick={() => void update({ heartbeat: !heartbeat })}>
            {saving ? "Saving…" : heartbeat ? "Pause check-ins" : "Start check-ins"}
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
