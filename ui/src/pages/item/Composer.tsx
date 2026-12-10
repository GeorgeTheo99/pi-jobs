import { MessagesSquare, SendHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AgentSelect } from "@/components/AgentSelect";
import { ErrorNote } from "@/components/ui";
import { ApiError, agentLabel, api, type AgentId, type Job, type Run } from "@/lib/api";
import type { Item } from "@/lib/items";
import { splitReply } from "@/lib/report";
import { usePoll } from "@/lib/usePoll";

interface Preset {
  id: string;
  label: string;
  text: (item: Item) => string;
  when: (item: Item) => boolean;
}

const PRESETS: Preset[] = [
  {
    id: "implement",
    label: "Implement proposal",
    text: () => "Implement the proposal from your report.",
    when: (item) => item.verdict === "needs_decision",
  },
  {
    id: "risks",
    label: "Risks?",
    text: () => "What are the main risks or open questions here?",
    when: (item) => item.withChanges !== null || item.verdict === "needs_decision",
  },
  {
    id: "explain",
    label: "Explain changes",
    text: () => "Explain what the changes on this branch do and why, file by file.",
    when: (item) => item.withChanges !== null,
  },
  {
    id: "review",
    label: "Review notes",
    text: () => "Address these review notes on the branch:\n- ",
    when: (item) => item.withChanges !== null && !item.withChanges.merged,
  },
  {
    id: "reproduce",
    label: "Retry repro",
    text: () => "Try again to reproduce the report and share what you observed.",
    when: (item) => item.verdict === "cant_reproduce",
  },
  {
    id: "retry",
    label: "Diagnose & retry",
    text: () => "Diagnose why the previous attempt failed, fix it, and finish the task.",
    when: (item) => item.state === "failed",
  },
  {
    id: "update-reply",
    label: "Update reply",
    text: () => 'Write an updated plain-language reply to the reporter under a "Suggested reply" heading.',
    when: (item) =>
      item.runs.some((r) => splitReply(r.summary ?? "").reply !== null) &&
      (item.state === "released" || item.state === "partial" || item.state === "review"),
  },
  {
    id: "reply",
    label: "Shorten reply",
    text: () => 'Shorten the reply to two plain sentences under a "Suggested reply" heading.',
    when: (item) => item.runs.some((r) => splitReply(r.summary ?? "").reply !== null),
  },
];

export function Composer({ item, job, busy, onStarted }: { item: Item; job: Job | null; busy: Run | null; onStarted: () => void }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const requested = PRESETS.find((p) => p.id === params.get("followUp"));
  const [text, setText] = useState(() => requested?.text(item) ?? "");
  const serverOverride = item.latest.agentOverride ? item.latest.agent : null;
  const [prevLatestKey, setPrevLatestKey] = useState(`${item.latest.id}:${serverOverride ?? ""}`);
  const [agentOverride, setAgentOverride] = useState<AgentId | null>(serverOverride);
  const latestKey = `${item.latest.id}:${serverOverride ?? ""}`;
  if (latestKey !== prevLatestKey) {
    setPrevLatestKey(latestKey);
    setAgentOverride(serverOverride);
  }
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const presets = PRESETS.filter((preset) => preset.when(item)).slice(0, 4);

  useEffect(() => {
    if (!params.has("followUp")) return;
    const box = boxRef.current;
    if (requested && box) {
      box.scrollIntoView({ block: "center" });
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    }
    setParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyPreset = (preset: Preset) => {
    const value = preset.text(item);
    setText((current) => (current.trim() ? `${current.trimEnd()}\n${value}` : value));
    window.requestAnimationFrame(() => {
      const box = boxRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    });
  };

  const send = async () => {
    if (!text.trim() || busy || starting) return;
    setStarting(true);
    setError(null);
    try {
      const sendAgent = agentOverride !== null || Boolean(item.latest.agentOverride);
      const next = sendAgent ? await api.followUp(item.latest.id, text, "change", agentOverride) : await api.followUp(item.latest.id, text);
      setText("");
      setStarting(false);
      onStarted();
      navigate(`/runs/${next.id}`);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
      setStarting(false);
    }
  };

  const fieldError = error instanceof ApiError ? error.fields.instructions : undefined;
  const agentFieldError = error instanceof ApiError ? error.fields.agent : undefined;
  const { data: settings } = usePoll(api.settings, null);
  const defaultFollowUpAgent = job?.effectiveAgent ?? item.latest.agent;

  return (
    <section aria-label="Next message" className="grid gap-2.5 rounded-[12px] border border-steel/30 bg-inkwell/40 p-3.5">
      <label htmlFor="composer" className="sr-only">
        Message to the agent
      </label>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {presets.map((preset) => (
            <button key={preset.id} type="button" className="btn btn-ghost btn-sm" onClick={() => applyPreset(preset)}>
              {preset.label}
            </button>
          ))}
        </div>
        <label className="ml-auto flex items-center gap-2 text-[12px] text-fog">
          <span className="sr-only">Model</span>
          <AgentSelect
            ariaLabel="Model for next message"
            className="field w-auto max-w-[240px] py-1 text-[12px]"
            value={agentOverride}
            defaultLabel={agentLabel(defaultFollowUpAgent)}
            settings={settings}
            disabled={starting || busy !== null}
            error={agentFieldError}
            onChange={setAgentOverride}
          />
        </label>
      </div>
      <textarea
        id="composer"
        ref={boxRef}
        aria-invalid={Boolean(fieldError)}
        className="field min-h-[84px] resize-y leading-relaxed"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
        }}
        placeholder={busy ? `Run #${busy.id} is running…` : "Ask a question or request changes on this branch…"}
      />
      {fieldError && <p className="text-[12px] text-red">{fieldError}</p>}
      {error && !fieldError && !agentFieldError && <ErrorNote error={error} />}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link to={`/chats?runId=${item.latest.id}`} className="inline-flex items-center gap-1.5 text-[12px] text-fog hover:text-bone">
          <MessagesSquare aria-hidden className="size-3.5" />
          Edit job or diagnose in Chat
        </Link>
        <button
          type="button"
          className="btn btn-primary w-full sm:w-auto"
          disabled={starting || !text.trim() || busy !== null}
          onClick={() => void send()}
        >
          <SendHorizontal aria-hidden className="size-3.5" />
          {starting ? "Sending…" : "Send"}
        </button>
      </div>
    </section>
  );
}
