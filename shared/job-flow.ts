/** The editable graph and the agent's account of one run. Neither is an execution plan. */
export interface FlowEdge { to: string; when: string }
export interface FlowStep { id: string; label: string; instruction: string; next: FlowEdge[] }
export interface JobFlow { steps: FlowStep[] }
export interface FlowReport { path: string[]; note?: string }

export const FLOW_LIMITS = { steps: 24, branches: 6, label: 64, instruction: 600, when: 100, text: 12_000 };
const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/;

function object(value: unknown, fields: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).every((key) => fields.includes(key));
}

function text(value: unknown, max: number, name: string, required = false): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || value.length > max || (required && !value.trim()) || /[\r\n\0]/.test(value)) {
    throw new Error(`${name} must be ${required ? "1 to " : "at most "}${max} characters on one line.`);
  }
  return value.trim();
}

/** Normalize once for editing, prompt rendering, and historical comparisons. */
export function parseJobFlow(value: unknown): JobFlow | null {
  if (value == null) return null;
  if (!object(value, ["steps"]) || !Array.isArray(value.steps) || !value.steps.length || value.steps.length > FLOW_LIMITS.steps) {
    throw new Error(`A flow needs 1 to ${FLOW_LIMITS.steps} steps.`);
  }
  const ids = new Set<string>();
  let length = 0;
  const steps: FlowStep[] = value.steps.map((step: unknown, i: number) => {
    if (!object(step, ["id", "label", "instruction", "next"]) || typeof step.id !== "string" || !ID.test(step.id) || ids.has(step.id)) {
      throw new Error(`Step ${i + 1} needs a unique ID starting with a letter (up to 40 letters, digits, - or _).`);
    }
    ids.add(step.id);
    const label = text(step.label, FLOW_LIMITS.label, `Step ${i + 1} name`, true);
    const raw = step.instruction === undefined ? "" : step.instruction;
    if (typeof raw !== "string" || raw.length > FLOW_LIMITS.instruction || raw.includes("\0")) {
      throw new Error(`The instruction for “${label}” must be text of at most ${FLOW_LIMITS.instruction} characters.`);
    }
    const instruction = raw.trim();
    length += label.length + instruction.length;
    const edges = step.next === undefined ? [] : step.next;
    if (!Array.isArray(edges) || edges.length > FLOW_LIMITS.branches) {
      throw new Error(`“${label}” can have up to ${FLOW_LIMITS.branches} outgoing paths.`);
    }
    const targets = new Set<string>();
    const next = edges.map((edge: unknown) => {
      if (!object(edge, ["to", "when"]) || typeof edge.to !== "string" || !ID.test(edge.to) || targets.has(edge.to)) {
        throw new Error(`Choose a different destination for each path from “${label}”.`);
      }
      targets.add(edge.to);
      const when = text(edge.when, FLOW_LIMITS.when, `Condition from “${label}”`, edges.length > 1);
      length += when.length;
      return { to: edge.to, when };
    });
    return { id: step.id, label, instruction, next };
  });
  if (length > FLOW_LIMITS.text) throw new Error(`Keep the flow to ${FLOW_LIMITS.text} characters or fewer.`);
  const byId = new Map(steps.map((step) => [step.id, step]));
  const reachable = new Set([steps[0]!.id]);
  for (const id of reachable) {
    const step = byId.get(id)!;
    for (const { to } of step.next) {
      if (!byId.has(to)) throw new Error(`Choose an existing destination for “${step.label}”.`);
      reachable.add(to);
    }
  }
  const disconnected = steps.find((step) => !reachable.has(step.id));
  if (disconnected) throw new Error(`Connect “${disconnected.label}” to the flow from the first step.`);
  // A return arrow is fine, but every cycle must also offer a way out.
  const exits = new Set(steps.filter((step) => !step.next.length).map((step) => step.id));
  for (const id of exits) {
    for (const step of steps) if (step.next.some((edge) => edge.to === id)) exits.add(step.id);
  }
  const trapped = steps.find((step) => !exits.has(step.id));
  if (trapped) throw new Error(`Give “${trapped.label}” a path to a final step with no outgoing paths.`);
  return { steps };
}

/** Departures are valid; unknown step IDs make the entire report untrustworthy, not a shorter path. */
export function parseFlowReport(value: unknown, flow?: JobFlow | null): FlowReport | null {
  if (!object(value, ["path", "note"]) || !Array.isArray(value.path) || !value.path.length || value.path.length > 100 || flow === null) return null;
  const known = flow && new Set(flow.steps.map((step) => step.id));
  if (!value.path.every((id) => typeof id === "string" && ID.test(id) && (!known || known.has(id)))) return null;
  if (value.note !== undefined && (typeof value.note !== "string" || value.note.length > 800 || !value.note.trim() || value.note.includes("\0"))) return null;
  return typeof value.note === "string" ? { path: value.path, note: value.note.trim() } : { path: value.path };
}

/** This same text appears in the editor preview and in the agent's instructions. */
export function flowGuide(flow: JobFlow): string {
  return [
    "Suggested approach (guidance only). Adapt, skip or revisit steps as the evidence warrants. Stop if blocked or no longer making progress. This does not grant permission or change required checks or approvals.",
    ...flow.steps.map((step) => {
      const directions = step.next.map(({ when, to }) => `${when ? `If ${when}, ` : ""}go to [${to}].`);
      return [`[${step.id}] ${step.label}${step.instruction ? `: ${step.instruction}` : ""}`, ...directions].join("\n  ");
    }),
  ].join("\n");
}
