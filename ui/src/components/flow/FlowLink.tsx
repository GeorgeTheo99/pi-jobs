import { GitBranch } from "lucide-react";
import { Link } from "react-router-dom";
import type { Run } from "@/lib/api";
import { flowUrl } from "@/lib/format";

export function FlowLink({ run, compact = false }: { run: Run; compact?: boolean }) {
  if (!run.flowInfo && !run.flowSnapshot) return null;
  const last = run.flowInfo?.last;
  const label = last && !compact ? `Last reported: ${last}` : "Run flow";
  return <Link className="inline-flex min-h-8 min-w-0 items-center gap-1.5 text-xs font-medium text-fog hover:text-amber"
    aria-label={`View flow for run #${run.id}${last ? `, last reported: ${last}` : ""}`} to={flowUrl(run.jobId, run.id)}>
    <GitBranch aria-hidden className="size-3.5 shrink-0" /><span className="line-clamp-1 wrap-anywhere">{label}</span>
  </Link>;
}
