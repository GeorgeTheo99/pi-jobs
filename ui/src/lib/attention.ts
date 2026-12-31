import type { AgentChannel } from "../../../shared/team";
import type { ManagerAttention } from "./api";

/** All the ways a person can be asked for a reply. Unread mail isn't a decision. */
export interface InboxDecision {
  to: string;
  title: string;
  source: string;
  detail?: string;
  assignmentId?: number;
  messageId?: number;
  reminderId?: number;
  binding?: string;
}

export function replyLinks(manager: ManagerAttention | null, channels: AgentChannel[] | null) {
  const links: InboxDecision[] = [];
  if (manager) {
    const source = manager.name;
    for (const { id, title } of manager.decisions ?? []) {
      links.push({ title, source, to: `/?assignment=${id}`, assignmentId: id });
    }
    if (manager.liveQuestion || (manager.waiting && !links.length && !manager.questions?.length)) {
      links.push({ title: manager.liveQuestion || `Reply to ${source}`, source, to: "/" });
    }
  }
  for (const channel of channels ?? []) if (channel.waiting) {
    links.push({ title: channel.question || `${channel.name} needs an answer`, source: channel.name, to: `/channels/${channel.key}`, binding: channel.questionBinding });
  }
  if (manager) for (const q of manager.questions ?? []) {
    links.push({ title: q.title, source: manager.name, detail: q.detail, to: `/?reply=${q.messageId}`, messageId: q.messageId, reminderId: q.reminderId });
  }
  return links;
}
