import { Terminal } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { ErrorNote } from "@/components/ui";
import { freshHomeRetry, openAgentTopic, type FreshHomeRetry } from "./handoff";

/** Both entry points focus the same terminal topic, never the web chat's live transcript. */
export function useAgentTerminal(profile: string, name: string, hasTerminal?: boolean) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState<FreshHomeRetry | null>(null);
  function clear() {
    setNotice(null);
    setError(null);
    setFresh(null);
  }
  async function open(project: string | null, title: string, retry?: FreshHomeRetry) {
    setBusy(true);
    clear();
    try { setNotice(await openAgentTopic(project, profile, title, hasTerminal, retry)); }
    catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      if (project === null && title === "Home") setFresh(freshHomeRetry(e));
    } finally { setBusy(false); }
  }
  const button = <button type="button" className="btn btn-pi shrink-0" disabled={busy}
    title="Open this agent’s separate Home topic in Pi" aria-label={`Open in Pi for ${name}`} onClick={() => void open(null, "Home")}>
    <Terminal aria-hidden className="size-4" /> Open in Pi
  </button>;
  const feedback = <>
    {busy && <p role="status" className="text-sm text-fog">Opening Pi…</p>}
    {notice && <p role="status" className="text-sm text-fog">{notice} <Link className="underline" to="/sessions">Sessions</Link></p>}
    <ErrorNote error={error} />
    {fresh && <div><button type="button" className="btn btn-pi" disabled={busy} onClick={() => void open(null, "Home", fresh)}>Start fresh Home in Pi</button></div>}
  </>;
  return { open, clear, busy, button, feedback };
}
