import { ChevronLeft, ChevronRight, Download } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { ErrorNote, Skeleton } from "./ui";

/** Never put the token or the artifact path in an image src. Only load the selected file. */
function Preview({ jobId, runId, name }: { jobId: number; runId: number; name: string }) {
  const [file, setFile] = useState<{ url: string; text: string | null } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    api.artifact(jobId, runId, name, controller.signal).then(async (blob) => {
      const image = /^image\/(png|jpeg|webp)$/i.test(blob.type);
      const text = image ? null : await blob.slice(0, 100_000).text();
      if (controller.signal.aborted) return;
      // Never give downloaded text an executable content type, even on an unexpected response.
      url = URL.createObjectURL(image ? blob : blob.slice(0, blob.size, "text/plain"));
      setFile({ url, text: text !== null && blob.size > 100_000 ? `${text}\n… Download to read the full file.` : text });
    }).catch((err) => { if (!controller.signal.aborted) setError(err); });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [jobId, runId, name]);
  if (error) return <ErrorNote error={error} />;
  if (!file) return <Skeleton rows={1} />;
  return (
    <figure className="grid min-w-0 gap-2">
      {file.text === null ? (
        <img src={file.url} alt={name} className="max-h-[70dvh] max-w-full justify-self-center rounded-md object-contain"
          onError={() => setError(new Error("This image could not be displayed."))} />
      ) : <pre className="max-h-96 overflow-auto rounded-md bg-abyss/70 p-3 text-xs whitespace-pre-wrap">{file.text}</pre>}
      <figcaption className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-bone/80">
        <span className="min-w-0 font-mono wrap-anywhere">{name}</span>
        <a href={file.url} download={name.split("/").at(-1)} className="inline-flex min-h-9 items-center gap-1 font-semibold text-amber hover:underline">
          <Download aria-hidden className="size-3.5" />Download
        </a>
      </figcaption>
    </figure>
  );
}

export function Evidence({ jobId, runId, files }: { jobId: number; runId: number; files: string[] }) {
  const [index, setIndex] = useState(-1);
  if (!files.length) return null;
  const name = files[index];
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex min-w-0 items-center gap-1">
        <select aria-label="Evidence file" className="field min-w-0 flex-1 truncate pr-6 text-[13px]" value={name ? index : -1} onChange={(e) => setIndex(Number(e.target.value))}>
          <option value={-1}>View evidence ({files.length})</option>
          {files.map((file, i) => <option key={file} value={i}>{file}</option>)}
        </select>
        {files.length > 1 && <>
          <button type="button" className="icon-btn" aria-label="Previous file" disabled={index <= 0} onClick={() => setIndex(index - 1)}><ChevronLeft className="size-4" /></button>
          <button type="button" className="icon-btn" aria-label="Next file" disabled={index >= files.length - 1} onClick={() => setIndex(index + 1)}><ChevronRight className="size-4" /></button>
        </>}
      </div>
      {name && <Preview key={`${jobId}:${runId}:${name}`} jobId={jobId} runId={runId} name={name} />}
    </div>
  );
}
