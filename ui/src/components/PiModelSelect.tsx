import { usePoll } from "@/lib/usePoll";
import { api, type PiModel } from "@/lib/api";

const BASE_GROUPS: [group: string, label: string][] = [
  ["cloud", "Cloud"],
  ["local", "Local"],
  ["direct", "Direct subscriptions"],
  ["bridge", "Claude Code bridge"],
];

/** Formats the label for what plain `pi` resolves to when no alias is selected. */
function plainDefaultLabel(data: { models: PiModel[]; defaultModel?: { provider: string | null; model: string | null; alias: string | null } | null } | null): string {
  const fromList = data?.models.find((m) => m.default);
  if (fromList) return `Pi's profile default (${fromList.alias} — ${fromList.name})`;
  const dm = data?.defaultModel;
  if (dm?.alias) return `Pi's profile default (${dm.alias}${dm.model ? ` · ${dm.model}` : ""})`;
  if (dm?.model) return `Pi's profile default (${dm.provider ? `${dm.provider}/` : ""}${dm.model})`;
  return "Pi's profile default";
}

/**
 * Pi's model aliases on the server, grouped like `pi models`: one is "pi:<alias>", none is plain Pi.
 * Shows the resolved plain-Pi default and model metadata (provider / model id) when selected.
 */
export function PiModelSelect({
  value,
  onChange,
  id,
  placeholder,
}: {
  value: string | null;
  onChange: (alias: string | null) => void;
  id?: string;
  /** Optional custom label for the null ("") option, e.g. when overriding a server default. */
  placeholder?: string;
}) {
  const { data, error } = usePoll(api.piModels, null);
  const models = data?.models ?? [];
  const known = value === null || models.some((m) => m.alias === value);
  const selected = value ? models.find((m) => m.alias === value) ?? null : null;
  const hasDatabricks = models.some((m) => /\bdatabricks\b/i.test(m.name) || (m.model ?? "").startsWith("system.ai."));
  const baseGroups: [string, string][] = BASE_GROUPS.map(([g, label]) =>
    g === "cloud" && hasDatabricks ? [g, "Databricks & Cloud"] : [g, label],
  );
  const groups = [
    ...baseGroups,
    ...[...new Set(models.map((m) => m.group))]
      .filter((g) => !baseGroups.some(([k]) => k === g))
      .map((g) => [g, g] as [string, string]),
  ];
  const option = (m: PiModel) => (
    <option key={m.alias} value={m.alias}>
      {m.alias === m.name ? m.alias : `${m.alias} — ${m.name}`}
    </option>
  );
  return (
    <div className="grid gap-1.5">
      <select
        id={id}
        aria-label="Pi model"
        className="field max-w-[460px] text-[13px]"
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
      >
        <option value="">{placeholder ?? plainDefaultLabel(data)}</option>
        {!known && <option value={value ?? ""}>{value} (not in pi models now)</option>}
        {groups.map(([group, label]) => {
          const inGroup = models.filter((m) => m.group === group);
          return inGroup.length === 0 ? null : (
            <optgroup key={group} label={label}>
              {inGroup.map(option)}
            </optgroup>
          );
        })}
      </select>
      {selected?.model && (
        <p className="font-mono text-[11px] text-fog">
          Runs <span className="text-bone">pi {selected.alias}</span>
          {selected.provider ? ` · ${selected.provider}/${selected.model}` : ` · ${selected.model}`}
        </p>
      )}
      {!selected && value === null && !placeholder && data?.defaultModel?.model && (
        <p className="font-mono text-[11px] text-fog">
          Plain <span className="text-bone">pi</span> currently uses{" "}
          <span className="text-bone">
            {data.defaultModel.provider ? `${data.defaultModel.provider}/` : ""}
            {data.defaultModel.model}
          </span>
        </p>
      )}
      {(data?.error ?? error) && <p className="text-[12px] text-fog">Pi's models can't be listed: {data?.error ?? error?.message}</p>}
    </div>
  );
}
