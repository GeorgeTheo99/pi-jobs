import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

/** Native focus containment, escape and focus restoration, including inside docked layouts. */
export function Modal({ title, busy = false, children, onClose }: {
  title: string;
  busy?: boolean;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const node = ref.current!;
    if (node.showModal) node.showModal();
    else node.open = true;
    node.querySelector<HTMLElement>('input[type="search"]')?.focus();
    return () => node.close?.();
  }, []);
  return createPortal(
    <dialog ref={ref} aria-labelledby={id} aria-busy={busy}
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      className="m-auto max-h-[90dvh] w-[min(42rem,calc(100%-1.5rem))] rounded-xl border border-steel/60 bg-midnight text-bone shadow-2xl backdrop:bg-abyss/80">
      <div className="flex items-center justify-between gap-3 border-b border-steel/40 px-4 py-3">
        <h2 id={id} className="text-lg font-bold">{title}</h2>
        <button type="button" aria-label="Close dialog" className="icon-btn" disabled={busy} onClick={onClose}>
          <X aria-hidden className="size-4" />
        </button>
      </div>
      {children}
    </dialog>, document.body,
  );
}
