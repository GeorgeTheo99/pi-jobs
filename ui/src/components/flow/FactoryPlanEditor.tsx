import { useState } from "react";
import type { FactoryPlan } from "../../../../shared/factory";
import { api, type Job } from "@/lib/api";
import { ErrorNote } from "../ui";

export type PlanDraft = { from?: number; to?: number; original?: FactoryPlan };

export function FactoryPlanEditor({ draft, jobs, plans, onCancel, onSaved }: {
  draft: PlanDraft;
  jobs: Job[];
  plans: FactoryPlan[];
  onCancel: () => void;
  onSaved: (pair: string, removed: boolean) => void;
}) {
  const [from, setFrom] = useState(draft.from ?? 0);
  const [to, setTo] = useState(draft.to ?? 0);
  const [label, setLabel] = useState(draft.original?.label ?? "");
  const [removing, setRemoving] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const original = draft.original;
  const existing = plans.find(plan => plan.from === from && plan.to === to);
  const eligible = jobs.filter(job => !job.archived);
  const active = (id: number) => eligible.some(job => job.id === id);
  const duplicate = !original && existing;
  const valid = active(from) && active(to) && from !== to && !duplicate && label.trim() && label.trim() !== original?.label;

  async function save(remove: boolean) {
    setSaving(true);
    setError(null);
    try {
      await api.saveFactoryPlan({ from, to, expectedLabel: original?.label ?? null, label: remove ? null : label.trim() });
      onSaved(`${from}:${to}`, remove);
    } catch (e) {
      setError(e as Error);
      setSaving(false);
    }
  }
  function selector(title: string, value: number, set: (id: number) => void) {
    return <label className="control-label min-w-0">{title}
      <select className="field mt-1 min-w-0 truncate" disabled={!!draft.from && !!draft.to} value={value} onChange={e => set(Number(e.target.value))}>
        <option value={0}>Choose a job</option>
        {jobs.filter(job => !job.archived || job.id === value).map(job => <option value={job.id} key={job.id}>#{job.id} · {job.name}</option>)}
      </select>
    </label>;
  }
  return <form className="max-w-2xl" onSubmit={event => { event.preventDefault(); if (!saving && !removing && valid) void save(false); }}>
    <fieldset disabled={saving} className="grid min-w-0 gap-3">
      <legend className="mb-2 text-base font-semibold">{original ? "Edit plan" : "Plan a connection"}</legend>
      <p className="text-sm text-fog">Plans describe intent only. They don’t start jobs or change approvals.</p>
      <div className="grid gap-3 @xl:grid-cols-2">
        {selector("From", from, setFrom)}
        {selector("To", to, setTo)}
      </div>
      {from !== 0 && from === to && <p className="text-sm text-coral">Choose two different jobs.</p>}
      {duplicate && <p className="text-sm text-coral">This route already has a plan. Open that connection to edit its plan.</p>}
      <label className="control-label">Label<input className="field mt-1" maxLength={80} value={label} onChange={e => setLabel(e.target.value)} /></label>
      {error && <ErrorNote error={error} />}
      {removing ? <>
        <p className="text-sm">Remove this plan? Recorded connections will stay.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-danger" onClick={() => void save(true)}>Confirm removal</button>
          <button type="button" className="btn btn-ghost" onClick={() => setRemoving(false)}>Keep plan</button>
        </div>
      </> : <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary" disabled={!valid}>{saving ? "Saving…" : "Save plan"}</button>
        <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel</button>
        {original && <button type="button" className="btn btn-ghost text-coral @sm:ml-auto" onClick={() => setRemoving(true)}>Remove plan</button>}
      </div>}
    </fieldset>
  </form>;
}
