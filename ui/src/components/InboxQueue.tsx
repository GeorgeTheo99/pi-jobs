import { ChevronRight } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { FailingCard, Tick, TriageCard, WaitingCard, type Selection } from "@/components/Items";
import { isReleaseMode, type Job } from "@/lib/api";
import { dateTime, relativeTime } from "@/lib/format";
import { failureText, groupWaiting, isGroup, withPi } from "@/lib/inbox";
import { ITEM_STATE_LABELS, itemFields, itemTitle, type Item } from "@/lib/items";
import { useNow } from "@/lib/usePoll";

type Entry = ReturnType<typeof groupWaiting>[number];
const keyOf = (entry: Entry) => !isGroup(entry) ? `item-${entry.id}`
  : entry.kind === "triage" ? `session-${entry.sessionId}` : `failures-${entry.jobId}`;

function describeEntry(entry: Entry, name: string) {
  if (!isGroup(entry)) {
    const title = itemTitle(entry, name);
    const { reference } = itemFields(entry.root);
    const context = name !== title ? name : entry.state === "failed" ? failureText(entry) : entry.latest.summaryHeadline;
    return {
      title,
      status: withPi(entry) ? "Held by Pi" : entry.state === "failed" && isReleaseMode(entry.latestWork.mode) ? "Release failed" : ITEM_STATE_LABELS[entry.state],
      label: `Select: ${title}`,
      meta: withPi(entry) ? [name !== title && name, entry.state === "failed" && "Failed"].filter(Boolean).join(" · ") : [reference, context].filter(Boolean).join(" · ") || `#${entry.id}`,
    };
  }
  const count = entry.items.length;
  if (entry.kind === "triage") {
    const target = entry.items[0].latestHandoff.tmuxTarget;
    const failures = entry.items.filter((item) => item.state === "failed");
    return {
      title: `${count} items · ${target}`,
      status: "Held by Pi",
      label: `Select all ${count} items in Pi session ${target}`,
      meta: failures.some((item) => isReleaseMode(item.latestWork.mode)) ? "Release failed" : failures.length ? `${failures.length} failed` : null,
    };
  }
  return { title: name, status: `${count} failures`, label: `Select all ${count} failures of ${name}`, meta: null };
}

/** The dock can shrink the queue even on a wide screen. Keep one set of live actions, not hidden duplicates. */
export function InboxQueue({ waiting, jobs, selection, onChanged, onClose }: {
  waiting: Item[];
  jobs: Map<number, Job>;
  selection: Selection;
  onChanged: () => void;
  onClose: (items: Item[]) => Promise<void>;
}) {
  const container = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const detail = useRef<HTMLUListElement>(null);
  const [split, setSplit] = useState<boolean | null>(typeof ResizeObserver === "undefined" ? false : null);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    setSplit(container.current!.clientWidth >= 560);
    const observer = new ResizeObserver(([entry]) => setSplit(entry.contentRect.width >= 560));
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, []);

  const now = useNow(30_000);
  const entries = groupWaiting(waiting);
  const [cursor, setCursor] = useState({ key: keyOf(entries[0]), index: 0 });
  // Polling may prepend failures or remove the item just handled. Stay on the same entry, else its neighbor.
  const found = entries.findIndex((entry) => keyOf(entry) === cursor.key);
  const index = found >= 0 ? found : Math.min(cursor.index, entries.length - 1);
  const current = entries[index];
  if (index !== cursor.index || found < 0) setCursor({ key: keyOf(current), index });

  useLayoutEffect(() => {
    if (detail.current) detail.current.scrollTop = 0;
  }, [cursor.key]);

  const card = (entry: Entry) => {
    const props = { selection, detail: split === true };
    if (!isGroup(entry)) return <WaitingCard key={keyOf(entry)} {...props} item={entry} job={jobs.get(entry.root.jobId)} onChanged={onChanged} />;
    if (entry.kind === "triage") return <TriageCard key={keyOf(entry)} {...props} group={entry} jobs={jobs} onChanged={onChanged} />;
    return <FailingCard key={keyOf(entry)} {...props} group={entry} job={jobs.get(entry.jobId)} onClose={onClose} />;
  };

  return (
    <div ref={container} className="min-w-0">
      {split === null ? null : split ? (
        <div className={`grid grid-cols-[minmax(14.5rem,36%)_minmax(0,1fr)] overflow-hidden rounded-[10px] border border-steel/50 bg-inkwell/40 ${selection.selected.size ? "[--pane:clamp(18rem,100dvh-21rem,54rem)]" : "[--pane:clamp(22rem,100dvh-12rem,60rem)]"}`}>
          <ul aria-label="Waiting items" ref={list} className="max-h-(--pane) divide-y divide-steel/40 overflow-y-auto border-r border-steel/50 bg-midnight/60">
            {entries.map((entry, i) => {
              const items = isGroup(entry) ? entry.items : [entry];
              const createdAt = items.at(-1)!.latest.createdAt;
              const name = jobs.get(items[0].root.jobId)?.name ?? "Deleted job";
              const failed = items.some((item) => item.state === "failed");
              const ticked = items.filter((item) => selection.selected.has(item.id)).length;
              const { title, status, label, meta } = describeEntry(entry, name);
              return (
                <li key={keyOf(entry)} className={`flex items-start gap-3 pl-4 wrap-anywhere transition-colors ${ticked ? "bg-amber/10" : i === index ? "bg-channel" : "hover:bg-channel/50"} ${items.some((item) => selection.pointed.has(item.id)) ? "pointed pointed-inside" : ""}`}>
                  <div className="mt-4 flex">
                    <Tick checked={ticked === items.length} partial={ticked > 0} label={label} onChange={(on) => selection.select(items, on)} />
                  </div>
                  <button type="button" aria-current={i === index} aria-controls="inbox-detail"
                    className="grid min-w-0 flex-1 cursor-pointer grid-cols-1 gap-1 py-3.5 pr-3 text-left outline-offset-[-2px]"
                    onClick={(event) => {
                      setCursor({ key: keyOf(entry), index: i });
                      if (event.detail === 0) detail.current?.focus();
                    }}
                    onKeyDown={(event) => {
                      const next = event.key === "ArrowDown" ? i + 1 : event.key === "ArrowUp" ? i - 1
                        : event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1 : null;
                      if (next === null) return;
                      event.preventDefault();
                      if (!entries[next]) return;
                      list.current?.querySelectorAll("button")[next]?.focus();
                      setCursor({ key: keyOf(entries[next]), index: next });
                    }}>
                    <span className="flex flex-wrap items-baseline justify-between gap-x-2 text-[12px] text-fog">
                      <span className={`text-[13px] font-medium ${failed ? "text-coral" : i === index ? "text-amber" : "text-fog"}`}>{status}</span>
                      <time dateTime={createdAt} title={dateTime(createdAt)}>{relativeTime(createdAt, now)}</time>
                    </span>
                    <span className="flex items-center gap-2">
                      <span className="line-clamp-2 text-[15px] leading-snug font-semibold">{title}</span>
                      {i === index && <ChevronRight aria-hidden className="ml-auto size-4 shrink-0 text-amber" />}
                    </span>
                    {meta && <span className="truncate text-[13px] text-fog">{meta}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
          <ul id="inbox-detail" aria-label="Item details" ref={detail} tabIndex={-1}
            className="flex max-h-(--pane) flex-col overflow-y-auto wrap-anywhere outline-offset-[-2px]"
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.defaultPrevented) list.current?.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus();
            }}>
            {card(current)}
          </ul>
        </div>
      ) : (
        <ul aria-label="Waiting items and details" className="grid min-w-0 grid-cols-1 divide-y divide-steel/50 border-y border-steel/50 wrap-anywhere">{entries.map(card)}</ul>
      )}
    </div>
  );
}
