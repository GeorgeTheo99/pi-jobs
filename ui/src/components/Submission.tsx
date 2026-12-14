import { ChevronRight, Copy } from "lucide-react";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { parseSubmission, type SubmissionData } from "@/lib/format";

/** Expand written reports on the item page. In lists, mount the full text only on request. */
export function Submission({ payload, inboxItem, className = "" }: {
  payload: string | null;
  inboxItem?: number;
  className?: string;
}) {
  const data = useMemo(() => parseSubmission(payload), [payload]);
  if (!data) return null;
  const written = data.written.length > 0;
  if (written && inboxItem === undefined) return <Report data={data} />;
  return (
    <div className={`min-w-0 ${className}`}>
      <Reveal label={written ? "Read submission" : "View submitted data"} item={inboxItem}>
        {written ? <Report data={data} /> : <SubmittedData data={data} />}
      </Reveal>
    </div>
  );
}

function Reveal({ label, item, children }: { label: string; item?: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <button
        type="button"
        aria-label={item === undefined ? undefined : `${label} for item #${item}`}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className="inline-flex min-h-9 cursor-pointer items-center gap-1 text-[13px] font-semibold text-fog hover:text-bone sm:min-h-7"
      >
        <ChevronRight aria-hidden className={`size-3.5 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />
        {label}
      </button>
      <div id={id} hidden={!open} className="min-w-0 basis-full py-2">
        {open && children}
      </div>
    </>
  );
}

function Report({ data }: { data: SubmissionData }) {
  const heading = useId();
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(""), status === "Copied" ? 1500 : 6000);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(data.written.map((field) => field.value).join("\n\n"));
      setStatus("Copied");
    } catch {
      setStatus("Couldn't copy. Select the text to copy it manually.");
    }
  }
  return (
    <section aria-labelledby={heading} tabIndex={-1} className="min-w-0 max-w-[72ch] text-[15px] leading-relaxed wrap-anywhere text-bone">
      <h2 id={heading} className="section-heading">Original submission</h2>
      {data.written.map(({ label, value }, index) => (
        <div key={index} className="mt-3">
          {data.written.length > 1 && <h3 className="text-[13px] font-semibold text-fog">{label}</h3>}
          <p className="whitespace-pre-wrap select-text">{value}</p>
        </div>
      ))}
      <div className="mt-2 flex flex-wrap items-center gap-x-5 text-[13px] font-semibold text-fog">
        <button type="button" onClick={() => void copy()} className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 hover:text-bone">
          <Copy aria-hidden className="size-3.5" /> Copy submission
        </button>
        <span role="status" className="empty:sr-only">{status}</span>
        {data.raw && (
          <Reveal label="More details">
            <SubmittedData data={data} />
          </Reveal>
        )}
      </div>
    </section>
  );
}

function SubmittedData({ data }: { data: SubmissionData }) {
  return (
    <div className="grid min-w-0 gap-3 text-[13px] font-normal wrap-anywhere text-bone">
      {data.fields.length > 0 && (
        <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
          {data.fields.map(({ label, value }, index) => (
            <div key={index} className="contents">
              <dt className="text-fog">{label}</dt>
              <dd className="whitespace-pre-wrap">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="min-w-0">
        <p className="text-fog">Raw data</p>
        <pre className="font-mono text-[12px] whitespace-pre-wrap">{data.raw}</pre>
      </div>
    </div>
  );
}
