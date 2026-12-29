import { useRef } from "react";
import type { ManagerAssignment, ManagerMessage } from "../../../src/manager-types";
import { api } from "./api";

export function activeAssignment({ status }: ManagerAssignment) {
  return status === "queued" || status === "running" || status === "waiting";
}

type Thread = { assignment?: ManagerAssignment; messages: ManagerMessage[] };

/** Show each exchange once, at its latest reply, even when replies arrive out of order. */
export function conversationThreads(messages: ManagerMessage[], assignments?: ManagerAssignment[]) {
  const threads = new Map<string, Thread>();
  for (const assignment of assignments ?? []) {
    // The start of a long-running assignment can be outside the loaded page.
    threads.set(`a${assignment.id}`, { assignment, messages: [] });
  }
  for (const message of messages) {
    const key = `a${message.assignmentId}`;
    const thread = threads.get(key);
    if (thread) {
      thread.messages.push(message);
      threads.delete(key);
      threads.set(key, thread);
    } else {
      threads.set(`m${message.id}`, { messages: [message] });
    }
  }
  return [...threads.values()];
}

/** A retry of the same draft after a lost response must not start the work twice. */
export function useAssignmentSender() {
  const pending = useRef<{ body: string; requestId: string } | null>(null);
  return async (draft: Omit<Parameters<typeof api.assignManager>[0], "requestId">) => {
    const body = JSON.stringify(draft);
    if (pending.current?.body !== body) pending.current = { body, requestId: crypto.randomUUID() };
    await api.assignManager({ ...draft, requestId: pending.current.requestId });
    pending.current = null;
  };
}
