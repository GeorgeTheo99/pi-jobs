import { agentLabel, api, type AgentId, type PiModel, type PiModelList, type Settings } from "@/lib/api";
import { usePoll } from "@/lib/usePoll";

const MODEL_GROUPS: [group: string, label: string][] = [
  ["direct", "Pi · Direct subscriptions"],
  ["bridge", "Pi · Claude Code bridge"],
  ["cloud", "Pi · Cloud"],
  ["local", "Pi · Local"],
];

function modelOptionLabel(model: PiModel): string {
  const base = agentLabel(`pi:${model.alias}`);
  return model.name && model.name !== model.alias ? `${base} (${model.name})` : base;
}

/**
 * Compact selector for picking an agent or Pi model override on a waiting run, follow-up message, or chat.
 * Groups Pi's launcher models with direct subscriptions first so switching between Claude and Pi/Antigravity is immediate.
 */
export function AgentSelect({
  value,
  onChange,
  defaultLabel,
  id,
  ariaLabel = "Agent",
  disabled = false,
  error = null,
  className = "field w-auto max-w-full py-1 text-[13px]",
  settings: givenSettings,
  piModels: givenPiModels,
  piOnly = false,
}: {
  value: AgentId | null;
  onChange: (agent: AgentId | null) => void;
  defaultLabel: string;
  id?: string;
  ariaLabel?: string;
  disabled?: boolean;
  error?: string | null;
  className?: string;
  settings?: Settings | null;
  piModels?: PiModelList | null;
  piOnly?: boolean;
}) {
  const polledSettings = usePoll(
    () => (givenSettings !== undefined ? Promise.resolve(givenSettings) : api.settings()),
    null,
    [givenSettings !== undefined],
  );
  const polledModels = usePoll(
    () => (givenPiModels !== undefined ? Promise.resolve(givenPiModels) : api.piModels()),
    null,
    [givenPiModels !== undefined],
  );
  const settings = givenSettings !== undefined ? givenSettings : polledSettings.data;
  const piModels = givenPiModels !== undefined ? givenPiModels : polledModels.data;

  const allAgentIds = Object.keys(settings?.agents ?? {});
  const agentIds = piOnly
    ? settings?.agentInfo
      ? settings.agentInfo.filter((a) => a.sessions).map((a) => a.id)
      : allAgentIds.filter((id) => id === "pi" || id.startsWith("pi-"))
    : allAgentIds;
  const models = piModels?.models ?? [];
  const hasDatabricks = models.some((m) => /\bdatabricks\b/i.test(m.name) || (m.model ?? "").startsWith("system.ai."));
  const baseGroups: [string, string][] = MODEL_GROUPS.map(([g, label]) =>
    g === "cloud" && hasDatabricks ? [g, "Pi · Databricks & Cloud"] : [g, label],
  );
  const groups: [string, string][] = [
    ...baseGroups,
    ...[...new Set(models.map((m) => m.group))]
      .filter((g) => !baseGroups.some(([k]) => k === g))
      .map((g) => [g, `Pi · ${g}`] as [string, string]),
  ];

  const selected = value || "";
  const known =
    !selected ||
    agentIds.includes(selected) ||
    models.some((m) => `pi:${m.alias}` === selected);

  return (
    <div className="grid min-w-0 max-w-full gap-1">
      <select
        id={id}
        aria-label={ariaLabel}
        aria-invalid={Boolean(error)}
        disabled={disabled}
        className={`min-w-0 max-w-full ${className}`}
        value={selected}
        onChange={(e) => onChange(e.target.value || null)}
      >
        <option value="">{defaultLabel}</option>
        {!known && <option value={selected}>{agentLabel(selected)}</option>}
        {agentIds.length > 0 &&
          (models.length > 0 ? (
            <optgroup label="Agents">
              {agentIds.map((agentId) => (
                <option key={agentId} value={agentId}>
                  {agentLabel(agentId)}
                </option>
              ))}
            </optgroup>
          ) : (
            agentIds.map((agentId) => (
              <option key={agentId} value={agentId}>
                {agentLabel(agentId)}
              </option>
            ))
          ))}
        {groups.map(([group, label]) => {
          const inGroup = models.filter((m) => m.group === group);
          return inGroup.length === 0 ? null : (
            <optgroup key={group} label={label}>
              {inGroup.map((m) => (
                <option key={m.alias} value={`pi:${m.alias}`}>
                  {modelOptionLabel(m)}
                </option>
              ))}
            </optgroup>
          );
        })}
      </select>
      {error && <p className="text-[12px] text-red">{error}</p>}
    </div>
  );
}
