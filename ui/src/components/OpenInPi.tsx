import { Terminal } from "lucide-react";
import { useState } from "react";
import { HandoffDialog, type HandoffTarget } from "./Handoff";
import type { ManagementContext } from "@/lib/api";

const titles = { jobs: "All jobs", inbox: "Inbox", activity: "Activity", settings: "Settings", sessions: "Sessions" };

export function OpenInPi({ scope, jobIds, runIds, title, className = "" }: ManagementContext & { title?: string; className?: string }) {
  // Freeze the exact scope on click. Polling, sorting or changing a filter must never
  // regenerate an edited briefing or widen the selection behind the dialog.
  const [target, setTarget] = useState<HandoffTarget | null>(null);
  return <>
    <button type="button" className={`btn btn-pi ${className}`} onClick={() => setTarget({
      kind: "manage", context: { scope, jobIds, runIds }, title: title ?? titles[scope],
    })}>
      <Terminal aria-hidden className="size-4" /> Open in Pi
    </button>
    {target && <HandoffDialog target={target} onClose={() => setTarget(null)} />}
  </>;
}
