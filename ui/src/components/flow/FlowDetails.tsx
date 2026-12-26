import { CornerDownRight } from "lucide-react";
import { useState } from "react";
import { FLOW_LIMITS, type FlowReport, type JobFlow } from "../../../../shared/job-flow";
import type { FlowUsage } from "../../../../shared/flow-usage";
import { FlowChart } from "./FlowChart";

/** The picture and text share a selection. Every branch, including off-plan
 * detours and self-loops, can be inspected without pointing at a connector. */
export function FlowDetails({ flow, usage, report, onSelect, onAddPath }: {
  flow: JobFlow; usage?: FlowUsage; report?: FlowReport; onSelect?: (id: string) => void;
  onAddPath?: (from: string, to: string) => void;
}) {
  const firstDetour = usage?.steps.find((s) => s.paths.some((path) => path.detour));
  const firstDeparture = firstDetour ?? usage?.steps.find((s, i) =>
    (i !== 0 && s.starts > 0) || (s.ends > 0 && flow.steps[i].next.length > 0));
  const [selected, setSelected] = useState<string>();
  const focusId = selected ?? firstDeparture?.id;
  const select = (id: string) => { setSelected(id); onSelect?.(id); };
  const step = flow.steps.find((s) => s.id === focusId) ?? flow.steps[0];
  const index = flow.steps.indexOf(step);
  const stats = usage?.steps[index];
  const label = (id: string) => flow.steps.find((s) => s.id === id)?.label;
  const paths = stats?.paths ?? step.next.map(({ to }) => ({ to, count: 0, detour: false }));
  return (
    <div className="@container grid min-w-0 gap-4">
      {report && <div className="grid min-w-0 gap-1.5">
        <h3 className="section-label">Agent-reported path</h3>
        <ol className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[13px]">
          {report.path.map((id, i) => <li key={i} className="min-w-0">
            {i > 0 && <span aria-hidden className="mr-2 text-fog">→</span>}
            <button type="button" onClick={() => select(id)} className="cursor-pointer py-1 text-left font-semibold wrap-anywhere hover:underline aria-pressed:text-amber" aria-pressed={id === step.id}>{label(id)}</button>
          </li>)}
        </ol>
        {report.note && <p className="max-w-[70ch] text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-fog">{report.note}</p>}
      </div>}
      <div className="grid min-w-0 items-start gap-5 @2xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <div className="grid min-w-0 gap-2">
          <FlowChart flow={flow} selected={step.id} onSelect={select} usage={usage} aggregate={!!usage && !report} />
          {usage && <p className="flex flex-wrap items-center gap-1.5 text-xs text-fog">
            × visits{!report && " · % of visits taking this path"}
            {firstDetour && <><span className="ml-1 inline-block w-6 border-t border-dashed border-amber" />Detour</>}
          </p>}
        </div>
        <div className="grid min-w-0 gap-3 py-1 text-sm" aria-live="polite">
          <div className="grid gap-1.5">
            <p className="section-label">Step {index + 1} of {flow.steps.length}{index === 0 && " · Start"}{step.next.length === 0 && " · End"}</p>
            <h3 className="text-lg leading-tight font-semibold wrap-anywhere">{step.label}</h3>
            {step.instruction && <p className="leading-relaxed wrap-anywhere text-bone/90">{step.instruction}</p>}
          </div>
          {usage && stats && <p className="text-[13px] text-fog">
            {stats.visits} {stats.visits === 1 ? "visit" : "visits"}
            {!report && ` across ${stats.runs} of ${usage.reported} reported runs`}
            {index > 0 && stats.starts > 0 && ` · ${stats.starts} started here instead`}
            {stats.ends > 0 && ` · ${stats.ends} ended here${step.next.length ? " before the next step" : ""}`}
          </p>}
          {paths.length > 0 && <div>
            <h4 className="section-label mb-1">Next steps</h4>
            {paths.map(({ to, count, detour }) => {
              const when = step.next.find((edge) => edge.to === to)?.when;
              return <div key={to} className="border-t border-steel/45">
                <button type="button" className="flex min-h-11 w-full cursor-pointer items-center gap-2 py-2.5 text-left hover:text-amber" onClick={() => select(to)}>
                  <span className="grid min-w-0 flex-1 gap-0.5 wrap-anywhere">
                    {detour ? <span className="text-xs text-amber">Reported detour</span> : when && <span className="text-[13px] text-fog">If {when}</span>}
                    <span className="flex items-center gap-2 font-medium"><CornerDownRight aria-hidden className="size-4 shrink-0 text-fog" />{label(to)}</span>
                  </span>
                  {stats && <span className="text-xs tabular-nums text-fog">
                    {report || stats.visits === 0 ? `×${count}` : `${count} of ${stats.visits} · ${Math.round(count * 100 / stats.visits)}%`}
                  </span>}
                </button>
                {detour && onAddPath && step.next.length > 0 && step.next.length < FLOW_LIMITS.branches && (
                  <button type="button" className="btn btn-ghost btn-sm mb-3" onClick={() => onAddPath(step.id, to)}
                    aria-label={`Add path to ${label(to)} to draft`}>Add to draft</button>
                )}
              </div>;
            })}
          </div>}
        </div>
      </div>
    </div>
  );
}
