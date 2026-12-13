import { useState } from "react";
import { api, type UpdateCheck, type UpdateStatus } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";
import { Markdown } from "./Markdown";
import { ErrorNote } from "./ui";

const progress: Partial<Record<UpdateStatus["phase"], string>> = {
  checking: "Checking the update…",
  building: "Building the update…",
  waiting: "Waiting to install…",
  installing: "Installing the update…",
};

export function Updates() {
  const [checked, setChecked] = useState<UpdateCheck | null>(null);
  const [pending, setPending] = useState<"check" | "start" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Restart the polling loop with the accepted update. A missed poll during restart returns null, not a terminal phase.
  const [started, setStarted] = useState<{ status: UpdateStatus; release: UpdateCheck } | null>(null);
  const { data: status, error: pollError } = usePoll(api.updateStatus, (latest) => !latest || progress[latest.phase] ? 2000 : null, [started], {
    initialData: started?.status,
    onData: (latest) => {
      if (checked && (progress[latest.phase] || latest.installed !== checked.installed)) setChecked(null);
    },
  });
  const active = status && progress[status.phase];
  const release = checked ?? started?.release;
  const disabled = !!pending || !!pollError;

  const requestUpdate = async (update?: UpdateCheck) => {
    if (update && !window.confirm(`Update pi-jobs from ${update.installed} to ${update.latest} on this server only? The service will restart briefly.`)) return;
    setPending(update ? "start" : "check");
    setError(null);
    try {
      if (update) {
        setStarted({ status: await api.startUpdate(update.revision), release: update });
        setChecked(null);
      } else {
        setChecked(null);
        setChecked(await api.checkUpdate());
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPending(null);
    }
  };

  return (
    <section className="grid min-w-0 max-w-[760px] gap-4 text-[13px] wrap-anywhere">
      <h2 className="section-label">Updates</h2>
      <p className="-mt-1 text-fog">Updates apply only to pi-jobs on this server. Other machines won’t change.</p>
      <div role="status" className="grid gap-2">
        {status ? (
          <p>
            pi-jobs {status.installed} installed{status.running !== status.installed && ` · ${status.running} running`}
          </p>
        ) : !pollError && <p className="text-fog">Loading version…</p>}
        {active && <p>{pollError ? "Reconnecting to this server…" : status.message || active}</p>}
        {status?.phase === "complete" && <p className="text-green">Update complete. {status.message}</p>}
        {status?.phase === "idle" && status.message && <p>{status.message}</p>}
        {pending === "check" && <p className="text-fog">Checking for updates… This can take up to 45 seconds.</p>}
        {checked && !active && <p>{checked.available ? `pi-jobs ${checked.latest} is available.` : "pi-jobs is up to date."}</p>}
      </div>
      {status?.phase === "failed" && <ErrorNote error={`Update failed. ${status.message ?? ""}`} />}
      <ErrorNote error={error ?? (active ? null : pollError)} />
      {release?.notes && (
        <div className="grid min-w-0 gap-2">
          <h3 className="font-semibold">Release notes for {release.latest}</h3>
          <Markdown text={release.notes} />
        </div>
      )}
      {status && !active && (
        <div className="flex flex-wrap items-center gap-3">
          {checked?.available && (
            <button type="button" className="btn btn-primary" disabled={disabled} onClick={() => void requestUpdate(checked)}>
              {pending === "start" ? "Starting update…" : "Update this server"}
            </button>
          )}
          <button type="button" className="btn btn-ghost" disabled={disabled} onClick={() => void requestUpdate()}>
            Check for updates
          </button>
        </div>
      )}
      {status?.phase === "complete" && (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="btn btn-ghost" onClick={() => window.location.reload()}>Refresh page</button>
          <span className="text-fog">Save any settings changes before refreshing.</span>
        </div>
      )}
    </section>
  );
}
