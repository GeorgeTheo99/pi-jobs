import { ArrowDown, ArrowRight, CornerUpLeft, Flag, GitFork, Milestone } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { FLOW_LIMITS, type FlowStep, type JobFlow } from "../../../../shared/job-flow";
import type { FlowUsage } from "../../../../shared/flow-usage";
import "./flow-chart.css";

// Show each step once, below the first shortest route to it. Further routes point
// at that step by name, rather than drawing overlapping wires or repeating subtrees.
// Drafts can also contain disconnected steps. Keep those selectable for repair.
function outline(steps: FlowStep[]) {
  const parent = new Map<string, string | null>();
  const nodes = new Map(steps.map(step => [step.id, step]));
  const roots: FlowStep[] = [];
  for (const root of steps) {
    if (parent.has(root.id)) continue;
    roots.push(root);
    parent.set(root.id, null);
    const queue = [root];
    for (const step of queue) {
      for (const { to } of step.next) {
        const target = nodes.get(to);
        if (target && !parent.has(to)) {
          parent.set(to, step.id);
          queue.push(target);
        }
      }
    }
  }
  return { nodes, roots, parent };
}

export type AddPath = (from: string, to: string) => void;

export function AddDetour({ step, to, add }: { step: FlowStep; to: FlowStep; add?: AddPath }) {
  if (!add || !step.next.length || step.next.length >= FLOW_LIMITS.branches) return null;
  return <button type="button" className="btn btn-ghost btn-sm" onClick={() => add(step.id, to.id)}
    aria-label={`Add to guide draft: ${step.label} to ${to.label}`}>Add to guide draft</button>;
}

export function FlowChart({ flow, selected, onSelect, usage, onAddPath, editing = false }: {
  flow: JobFlow;
  selected: string;
  onSelect: (id: string) => void;
  usage?: FlowUsage;
  onAddPath?: AddPath;
  editing?: boolean;
}) {
  const chart = useRef<HTMLDivElement>(null);
  const prefix = useId();
  const { nodes, roots, parent } = outline(flow.steps);
  const counts = new Map(usage?.steps.map(step => [step.id, step]));
  const selectedIndex = flow.steps.findIndex(step => step.id === selected);

  useEffect(() => {
    const area = chart.current;
    const active = area?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (!editing || !area || !active) return;
    const box = area.getBoundingClientRect(), rect = active.getBoundingClientRect();
    if (rect.top < box.top || rect.bottom > box.bottom) area.scrollTop += rect.top - box.top - 12;
  }, [selected, selectedIndex, editing]);

  function jump(id: string) {
    onSelect(id);
    requestAnimationFrame(() => {
      if (chart.current?.getClientRects().length) chart.current.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    });
  }

  function draw(step: FlowStep, ancestors: string[]): ReactNode {
    const start = step === flow.steps[0];
    const active = selected === step.id;
    const stats = counts.get(step.id);
    const paths = step.next;
    const Icon = start ? Milestone : !step.next.length ? Flag : step.next.length > 1 ? GitFork : null;
    const label = step.label || "Untitled step";
    const hint = `${prefix}-${step.id}`;
    return <div className="guide-step" key={step.id}>
      <button type="button" aria-pressed={active} onClick={() => onSelect(step.id)} aria-label={label}
        aria-describedby={`${hint}-role${!editing && active && step.instruction ? ` ${hint}-instruction` : ""}${stats ? ` ${hint}-usage` : ""}`}
        className="guide-node grid min-h-11 w-full cursor-pointer gap-1.5 rounded-xl border border-steel/80 bg-inkwell px-3 py-2.5 text-left text-sm hover:border-fog aria-pressed:border-amber aria-pressed:bg-channel">
        <span className="flex min-w-0 items-center gap-2">
          {Icon && <Icon aria-hidden className={`size-4 shrink-0 ${active ? "text-amber" : "text-fog"}`} />}
          <span className="min-w-0 flex-1 font-semibold wrap-anywhere">{label}</span>
          <span id={`${hint}-role`} className="text-xs text-fog">{start ? "Start" : !step.next.length ? "End" : step.next.length > 1 ? `${step.next.length} paths` : null}</span>
        </span>
        {!editing && active && step.instruction && <span id={`${hint}-instruction`} className="text-[13px] leading-relaxed whitespace-pre-wrap wrap-anywhere text-bone/90">{step.instruction}</span>}
        {usage && stats && <span id={`${hint}-usage`} className="text-xs leading-5 text-fog tabular-nums">
          {stats.visits} {stats.visits === 1 ? "visit" : "visits"} in {stats.runs} of {usage.reported} runs
          {!start && stats.starts > 0 && ` · ${stats.starts} started here instead`}
          {!!step.next.length && stats.ends > 0 && ` · ${stats.ends} ended here early`}
        </span>}
      </button>
      {stats?.paths.filter(path => path.detour).map(path => {
        const target = nodes.get(path.to)!;
        return <div key={path.to} className="mx-auto mt-2 flex max-w-[26rem] flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-coral/60 px-3 py-2 text-[13px]">
          <div className="grid min-w-0 gap-0.5">
            <span className="text-coral">Reported detour</span>
            <button type="button" className="cursor-pointer text-left font-semibold wrap-anywhere hover:underline" onClick={() => jump(path.to)}>→ {target.label}</button>
            <span className="text-xs text-fog">{path.count} of {stats.visits} visits · {Math.round(100 * path.count / stats.visits)}%</span>
          </div>
          <AddDetour step={step} to={target} add={onAddPath} />
        </div>;
      })}
      {paths.length > 0 && <div className="guide-branches">
        <div className="guide-paths" data-count={paths.length}>
          {paths.map(({ to, when }) => {
            const target = nodes.get(to);
            if (!target) return null;
            const count = stats?.paths.find(path => path.to === to)?.count ?? 0;
            const child = parent.get(to) === step.id;
            const returning = step.id === to || ancestors.includes(to);
            const destination = target.label || "Untitled step";
            const condition = when ? `If ${when}` : step.next.length > 1 ? "Condition needed" : "";
            return <div key={to} className="guide-path">
              <div className="guide-label text-fog">
                {condition && <span className="wrap-anywhere">{condition}</span>}
                {stats && (paths.length > 1 || stats.visits !== count) && <span className="font-semibold tabular-nums">{stats.visits ? `${count} of ${stats.visits} · ${Math.round(count * 100 / stats.visits)}%` : "No visits"}</span>}
                {child && <ArrowDown aria-hidden className="size-4 shrink-0" />}
              </div>
              {child ? draw(target, [...ancestors, step.id]) : <div className="grid min-w-0 justify-items-center gap-1.5">
                <button type="button" onClick={() => jump(to)}
                  className="flex min-h-11 max-w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-[13px] font-medium hover:bg-channel hover:text-amber">
                  {returning ? <CornerUpLeft aria-hidden className="size-4 shrink-0" /> : <ArrowRight aria-hidden className="size-4 shrink-0" />}
                  <span className="wrap-anywhere">{step.id === to ? "Repeat" : returning ? "Return to" : "Go to"} {destination}</span>
                </button>
              </div>}
            </div>;
          })}
        </div>
      </div>}
    </div>;
  }
  return <div ref={chart} role="group" aria-label="Flow steps" className={`min-w-0 p-1 ${editing ? "max-h-[min(62dvh,40rem)] overflow-auto overscroll-contain" : ""}`}>
    {roots.map((root, index) => <div key={root.id}>
      {index > 0 && <p className="mt-3 mb-2 text-[13px] text-coral">Not connected to the start</p>}
      {draw(root, [])}
    </div>)}
  </div>;
}
