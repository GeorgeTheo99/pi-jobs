import { MessagesSquare } from "lucide-react";
import { Link } from "react-router-dom";
import type { RelatedChat } from "@/lib/api";
import { relativeTime } from "@/lib/format";
import { useNow } from "@/lib/usePoll";

export function RelatedChats({ chats, selected, onOpen }: {
  chats: RelatedChat[];
  selected?: number | null;
  onOpen: (id: number) => void;
}) {
  const now = useNow(30_000);
  return (
    <ul aria-label="Related chats" className="grid max-h-64 grid-cols-1 divide-y divide-steel/25 overflow-y-auto">
      {chats.map(({ id, title, updatedAt, actions, viaChatId, linkedRunIds }) => (
        <li key={id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 py-1.5 text-[13px]">
          <button type="button" aria-pressed={id === selected} onClick={() => onOpen(id)}
            className="group flex min-h-7 min-w-0 basis-full items-center gap-2 text-left hover:text-amber aria-pressed:text-amber">
            <MessagesSquare aria-hidden className="size-3.5 shrink-0 self-center text-fog group-hover:text-amber" />
            <span className="shrink-0 font-semibold">Chat #{id}</span>
            <span className="line-clamp-2 wrap-anywhere sm:truncate" title={title}>{title}</span>
          </button>
          <div className="ml-[22px] flex min-w-0 flex-wrap items-center gap-x-3 text-[12px] text-fog">
            {viaChatId && (
              <button type="button" onClick={() => onOpen(viaChatId)} className="min-h-6 hover:text-amber">
                From chat #{viaChatId}
              </button>
            )}
            {linkedRunIds?.map((id) => <Link key={id} to={`/runs/${id}`} className="hover:text-amber">Run #{id}</Link>)}
            <span>{relativeTime(updatedAt, now)}</span>
            {actions.length > 0 && <span className="wrap-anywhere">{actions.join(" · ")}</span>}
          </div>
        </li>
      ))}
    </ul>
  );
}
