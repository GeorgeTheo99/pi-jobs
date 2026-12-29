import { useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { DEFAULT_MANAGER_NAME, type AgentChannel } from "../../../shared/team";
import { api } from "@/lib/api";
import { repoName } from "@/lib/format";
import { quickPages, settings, workspace } from "@/lib/navigation";
import { usePoll } from "@/lib/usePoll";
import { Modal } from "./Modal";
import { ErrorNote } from "./ui";

const shortcuts = [
  ...workspace, ...quickPages, settings,
  { label: "New job", to: "/jobs/new" }, { label: "New chat", to: "/chats" }, { label: "Failed runs", to: "/runs?filter=failed" },
].map(({ label, to }) => ({ label, path: to, detail: "" }));

// Keep familiar search terms useful without showing duplicate destinations.
const aliases: Record<string, string> = {
  "/": "Main Chat",
  "/inbox": "Needs you Queue",
  "/jobs": "Tasks Jobs",
  "/jobs/new": "New task New job",
  "/runs": "Activity History Runs",
  "/factory": "Connections Flows",
};

export function CommandPalette({ managerName, channels = [], onClose }: { managerName: string; channels?: AgentChannel[]; onClose: () => void }) {
  const { data, error } = usePoll(api.jobs, null);
  const outcomes = usePoll(api.outcomes, null);
  const navigate = useNavigate();
  const listId = useId();
  const list = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const home = { label: managerName, path: "/", detail: managerName === DEFAULT_MANAGER_NAME ? "Home" : `Home · ${DEFAULT_MANAGER_NAME}` };
  const conversations = channels.map(c => ({ label: c.name, path: `/channels/${c.key}`,
    detail: c.waiting ? "Needs an answer" : c.unread ? `${c.unread} unread` : "Agent" }));
  const results = [home, ...(channels.length ? [{ label: "Agent messages", path: "/?view=messages", detail: managerName }] : []),
    ...shortcuts, ...conversations, ...(outcomes.data ?? []).map(({ id, goal, status }) => ({
    label: goal, path: `/outcomes?id=${id}`, detail: `Outcome #${id} · ${status === "verified" ? "owner verified" : status}`,
  })), ...(data ?? []).map((job) => ({
    label: job.name, path: `/jobs/${job.id}`, detail: `#${job.id} · ${repoName(job.repoPath)}${job.archived ? " · Archived" : ""}`,
  }))].filter(({ label, detail, path }) => `${label} ${detail} ${aliases[path] ?? ""}`.toLowerCase().includes(query.trim().toLowerCase()));
  const choose = (path: string) => {
    onClose();
    void navigate(path);
  };
  return <Modal title="Quick find" onClose={onClose}>
    <div className="grid gap-2 p-4">
      <input className="field" type="search" role="combobox" autoFocus autoComplete="off"
        aria-controls={listId} aria-expanded="true" aria-label="Find a job, outcome or page"
        aria-activedescendant={results[index] ? `${listId}-${index}` : undefined}
        placeholder="Find a job, outcome or page" value={query}
        onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || !results.length) return;
          if (e.key === "Enter" && results[index]) choose(results[index].path);
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          const next = (index + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
          setIndex(next);
          list.current?.children[next]?.scrollIntoView?.({ block: "nearest" });
        }} />
      <ErrorNote error={error ?? outcomes.error} />
      <ul id={listId} ref={list} role="listbox" aria-label="Results" className="max-h-[50dvh] overflow-auto">
        {results.map((entry, i) => <li key={entry.path} id={`${listId}-${i}`} role="option" aria-selected={index === i}
          className="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded-md px-3 text-sm hover:bg-inkwell aria-selected:bg-channel"
          onClick={() => choose(entry.path)}>
          <span className="truncate">{entry.label}</span>
          <span className="max-w-[44%] shrink-0 truncate text-xs text-fog">{entry.detail}</span>
        </li>)}
      </ul>
      {!results.length && data && outcomes.data && <p className="text-sm text-fog">No matches</p>}
    </div>
  </Modal>;
}
