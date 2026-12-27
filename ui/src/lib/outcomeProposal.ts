import type { OutcomeDraft } from "../../../shared/outcomes";

export const outcomeView = "/?view=factory&stage=Goals";

// This is an editable suggestion, never a write or an approval.
export function splitOutcomeProposal(text: string) {
  const start = text.lastIndexOf("```pi-jobs-outcome");
  if (start < 0 || (start && text[start - 1] !== "\n")) return null;
  const match = /^```pi-jobs-outcome[ \t]*\r?\n([\s\S]+)\r?\n```\s*$/.exec(text.slice(start));
  if (!match) return null;
  try {
    const raw = JSON.parse(match[1]);
    const { goal, success, itemIds } = raw;
    if (Object.keys(raw).some(key => !["goal", "success", "itemIds"].includes(key)) ||
        typeof goal !== "string" || !goal.trim() || goal.length > 240 ||
        typeof success !== "string" || !success.trim() || success.length > 1500 ||
        !Array.isArray(itemIds) || itemIds.length > 50 || itemIds.some(id => !Number.isSafeInteger(id) || id < 1) ||
        new Set(itemIds).size !== itemIds.length) return null;
    const draft: OutcomeDraft = { goal, success, itemIds };
    return { draft, message: text.slice(0, start).trimEnd() };
  } catch { return null; }
}
