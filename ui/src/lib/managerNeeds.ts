import type { ManagerFrame, ManagerMessage } from "../../../src/manager-types";
import type { InboxContext } from "@/components/Layout";
import { withPi } from "./inbox";
import { activeRun, itemTitle, toItem } from "./items";

export interface Need {
  title: string;
  detail?: string;
  to: string;
  target: string;
  action: "Reply" | "Review" | "Review plan" | "Review release";
  messageId?: number;
  planId?: number;
  choices?: string[];
  runId?: number;
}

/** One action per live decision. Never turn a status message, a question mark
 * in a report or an unread badge into a request for the owner's attention. */
export function managerNeeds(data: ManagerFrame, inbox: InboxContext | undefined): Need[] {
  const needs = new Map<string, Need>();
  const put = (row: Need) => needs.set(row.to, row);
  const bound = (target: string, binding?: string) => binding ? `${target}:${binding}` : target;
  for (const d of inbox?.decisions ?? []) {
    if (d.assignmentId && data.assignments) continue; // use the live turn below
    if (d.to === "/" && !data.live?.question) continue;
    const target = d.messageId ? `question:${d.messageId}` : d.assignmentId ? `assignment:${d.assignmentId}`
      : d.to.startsWith("/channels/") ? bound(`channel:${d.to.slice("/channels/".length)}`, d.binding) : bound("live:manager", data.live?.question?.binding);
    put({ title: d.title, detail: d.detail, to: d.to, target, messageId: d.reminderId ?? d.messageId, action: "Reply" });
  }
  for (const a of data.assignments ?? []) {
    if (!a.decision && !a.live?.question) continue;
    put({ title: a.live?.question?.title || `Start ${a.decision?.runId ? "a follow-up" : "work"} on ${a.decision?.jobName}?`,
      detail: a.decision?.success, to: `/?assignment=${a.id}`, target: bound(`assignment:${a.id}`, a.live?.question?.binding ?? a.decision?.revision),
      action: a.decision || a.live?.question?.method === "confirm" ? "Review" : "Reply" });
  }
  if (data.live?.question) put({ title: data.live.question.title, to: "/", target: bound("live:manager", data.live.question.binding), action: data.live.question.method === "confirm" ? "Review" : "Reply" });

  const blocks = new Map(data.background?.filter(t => t.blocked && !t.messageId).map(t => [t.key, t]));
  for (const row of inbox?.work?.data ?? []) {
    if (!["failed", "approval", "decision", "review", "partial"].includes(row.state)) continue;
    const item = toItem(row);
    if (withPi(item) || activeRun(item)) continue;
    const work = item.latestWork;
    const plan = inbox?.plans?.[item.latest.id];
    if (plan && ((item.state === "approval" && item.latest.mode === "propose") ||
        (item.state === "failed" && item.latest.mode === "ask" && item.latest.followUpOf === work.id))) {
      put({ ...plan, planId: item.latest.id, runId: work.id, target: bound(`plan:${item.latest.id}`, item.reviewRevision), to: `/runs/${item.latest.id}`, action: "Review plan" });
      continue;
    }
    const pending = blocks.get(`item:${item.id}`);
    const block = pending?.runId === work.id ? pending : undefined;
    const release = item.state === "review" && item.canRelease;
    const held = release && work.autoReleaseNote?.startsWith("Needs your release decision:");
    if (!held && !block && !(item.state === "approval" && !data.autonomous) &&
        !(item.state === "decision" && !data.fullAuto) && !(release && !data.fullAuto)) continue;
    const title = itemTitle(item, work.summaryHeadline || block?.title);
    put({ title: block?.next || (release ? `Release ${title.replace(/\.$/, "")}?` : title),
      detail: held ? work.autoReleaseNote?.slice("Needs your release decision:".length).trim() : block ? block.title : work.summaryHeadline ?? undefined,
      runId: work.id, target: bound(`run:${work.id}`, item.reviewRevision), action: release ? "Review release" : "Review", to: `/runs/${work.id}${release ? "#release" : ""}` });
  }
  return [...needs.values()];
}

/** Highlight the message only while its exact action is still outstanding. */
export function messageNeed(message: ManagerMessage, needs: Need[]): Need | undefined {
  const plan = message.suggestions?.planId;
  const direct = needs.find(n => n.messageId === message.id || (plan && n.planId === plan));
  if (direct || message.role !== "review") return direct;
  // Older server-written release questions have no suggestions metadata. A
  // link can match an existing live action, but never create one.
  const release = /^\*\*Should we release the \[changes for [^\n]*?\]\(\/runs\/(\d+)\) or hold them\?/.exec(message.text);
  return release ? needs.find(n => n.action === "Review release" && n.runId === Number(release[1])) : undefined;
}
