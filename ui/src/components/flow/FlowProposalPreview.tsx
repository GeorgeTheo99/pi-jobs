import { Link } from "react-router-dom";
import type { FlowProposal } from "@/lib/flowProposal";
import { flowUrl } from "@/lib/format";
import { FlowDetails } from "./FlowDetails";

export function FlowProposalPreview({ draft }: { draft: FlowProposal }) {
  return <section className="mt-3 grid max-w-3xl min-w-0 gap-3 border-y border-steel/40 py-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">Proposed flow · Job #{draft.jobId}</h3>
      <Link to={flowUrl(draft.jobId)} state={{ flowProposal: draft }} className="btn btn-ghost">Review in job</Link>
    </div>
    <FlowDetails flow={draft.flow} />
  </section>;
}
