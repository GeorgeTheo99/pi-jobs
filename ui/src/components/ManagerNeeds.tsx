import { ArrowUpRight, CircleCheck, CircleHelp, FileCheck, MessagesSquare } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { BlockerDiscussion } from "./BlockerDiscussion";
import type { Need } from "@/lib/managerNeeds";
import { ErrorNote, Skeleton } from "./ui";

/** No history to sift through. Open the original request to act; choosing a
 * suggested direction only prepares an editable draft in the conversation. */
export function ManagerNeeds({ needs, pending, error, onDraft }: {
  needs: Need[]; pending: boolean; error: boolean; onDraft?: (value: string) => void;
}) {
  const [params] = useSearchParams();
  const target = params.get("discuss");
  const selected = needs.find(n => n.target === target);
  if (target && selected) return <BlockerDiscussion key={target} need={selected} />;
  return <section aria-label="Needs you" className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-3">
    {error && <ErrorNote error="Some decisions couldn’t be checked. Reconnecting…" />}
    {target && !pending && !error && <Link className="block py-3 text-sm text-amber" to="/?view=needs-you">This request is no longer waiting. View current decisions →</Link>}
    {pending && !needs.length && <Skeleton rows={3} />}
    {!pending && !error && !needs.length && <p role="status" className="flex items-center gap-2 py-6 text-sm text-fog">
      <CircleCheck aria-hidden className="size-4 text-green" />Nothing needs your reply right now.
    </p>}
    <ul className="divide-y divide-steel/40">
      {needs.map(row => {
        const Icon = row.action === "Reply" || row.action === "Review plan" ? CircleHelp : FileCheck;
        return <li key={row.to} className="flex items-start gap-3 py-4 sm:py-5">
          <Icon aria-hidden className="mt-0.5 size-[18px] shrink-0 text-amber" />
          <div className="min-w-0 grow wrap-anywhere">
            <h2 className="text-[16px] leading-snug font-semibold text-bone">{row.title}</h2>
            {row.detail && row.detail !== row.title && <p className="mt-1.5 text-sm leading-relaxed text-fog">{row.detail}</p>}
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <Link className="inline-flex min-h-10 items-center gap-1.5 text-sm font-medium text-bone hover:text-amber"
                to={`/?view=needs-you&discuss=${row.target}`} aria-label={`Discuss: ${row.title}`}>
                <MessagesSquare aria-hidden className="size-4" />Discuss
              </Link>
              <Link className="inline-flex min-h-10 items-center gap-1 text-sm font-semibold text-amber hover:underline"
                to={row.to} state={{ fromNeeds: true }} aria-label={`${row.action}: ${row.title}`}>
                {row.action}<ArrowUpRight className="size-4" aria-hidden />
              </Link>
              {row.planId && onDraft && !!row.choices?.length && <div role="group" aria-label="Draft a reply" className="flex flex-wrap gap-2">
                {row.choices.map(choice => <button key={choice} type="button" className="btn btn-ghost btn-sm max-w-full text-left whitespace-normal wrap-anywhere"
                  onClick={() => onDraft(`For plan #${row.planId}, my preference is: ${choice}`)}>{choice}</button>)}
              </div>}
            </div>
          </div>
        </li>;
      })}
    </ul>
  </section>;
}
