import type { Job } from "./api";
import type { Item } from "./items";

/** Keep the queue in this signed-in layout only. No instructions, selection, or
 * restored authority in URLs, browser history, or persistent browser storage. */
interface Draft {
  ticked: ReadonlyMap<number, string>;
  commandText: string;
  selectedAgent: string | null;
  grantRepos: boolean;
  expanded: boolean;
  undo: { runs: number[]; until: number } | null;
}
interface Position {
  locationKey: string;
  key: string;
  index: number;
  list: number;
  detail: number;
  page: number;
  href?: string;
  top?: number;
}

export function inboxVisit() {
  let draft: Draft | undefined;
  let position: Position | undefined;
  const replies = new Map<number, string>();
  return {
    reply: (id: number) => replies.get(id) ?? "",
    saveReply: (id: number, text: string) => { if (text) replies.set(id, text); else replies.delete(id); },
    draft: () => draft,
    saveDraft: (value: Draft) => { draft = value; },
    position: () => position,
    savePosition: (value: Position | undefined) => { position = value; },
  };
}

/** A different attempt or owner needs a fresh selection, even on the same item. */
export function selectionKey(item: Item, job?: Job) {
  return JSON.stringify([item.reviewRevision, item.latest.id, item.latestWork.id, item.state, item.latestWork.agent, item.latestWork.agentOverride,
    item.latestHandoff?.id, item.latestHandoff?.returnedAt, item.batch?.id, item.batch?.outcome,
    job?.updatedAt, job?.effectiveAgent, job?.enabled, job?.repoPath, job?.autoRelease, job?.profile?.version]);
}
