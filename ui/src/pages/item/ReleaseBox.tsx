import { AlertTriangle, Rocket, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Disclosure, ErrorNote } from "@/components/ui";
import { RelatedWork } from "@/components/RelatedWork";
import { agentLabel, api, isReleaseMode, type Job, type ReleasePreview } from "@/lib/api";
import type { Item } from "@/lib/items";

function checkSummary(preview: ReleasePreview): { text: string; tone: string } {
  if (preview.checkStatus === "passed") return { text: "Executed check passed", tone: "text-green" };
  if (preview.checkStatus === "failed") return { text: "Executed check failed", tone: "text-red" };
  return {
    text: preview.checkCommand ? "Executed check didn't run" : "No check configured (agent report only)",
    tone: "text-amber",
  };
}

function baseSummary(preview: ReleasePreview): string {
  return preview.behind === 0
    ? `Up to date with ${preview.base}`
    : `${preview.base} has ${preview.behind} newer commit${preview.behind === 1 ? "" : "s"}; ${preview.conflicts ? "conflicts" : "merges cleanly"}`;
}

/**
 * Release decision bar placed after the diff; explains release scope and executed check status,
 * and opens a confirmation modal pinned to the reviewed commit.
 */
export function ReleaseBox({
  item,
  job,
  onReviewDiff,
  onReleased,
  onPreviewLoaded,
}: {
  item: Item;
  job: Job;
  onReviewDiff?: () => void;
  onReleased: () => void;
  onPreviewLoaded?: (preview: ReleasePreview | null) => void;
}) {
  const [preview, setPreview] = useState<ReleasePreview | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [confirming, setConfirming] = useState(false);
  const again = isReleaseMode(item.latestWork.mode);
  const primary = item.state === "review" || item.state === "failed";

  useEffect(() => {
    let stale = false;
    api.releasePreview(item.latest.id).then(
      (loaded) => {
        if (stale) return;
        setPreview(loaded);
        onPreviewLoaded?.(loaded);
      },
      (err: unknown) => {
        if (stale) return;
        setError(err instanceof Error ? err : new Error(String(err)));
        onPreviewLoaded?.(null);
      },
    );
    return () => {
      stale = true;
    };
  }, [item.latest.id, onPreviewLoaded]);

  const check = preview ? checkSummary(preview) : null;
  const base = preview ? baseSummary(preview) : null;
  const releaseAgent = agentLabel(preview?.agent ?? job.effectiveAgent);
  const touchedWarning =
    preview?.touchedHooks && preview.touchedHooks.length > 0
      ? `Modifies check or hook files (${preview.touchedHooks.join(", ")}); review those diffs before releasing.`
      : null;
  const modalWarning = preview
    ? [
        touchedWarning,
        preview.conflicts
          ? "Conflicts with the base branch: the release run will need to resolve them."
          : preview.checkStatus !== "passed"
            ? "Nothing checked this result: review the changes before releasing."
            : null,
      ]
        .filter(Boolean)
        .join(" ") || null
    : null;

  return (
    <section id="release" tabIndex={-1} aria-label="Release" className="grid scroll-mt-6 gap-2">
      <ErrorNote error={error} />
      <RelatedWork item={item} />
      <div className="grid gap-3 rounded-[12px] border border-steel/45 bg-inkwell/45 px-4 py-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          {preview && check && base ? (
            <div className="grid min-w-0 flex-1 gap-1.5 text-[13px]">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <strong className="text-bone">Release decision</strong>
                <span className="font-mono text-bone">{preview.head.slice(0, 10)}</span>
                <span className="text-fog">
                  {preview.ahead} commit{preview.ahead === 1 ? "" : "s"}, {preview.files} file{preview.files === 1 ? "" : "s"} (
                  <span className="text-green">+{preview.additions}</span> <span className="text-red">−{preview.deletions}</span>)
                </span>
                <span aria-hidden className="text-fog">·</span>
                <span className={preview.conflicts ? "text-red" : "text-fog"}>{base}</span>
                <span aria-hidden className="text-fog">·</span>
                <span className={check.tone}>{check.text}</span>
                {touchedWarning && (
                  <span className="inline-flex items-center gap-1 font-semibold text-amber" title={touchedWarning}>
                    <AlertTriangle aria-hidden className="size-3.5" />
                    Touches check/hook files
                  </span>
                )}
              </div>
              <p className="text-[12.5px] leading-snug text-fog">
                <strong className="font-semibold text-bone">Release scope:</strong> Starts a release run with {releaseAgent} targeting{" "}
                <code className="font-mono text-bone">{preview.base}</code> using this job&apos;s release instructions (can merge, push, and deploy).{" "}
                {preview.verifyCommand ? (
                  <>
                    Followed by verify command <code className="font-mono text-bone">{preview.verifyCommand}</code>.
                  </>
                ) : (
                  "No post-release verify command is configured."
                )}
              </p>
            </div>
          ) : (
            <span className="text-[13px] text-fog">Checking release status against {job.baseRef}…</span>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {item.withChanges && (
              <Link to="#changes" replace onClick={onReviewDiff} className="btn btn-ghost btn-sm">
                Review diff
              </Link>
            )}
            <button
              type="button"
              className={`btn ${primary ? "btn-primary" : "btn-ghost"}`}
              disabled={!preview}
              onClick={() => setConfirming(true)}
            >
              <Rocket aria-hidden className="size-3.5" />
              {again ? "Release again…" : "Approve & release…"}
            </button>
          </div>
        </div>
      </div>

      {confirming && preview && (
        <ConfirmDialog
          title={
            <>
              Release <span className="font-mono">{preview.head.slice(0, 12)}</span>?
            </>
          }
          warning={modalWarning}
          instructionsTitle={`Release instructions (${releaseAgent})`}
          instructions={preview.instructions}
          confirmLabel="Release"
          onCancel={() => setConfirming(false)}
          onConfirm={async () => {
            await api.release(item.latest.id, preview.head, {
              expectedUpdatedAt: job.updatedAt, expectedReleaseAgent: preview.agent ?? job.effectiveAgent,
            });
            setConfirming(false);
            onReleased();
          }}
        >
          <PreviewFacts preview={preview} releaseAgent={releaseAgent} />
        </ConfirmDialog>
      )}
    </section>
  );
}

function PreviewFacts({ preview, releaseAgent }: { preview: ReleasePreview; releaseAgent: string }) {
  const check = checkSummary(preview);
  const base = baseSummary(preview);
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-1.5 rounded-[12px] border border-steel/30 bg-inkwell/40 px-4 py-3 text-[13px]">
      <dt className="text-fog">Commit</dt>
      <dd className="min-w-0 break-words text-bone">
        <span className="font-mono">{preview.head.slice(0, 12)}</span> ({preview.headLabel}) · {preview.ahead} commit{preview.ahead === 1 ? "" : "s"}, {preview.files}{" "}
        file{preview.files === 1 ? "" : "s"}, <span className="text-green">+{preview.additions}</span> <span className="text-red">−{preview.deletions}</span>
      </dd>
      <dt className="text-fog">Scope</dt>
      <dd className="min-w-0 break-words text-bone">
        Runs {releaseAgent} against <span className="font-mono">{preview.base}</span> with your credentials (may merge, push, and deploy per release instructions).
      </dd>
      <dt className="text-fog">Base</dt>
      <dd className={`min-w-0 ${preview.conflicts ? "text-red" : "text-bone"}`}>{base}</dd>
      <dt className="text-fog">Executed check</dt>
      <dd className={`min-w-0 ${check.tone}`}>{check.text}</dd>
      {preview.verifyCommand && (
        <>
          <dt className="text-fog">Verify</dt>
          <dd className="min-w-0 break-all font-mono text-[12px] text-bone">{preview.verifyCommand}</dd>
        </>
      )}
    </dl>
  );
}

export function ConfirmDialog({
  title,
  children,
  warning,
  instructionsTitle,
  instructions,
  confirmLabel,
  onCancel,
  onConfirm,
}: {
  title: ReactNode;
  children: ReactNode;
  warning: string | null;
  instructionsTitle: string;
  instructions: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    return () => (typeof dialog.close === "function" ? dialog.close() : dialog.removeAttribute("open"));
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="confirm-release-title"
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
      className="m-auto w-[min(560px,calc(100vw-24px))] rounded-[14px] border border-steel/50 bg-midnight p-0 text-bone backdrop:bg-abyss/75"
    >
      <div className="grid gap-4 p-5">
        <div className="flex items-start justify-between gap-4">
          <h2 id="confirm-release-title" className="text-[17px] font-bold">
            {title}
          </h2>
          <button type="button" className="icon-btn" aria-label="Cancel" onClick={onCancel}>
            <X className="size-4" />
          </button>
        </div>
        {children}
        {warning && (
          <p className="flex items-start gap-2 text-[13px] leading-snug text-amber">
            <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
            {warning}
          </p>
        )}
        <Disclosure title={instructionsTitle}>
          <pre className="log-view max-h-60 overflow-auto px-4 py-3 whitespace-pre-wrap text-bone">{instructions}</pre>
        </Disclosure>
        <ErrorNote error={error} />
        <div className="grid grid-cols-2 gap-2 sm:flex sm:justify-end">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={starting}
            onClick={() => {
              setStarting(true);
              setError(null);
              onConfirm().catch((err: unknown) => {
                setError(err instanceof Error ? err : new Error(String(err)));
                setStarting(false);
              });
            }}
          >
            <Rocket aria-hidden className="size-3.5" />
            {starting ? "Starting…" : confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}
