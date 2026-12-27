import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { FLOW_LIMITS, flowGuide, parseJobFlow, type FlowStep, type JobFlow } from "../../../../shared/job-flow";
import { Field } from "../ui";
import { FlowChart } from "./FlowChart";

const repairLoop: JobFlow = { steps: [
  { id: "investigate", label: "Investigate", instruction: "Reproduce the issue and identify the cause.", next: [{ to: "fix", when: "" }] },
  { id: "fix", label: "Fix", instruction: "Make the smallest change that addresses the cause.", next: [{ to: "test", when: "" }] },
  { id: "test", label: "Test", instruction: "Check the original behaviour and look for regressions.", next: [
    { to: "investigate", when: "still broken" }, { to: "report", when: "fixed or blocked" },
  ] },
  { id: "report", label: "Report", instruction: "Explain what changed, what you verified and any remaining problems.", next: [] },
] };

function blankStep(steps: FlowStep[]): FlowStep {
  let number = steps.length + 1;
  while (steps.some((step) => step.id === `step${number}`)) number++;
  return { id: `step${number}`, label: "", instruction: "", next: [] };
}

export function FlowEditor({ value, onChange, initialStep }: { value: JobFlow | null; onChange: (flow: JobFlow | null) => void; initialStep?: string }) {
  const [selected, setSelected] = useState(initialStep);
  const [choosing, setChoosing] = useState(false);
  const [showChart, setShowChart] = useState(false);
  const select = (id: string | undefined) => { setSelected(id); setChoosing(false); };
  const name = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const steps = value?.steps ?? [];
  const step = steps.find((s) => s.id === selected) ?? steps[0];
  const focus = (id: string) => {
    select(id);
    requestAnimationFrame(() => name.current?.focus());
  };
  if (!value || !step) return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="btn btn-ghost" onClick={() => {
        const first = blankStep([]);
        onChange({ steps: [first] });
        focus(first.id);
      }}><Plus aria-hidden className="size-4" />Start blank</button>
      <button type="button" className="btn btn-ghost" onClick={() => { onChange(repairLoop); select("test"); }}>Use repair loop</button>
    </div>
  );
  const index = steps.indexOf(step);
  const full = steps.length >= FLOW_LIMITS.steps;
  const update = (patch: Partial<FlowStep>) => onChange({ steps: steps.map((s) => s.id === step.id ? { ...s, ...patch } : s) });
  const link = (i: number, to: string, when: string) => {
    const extra = to === "$new" ? blankStep(steps) : null;
    setChoosing(false);
    const next = [...step.next];
    next[i] = { to: extra?.id ?? to, when };
    const changed = steps.map((s) => s === step ? { ...s, next } : s);
    if (extra) changed.splice(index + 1, 0, extra);
    onChange({ steps: changed });
    if (extra && (next.length === 1 || next.every((edge) => edge.when.trim()))) focus(extra.id);
  };
  const insert = (path: number | "before") => {
    const added = blankStep(steps);
    const draft = [...steps];
    if (path === "before") {
      draft.unshift({ ...added, next: [{ to: step.id, when: "" }] });
    } else {
      // Conditions belong to the decision that was made, not to the inserted step.
      const edge = step.next[path];
      const next = [...step.next];
      next[path] = { to: added.id, when: edge?.when ?? "" };
      draft.splice(index, 1, { ...step, next }, { ...added, next: edge ? [{ to: edge.to, when: "" }] : [] });
    }
    onChange({ steps: draft });
    focus(added.id);
  };
  const remove = () => {
    // Preserve simple chains. Never guess which of several branches should replace a deleted step.
    const target = step.next.length === 1 ? step.next[0].to : null;
    const remaining = steps.filter((s) => s !== step).map((s) => ({ ...s, next: s.next.flatMap((edge) => {
      if (edge.to !== step.id) return [edge];
      if (!target || target === step.id || target === s.id || s.next.some((item) => item.to === target)) return [];
      return [{ ...edge, to: target }];
    }) }));
    onChange(remaining.length ? { steps: remaining } : null);
    select(remaining[Math.min(index, remaining.length - 1)]?.id);
  };
  let preview = "";
  let error: string | undefined;
  try { preview = flowGuide(parseJobFlow(value)!); }
  catch (err) { error = err instanceof Error ? err.message : String(err); }
  const move = (by: number) => {
    const draft = [...steps];
    draft.splice(index, 1);
    draft.splice(index + by, 0, step);
    onChange({ steps: draft });
    select(step.id);
  };
  return (
    <div className="@container grid min-w-0 gap-4">
      <div className="grid min-w-0 items-start gap-5 @2xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <div className="grid min-w-0 gap-3 @2xl:sticky @2xl:top-4">
          <div className="flex min-w-0 items-center gap-2 @2xl:hidden">
            <select ref={picker} className="field min-w-0 flex-1 truncate" aria-label="Step to edit" value={step.id} onChange={e => select(e.target.value)}>
              {steps.map(s => <option key={s.id} value={s.id}>{s.label || "Untitled step"}</option>)}
            </select>
            <button type="button" className="btn btn-ghost" aria-expanded={showChart} onClick={() => setShowChart(!showChart)}>
              {showChart ? "Hide chart" : "Show chart"}
            </button>
          </div>
          <div className={showChart ? "min-w-0" : "hidden min-w-0 @2xl:block"}>
            <FlowChart key={String(showChart)} flow={value} selected={step.id} onSelect={id => {
              select(id);
              if (showChart) {
                setShowChart(false);
                picker.current?.focus();
              }
            }} editing />
          </div>
        </div>
        <div className="grid min-w-0 gap-3">
          {error && <p className="text-[13px] text-coral" role="status">{error}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold">{index === 0 ? "Start step" : step.next.length > 1 ? "Branch" : "Edit step"}</span>
            {step.next.length < 2 && <button type="button" className="btn btn-ghost btn-sm" disabled={full} onClick={() => insert(0)}>
              <ArrowDown aria-hidden className="size-3.5" />{step.next.length ? "Insert after" : "Add step"}
            </button>}
          </div>
          <Field label="Step name">{(props) => <input {...props} ref={name} className="field" value={step.label}
            maxLength={FLOW_LIMITS.label} onChange={(e) => update({ label: e.target.value })} />}</Field>
          <Field label="Instruction">{(props) => <textarea {...props} className="field min-h-20 resize-y" value={step.instruction}
            maxLength={FLOW_LIMITS.instruction} onChange={(e) => update({ instruction: e.target.value })} />}</Field>
          <div className="grid gap-2 border-y border-steel/40 py-3">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-[13px] font-semibold">{step.next.length ? "Next steps" : "Final step"}</span>
              <button type="button" className="btn btn-ghost btn-sm" aria-expanded={choosing} disabled={step.next.length >= FLOW_LIMITS.branches}
                onClick={() => setChoosing(!choosing)}>{choosing ? "Cancel path" : <><Plus aria-hidden className="size-3.5" />Add path</>}</button>
            </div>
            {choosing && <Field label="New path to">{(props) => <select {...props} className="field" value="" onChange={(e) => link(step.next.length, e.target.value, "")}>
              <option disabled value="">Choose a step</option>
              {steps.map(s => <option key={s.id} value={s.id} disabled={step.next.some((edge) => edge.to === s.id)}>
                {s.label || "Untitled step"}{s.id === step.id ? " (repeat)" : ""}
              </option>)}
              {!full && <option value="$new">+ New step</option>}
            </select>}</Field>}
            {step.next.map(({ when, to }, i) => (
              <div key={i} className="grid min-w-0 gap-2 border-t border-steel/30 pt-3">
                <label className="flex min-w-0 items-center gap-2 text-xs text-fog"><span className="w-8 shrink-0">If</span>
                  <input className="field min-w-0" aria-label={`Condition ${i + 1}`} value={when} maxLength={FLOW_LIMITS.when}
                    aria-invalid={step.next.length > 1 && !when.trim()}
                    placeholder={step.next.length > 1 ? "Describe the condition" : "Always"} onChange={(e) => link(i, to, e.target.value)} />
                </label>
                <label className="flex min-w-0 items-center gap-2 text-xs text-fog"><span className="w-8 shrink-0">Go to</span>
                  <select className="field min-w-0 truncate" aria-label={`Destination ${i + 1}`} value={to} onChange={(e) => link(i, e.target.value, when)}>
                    {steps.map(s => <option key={s.id} value={s.id} disabled={s.id !== to && step.next.some((edge) => edge.to === s.id)}>
                      {s.label || "Untitled step"}{s.id === step.id ? " (repeat)" : ""}
                    </option>)}
                  </select>
                </label>
                <div className="flex flex-wrap items-center justify-end gap-4 text-xs font-medium text-fog">
                  {step.next.length > 1 && <button type="button" className="min-h-9 cursor-pointer hover:text-bone disabled:opacity-50" aria-label={`Insert step on path ${i + 1}`}
                    disabled={full} onClick={() => insert(i)}>Insert step here</button>}
                  <button type="button" className="min-h-9 cursor-pointer hover:text-coral" aria-label={`Remove path ${i + 1}`}
                    onClick={() => update({ next: step.next.filter((_, n) => n !== i) })}>Remove path</button>
                </div>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {index === 0 && <button type="button" className="btn btn-ghost btn-sm" disabled={full} onClick={() => insert("before")}>Insert before</button>}
            {steps.length > 2 && index > 0 && <>
              <span className="text-xs text-fog">Order in brief: {index + 1} of {steps.length}</span>
              <button type="button" className="icon-btn" aria-label="Move step up" title="Move step up" disabled={index < 2} onClick={() => move(-1)}><ArrowUp aria-hidden className="size-4" /></button>
              <button type="button" className="icon-btn" aria-label="Move step down" title="Move step down" disabled={index === steps.length - 1} onClick={() => move(1)}><ArrowDown aria-hidden className="size-4" /></button>
            </>}
            <button type="button" className="btn btn-ghost btn-sm ml-auto" onClick={remove}><Trash2 aria-hidden className="size-3.5" />Remove step</button>
          </div>
        </div>
      </div>
      {!error && <details>
        <summary className="cursor-pointer py-2 text-[13px] font-semibold hover:text-amber">Preview agent guidance</summary>
        <p className="text-[13px] leading-relaxed wrap-anywhere whitespace-pre-wrap text-fog">{preview}</p>
      </details>}
    </div>
  );
}
