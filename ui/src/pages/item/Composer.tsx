import { SendHorizontal } from "lucide-react";
import { useState } from "react";
import { useLocation } from "react-router-dom";
import { AgentSelect } from "@/components/AgentSelect";
import { ErrorNote } from "@/components/ui";
import { agentLabel, api, type AgentId, type ItemThread, type Job, type Run } from "@/lib/api";
import type { Item } from "@/lib/items";
import { Approval } from "./Approval";

export function Composer({ item, thread, job, busy, stale, secondarySend = false, onStarted, onDismiss }: {
  item: Item;
  thread: ItemThread;
  job: Job | null;
  busy: Run | null;
  stale: boolean;
  secondarySend?: boolean;
  onStarted: () => Promise<unknown>;
  onDismiss?: () => void;
}) {
  const { state, search } = useLocation();
  const [text, setText] = useState((): string => {
    if (state?.itemId === item.id && typeof state.draft === "string") return state.draft;
    return new URLSearchParams(search).get("followUp") === "implement" ? "How would you implement the proposal?" : "";
  });
  const [draftRevision, setDraftRevision] = useState(thread.revision);
  const [agent, setAgent] = useState<AgentId | null | undefined>(state?.itemId === item.id ? state.agent ?? undefined : undefined);
  const [starting, setStarting] = useState(false);
  const [fixedRun, setFixedRun] = useState<number | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const changed = !!text.trim() && draftRevision !== thread.revision;
  const disabled = stale || !!busy || starting;
  const submit = async (operation: () => Promise<void>) => {
    if (disabled || changed) return;
    setStarting(true);
    setError(null);
    try {
      await operation();
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    }
    try {
      await onStarted();
    } finally {
      setStarting(false);
    }
  };
  const send = (message: string, action?: ItemThread["action"]) => submit(async () => {
    if (!message.trim()) return;
    await api.message(item.id, thread.revision, message.trim(), action, agent);
    setText("");
    setAgent(undefined);
  });
  const fixJob = () => submit(async () => {
    await api.fixJob(item.id, thread.revision);
    setFixedRun(item.latest.id);
  });
  return (
    <section aria-label="Next message" className="grid min-w-0 gap-4 border-t border-steel/40 pt-5">
      {!busy && <Approval item={item} job={job} thread={thread} disabled={disabled || !!text.trim()} send={send}
        onFix={fixJob} fixed={fixedRun === item.latest.id} onDismiss={onDismiss} />}
      <form className="grid min-w-0 gap-2" onSubmit={(event) => { event.preventDefault(); void send(text); }}>
        <label htmlFor="composer" className="sr-only">Message to the agent</label>
        <textarea id="composer" className="field min-h-[84px] resize-y leading-relaxed" value={text} readOnly={starting}
          onChange={(event) => { setText(event.target.value); setDraftRevision(thread.revision); }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          placeholder={busy ? "Draft a reply while the agent works…" : "Reply, ask a question or describe what needs changing…"} />
        {changed && <p role="status" className="text-[13px] text-amber">The item changed. Review the latest activity and edit your draft before sending.</p>}
        <ErrorNote error={error} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <AgentSelect ariaLabel="Model for next message" className="field min-w-0 max-w-full text-[12px] sm:max-w-64"
            value={agent === undefined ? item.latest.agentOverride ? item.latest.agent : null : agent}
            defaultLabel={agentLabel(job?.effectiveAgent ?? item.latest.agent)} disabled={disabled} onChange={setAgent} />
          <button type="submit" className={`btn ${secondarySend && !text.trim() ? "btn-pi" : "btn-primary"}`} disabled={disabled || changed || !text.trim()}>
            <SendHorizontal aria-hidden className="size-3.5" />{starting ? "Sending…" : "Send"}
          </button>
        </div>
      </form>
    </section>
  );
}
