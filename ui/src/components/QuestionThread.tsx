import { useContext, useState } from "react";
import { Link, useLocation, useOutletContext } from "react-router-dom";
import { api } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { useAssignmentSender } from "@/lib/managerAssignments";
import { ManagerName } from "@/lib/useManager";
import { usePoll, useRefreshOnChange } from "@/lib/usePoll";
import type { InboxContext } from "./Layout";
import { Markdown } from "./Markdown";
import { ErrorNote, Skeleton } from "./ui";

/** The original message and its receipt, even outside the latest page. Never route a
 * reply to an unrelated live question or the last turn on a different device. */
export function QuestionThread({ id }: { id: number }) {
  const { visit } = useOutletContext<InboxContext>();
  const fromNeeds = useLocation().state?.fromNeeds;
  const name = useContext(ManagerName);
  const { data, error, refresh } = usePoll(() => api.managerQuestion(id), 5000, [id]);
  useRefreshOnChange(refresh);
  const [draft, setDraft] = useState(() => visit.reply(id));
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<Error | null>(null);
  const assign = useAssignmentSender();
  const reply = data?.response;
  const uncertain = reply && ["failed", "interrupted", "stopped"].includes(reply.status);
  async function change(action: "send" | "dismiss" | "restore") {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      if (action === "send") {
        await assign({ message: draft.trim(), replyTo: id });
        visit.saveReply(id, "");
        setDraft("");
      } else {
        await api.dismissQuestion(id, action === "dismiss");
      }
      await refresh();
    } catch (err) { setActionError(err as Error); }
    finally { setBusy(false); }
  }
  return <div className="mx-auto h-full max-w-3xl overflow-y-auto px-1 pb-6">
    <nav className="mb-4 flex min-h-11 items-center justify-between gap-2 text-sm text-amber">
      <Link to={fromNeeds ? "/?view=needs-you" : "/inbox"}>{fromNeeds ? "← Needs you" : "← Inbox"}</Link>
      <Link to={data?.assignmentId ? `/?assignment=${data.assignmentId}` : "/"}>{data?.assignmentId ? "View conversation" : name}</Link>
    </nav>
    <ErrorNote error={error} />
    {error && <button type="button" className="btn btn-ghost" onClick={() => void refresh()}>Retry</button>}
    {!data ? !error && <Skeleton rows={3} /> : <>
      <h1 className="mb-3 text-sm font-medium text-fog">{name} · {dateTime(new Date(data.at).toISOString())}</h1>
      <Markdown text={data.text} />
      <div className="mt-6 grid gap-3 border-t border-steel/50 pt-4 text-sm">
        <ErrorNote error={actionError} />
        {reply && <p role="status" className={uncertain ? "text-amber" : "text-fog"}>
          Reply {reply.status}. {uncertain && "Some work may have started. "}
          <Link className="text-amber underline" to={`/?assignment=${reply.id}`}>{uncertain ? "Check what ran before following up" : "Follow the response"}</Link>
        </p>}
        {data.handledByRun ? <p>This work already started. <Link className="text-amber underline" to={`/runs/${data.handledByRun}`}>Check the result</Link></p>
          : data.dismissed ? <p>Reminder dismissed. <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void change("restore")}>Undo</button></p>
          : uncertain ? <button className="btn btn-ghost btn-sm justify-self-start" disabled={busy} onClick={() => void change("dismiss")}>Dismiss reminder</button>
          : !reply && <form className="grid gap-3" onSubmit={e => { e.preventDefault(); if (draft.trim() && !error) void change("send"); }}>
            <textarea className="field text-base" rows={3} aria-label={`Reply to ${name}`} placeholder={`Reply to ${name}…`}
              maxLength={20000} value={draft} readOnly={busy} onChange={e => { setDraft(e.target.value); visit.saveReply(id, e.target.value); }} />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Link className="btn btn-ghost btn-sm text-amber" to={`/?view=needs-you&discuss=question:${id}`}>Discuss</Link>
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy || !!error} onClick={() => void change("dismiss")}>Dismiss without replying</button>
              <button type="submit" className="btn btn-primary" disabled={busy || !!error || !draft.trim()}>Send reply</button>
            </div>
          </form>}
      </div>
    </>}
  </div>;
}
