import { useState } from "react";
import { Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { FactoryOutcomes } from "@/components/flow/FactoryOutcomes";
import { FactoryView } from "@/components/flow/FactoryView";
import { ErrorNote, Skeleton } from "@/components/ui";
import { getChatDraft, setChatDraft } from "@/lib/chatState";
import { useItems } from "@/lib/useItems";

/** Bookmarks from the old embedded Manager and Jobs tabs, including unsaved proposals. */
export function LegacyFactory() {
  const location = useLocation();
  const query = new URLSearchParams(location.search);
  query.delete("view");
  const goals = query.get("stage") === "Goals";
  if (goals) query.delete("stage");
  return <Navigate to={{ pathname: goals ? "/outcomes" : "/factory", search: query.toString() }} state={location.state} replace />;
}

function Outcomes({ ask }: { ask: (question: string) => void }) {
  const { items, jobs, jobList, error, refresh, refreshJobs } = useItems(15_000);
  const { state } = useLocation();
  const [params, setParams] = useSearchParams();
  if (!items || !jobList) return error ? <><ErrorNote error={error} />
    <button className="btn btn-ghost mt-3" onClick={() => { void refresh(); void refreshJobs(); }}>Retry</button></> : <Skeleton />;
  const repo = jobs.get(Number(params.get("repo")))?.repoPath;
  return <>
    <ErrorNote error={error} />
    {repo && <div className="mb-3 flex flex-wrap items-center gap-3 text-sm text-fog">
      <span className="wrap-anywhere">{repo}</span>
      <button className="btn btn-ghost btn-sm" onClick={() => { const query = new URLSearchParams(params); query.delete("repo"); setParams(query); }}>Clear filter</button>
    </div>}
    <FactoryOutcomes items={items} jobs={jobs} onAsk={ask} repo={repo ?? null} initialDraft={state?.outcomeDraft} />
  </>;
}

export function WorkspacePage({ outcomes = false }: { outcomes?: boolean }) {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  function ask(question: string) {
    // Staging a review must never send a message or answer a pending confirmation.
    const draft = getChatDraft("job-manager");
    const next = draft.trim() ? draft + "\n\n" + question : question;
    if (next.length > 20_000) {
      setError("The question won’t fit alongside your Manager draft. Shorten the draft or select fewer items.");
      return;
    }
    setChatDraft("job-manager", next);
    void navigate("/", { state: { focusDraft: true } });
  }
  return <>
    <ErrorNote error={error} />
    {outcomes ? <Outcomes ask={ask} /> : <FactoryView onAsk={ask} />}
  </>;
}
