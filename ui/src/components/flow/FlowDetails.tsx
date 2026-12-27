import { ChevronDown, CornerUpLeft } from "lucide-react";
import { useRef, useState } from "react";
import type { FlowReport, JobFlow } from "../../../../shared/job-flow";
import type { FlowUsage } from "../../../../shared/flow-usage";
import { AddDetour, FlowChart, type AddPath } from "./FlowChart";

/** A reported path is ordered by visits, not step IDs. In particular the second
 * visit to a step may have an entirely different next step from the first. */
function RunPath({ flow, report, add }: { flow: JobFlow; report: FlowReport; add?: AddPath }) {
  const steps = new Map(flow.steps.map(step => [step.id, step]));
  const seen = new Map<string, number>();
  const visits = report.path.map((id, index) => {
    const step = steps.get(id)!;
    const next = steps.get(report.path[index + 1]);
    const visit = (seen.get(id) ?? 0) + 1;
    seen.set(id, visit);
    const detour = !!next && !step.next.some(path => path.to === next.id);
    return { step, next, visit, detour, early: !next && step.next.length > 0, late: !index && step !== flow.steps[0] };
  });
  const change = visits.findIndex(v => v.late || v.early || v.detour);
  const [selected, select] = useState(Math.max(0, change));
  const firstChange = useRef<HTMLButtonElement>(null);
  return <div className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h3 className="text-base font-semibold">Agent-reported path</h3>
      <span className="text-[13px] text-fog">{visits.length} {visits.length === 1 ? "visit" : "visits"} · {change < 0 ? "No detours reported" :
        <button type="button" className="cursor-pointer font-medium text-coral underline-offset-4 hover:underline" onClick={() => {
          select(change);
          firstChange.current?.focus({ preventScroll: true });
          firstChange.current?.scrollIntoView?.({ block: "start" });
        }}>First difference at visit {change + 1}</button>}
      </span>
    </div>
    {report.note && <p className="max-w-[70ch] text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-fog">{report.note}</p>}
    <ol className="grid min-w-0 max-w-3xl">
      {visits.map(({ step, visit, next, detour, early, late }, i) => {
        const active = selected === i;
        return <li key={i} className="relative min-w-0 pb-2">
          {next && <span aria-hidden className={`absolute top-8 bottom-0 left-4 border-l ${detour ? "border-dashed border-coral" : "border-steel"}`} />}
          <button ref={i === change ? firstChange : undefined} type="button" aria-expanded={active}
            aria-label={`Visit ${i + 1}: ${step.label}${visit > 1 ? `, time ${visit} at this step` : ""}`} onClick={() => select(active ? -1 : i)}
            className="group relative flex min-h-11 w-full cursor-pointer scroll-mt-4 items-center gap-3 rounded-lg py-1 pr-2 text-left text-sm hover:bg-inkwell aria-expanded:text-amber">
            <span className="grid size-8 shrink-0 place-items-center rounded-full border border-steel bg-midnight text-xs tabular-nums group-aria-expanded:border-amber">{i + 1}</span>
            <span className="min-w-0 flex-1 font-semibold wrap-anywhere">{step.label}
              {visit > 1 && <span className="ml-2 inline-flex items-center gap-1 text-xs font-medium text-fog"><CornerUpLeft aria-hidden className="size-3" />Visit {visit}</span>}
            </span>
            <ChevronDown aria-hidden className="size-4 shrink-0 text-fog group-aria-expanded:rotate-180" />
          </button>
          {late && <p className="ml-11 text-[13px] wrap-anywhere text-coral">Started here instead of {flow.steps[0].label}.</p>}
          {active && <div className="mt-1 mb-2 ml-11 grid gap-2 text-[13px] wrap-anywhere">
            {step.instruction && <p className="leading-relaxed whitespace-pre-wrap">{step.instruction}</p>}
            <div className="rounded-lg bg-inkwell px-3 py-2 text-fog">
              <p className="font-semibold text-bone">{step.next.length ? "Next in the guide" : "End of the guide"}</p>
              {step.next.map(({ to, when }) => <p key={to} className="mt-1">
                {when && `If ${when} → `}<span className={next?.id === to ? "text-bone" : ""}>{steps.get(to)?.label}</span>
              </p>)}
            </div>
          </div>}
          {detour && next && <div className="ml-11 flex flex-wrap items-center gap-2 text-[13px] text-coral">
            <p className="wrap-anywhere">Reported detour → {next.label}</p>
            <AddDetour step={step} to={next} add={add} />
          </div>}
          {early && <p className="ml-11 text-[13px] text-coral">The reported path ended before the next step.</p>}
        </li>;
      })}
    </ol>
  </div>;
}

export function FlowDetails({ flow, usage, report, onSelect, onAddPath }: {
  flow: JobFlow; usage?: FlowUsage; report?: FlowReport; onSelect?: (id: string) => void;
  onAddPath?: AddPath;
}) {
  const departure = usage?.steps.find((step, i) => step.paths.some(path => path.detour)
    || (i !== 0 && step.starts > 0) || (step.ends > 0 && flow.steps[i].next.length > 0));
  const [selected, setSelected] = useState<string>();
  const focus = flow.steps.find(step => step.id === selected)?.id ?? departure?.id ?? flow.steps[0].id;
  const chart = <FlowChart flow={flow} selected={focus} onSelect={id => { setSelected(id); onSelect?.(id); }} usage={usage} onAddPath={onAddPath} />;
  if (!report) return chart;
  return <>
    <RunPath flow={flow} report={report} add={onAddPath} />
    <details className="border-t border-steel/40 pt-2 text-[13px]">
      <summary className="cursor-pointer py-2 font-semibold hover:text-amber">Full guide used by this run</summary>
      {chart}
    </details>
  </>;
}
