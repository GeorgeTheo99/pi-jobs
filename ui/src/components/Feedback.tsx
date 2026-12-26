import { Check, Terminal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { api } from "@/lib/api";
import { HandoffDialog, type HandoffTarget } from "./Handoff";
import { ErrorNote, Field } from "./ui";

export function Feedback({ onClose }: { onClose: () => void }) {
  const { pathname } = useLocation();
  // Never attach the URL, query string, hash, page contents or arbitrary unmatched paths.
  const path = pathname.replace(/\/+$/, "") || "/";
  const page = /^\/(?:inbox|settings|sessions|jobs(?:\/(?:new|\d+))?|(?:runs|chats)(?:\/\d+)?)?$/.test(path) ? path : "/";
  const dialog = useRef<HTMLDialogElement>(null);
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState<"triage" | "pi" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [handedOff, setHandedOff] = useState(false);
  const [saved, setSaved] = useState<number | null>(null);
  const [handoff, setHandoff] = useState<HandoffTarget | null>(null);

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    node.showModal();
    node.querySelector("textarea")?.focus();
    return () => node.close();
  }, [handoff]);

  async function send(route: "triage" | "pi") {
    if (!message.trim() || sending) return;
    setSending(route);
    setError(null);
    try {
      const { runId } = await api.feedback({ message: message.trim(), page, route });
      setSaved(runId);
      if (route === "pi") setHandoff({ kind: "item", runId, title: `Feedback #${runId}` });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(null);
    }
  }

  if (handoff) {
    return <HandoffDialog target={handoff} onClose={() => setHandoff(null)} onHandedOff={() => setHandedOff(true)} />;
  }

  return (
    <dialog ref={dialog} aria-labelledby="feedback-title" onCancel={(event) => {
      if (sending) event.preventDefault();
      else onClose();
    }} className="m-auto max-h-[90dvh] w-[min(30rem,calc(100%-2rem))] rounded-2xl border border-steel/60 bg-midnight p-5 text-bone shadow-2xl backdrop:bg-abyss/80">
      <div className="flex items-center justify-between gap-3">
        <h2 id="feedback-title" className="text-lg font-bold">pi-jobs feedback</h2>
        <button type="button" aria-label="Close feedback" className="icon-btn" disabled={!!sending} onClick={onClose}>
          <X aria-hidden className="size-4" />
        </button>
      </div>
      {saved ? (
        <div className="mt-4 grid gap-5">
          <p role="status" className="flex items-center gap-2 text-sm">
            <Check aria-hidden className="size-4 text-green" /> Feedback #{saved} {handedOff ? "handed off to Pi" : "saved in your Inbox"}.
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn btn-ghost" onClick={onClose}>Done</button>
            <Link to={`/runs/${saved}`} onClick={onClose} className="btn btn-primary">View report</Link>
          </div>
        </div>
      ) : (
        <div className="mt-4 grid gap-4">
          <Field label="What went wrong?" hint={<>Includes <code>{page}</code> and the pi-jobs version. Leave out secrets.</>}>
            {(props) => <textarea {...props} className="field resize-y" rows={5} maxLength={4000} value={message}
              placeholder="What did you try? What happened instead?"
              readOnly={!!sending} onChange={(event) => setMessage(event.target.value)} />}
          </Field>
          <p className="text-[13px] text-bone/80">
            Get a suggested fix in your Inbox, or skip triage and investigate in Pi. Changes need your approval.
          </p>
          <ErrorNote error={error} />
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button type="button" className="btn btn-ghost text-bone" disabled={!!sending || !message.trim()} onClick={() => void send("pi")}>
              <Terminal aria-hidden className="size-4" /> {sending === "pi" ? "Saving…" : "Continue in Pi"}
            </button>
            <button type="button" className="btn btn-primary" disabled={!!sending || !message.trim()} onClick={() => void send("triage")}>
              {sending === "triage" ? "Sending…" : "Send for triage"}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
