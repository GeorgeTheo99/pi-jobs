import { parseJobFlow, type JobFlow } from "../../../shared/job-flow";

export interface FlowProposal {
  jobId: number;
  updatedAt: string;
  flow: JobFlow;
}

/** A proposal is a draft for the job editor, never an executable chat command. */
export function readFlowProposal(value: unknown): FlowProposal | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((k) => !["jobId", "updatedAt", "flow"].includes(k)) ||
    typeof raw.jobId !== "number" || !Number.isSafeInteger(raw.jobId) || raw.jobId < 1 ||
    typeof raw.updatedAt !== "string" || !raw.updatedAt || raw.updatedAt.length > 48) return null;
  try {
    const flow = parseJobFlow(raw.flow);
    return flow && { jobId: raw.jobId, updatedAt: raw.updatedAt, flow };
  } catch { return null; }
}

export function splitFlowProposal(text: string) {
  const start = text.lastIndexOf("```pi-jobs-flow");
  if (start < 0 || (start > 0 && text[start - 1] !== "\n")) return null;
  const fence = /^```pi-jobs-flow[ \t]*\r?\n([\s\S]+)\r?\n```\s*$/.exec(text.slice(start));
  if (!fence) return null;
  try {
    const draft = readFlowProposal(JSON.parse(fence[1]));
    return draft && { message: text.slice(0, start).trimEnd(), draft };
  } catch { return null; }
}
