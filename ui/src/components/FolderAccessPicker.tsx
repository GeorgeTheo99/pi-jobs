import { ArrowUp, Check, ChevronRight, Folder, FolderGit2, FolderOpen, Lock, Plus, Search, X } from "lucide-react";
import { useEffect, useState } from "react";
import { ErrorNote } from "@/components/ui";
import { api, type DirectoryListing, type RepoList } from "@/lib/api";
import { shortDirPath } from "@/lib/format";

function normalizeInputPath(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

/**
 * Always-visible folder & repository access control for Chat: lets the owner grant read/write/command
 * access to one or more repositories, arbitrary folders, or a whole root directory (e.g. `~/local_code`),
 * or keep the chat read-only.
 */
export function FolderAccessPicker({
  dirs,
  onChange,
  suggestedDir,
  disabled = false,
  compact = false,
  error: externalError,
}: {
  dirs: string[];
  onChange: (next: string[]) => void | Promise<void>;
  /** Optional repo/directory associated with the chat's job or run, offered as a one-click grant. */
  suggestedDir?: string | null;
  disabled?: boolean;
  compact?: boolean;
  error?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"repos" | "browse">("repos");
  const [filter, setFilter] = useState("");
  const [manual, setManual] = useState("");
  const [repos, setRepos] = useState<RepoList | null>(null);
  const [reposError, setReposError] = useState<string | null>(null);
  const [browsePath, setBrowsePath] = useState<string | undefined>(undefined);
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [dirError, setDirError] = useState<string | null>(null);
  const [loadingDir, setLoadingDir] = useState(false);
  const [saving, setSaving] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const commit = (next: string[]) => {
    setLocalError(null);
    try {
      const result = onChange(next);
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        setSaving(true);
        void Promise.resolve(result).then(
          () => setSaving(false),
          (err: unknown) => {
            setLocalError(err instanceof Error ? err.message : String(err));
            setSaving(false);
          },
        );
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const addDir = (raw: string) => {
    const cleaned = normalizeInputPath(raw);
    if (!cleaned) return;
    if (dirs.includes(cleaned)) return;
    void commit([...dirs, cleaned]);
  };

  const removeDir = (target: string) => {
    void commit(dirs.filter((d) => d !== target));
  };

  const toggleDir = (target: string) => {
    const cleaned = normalizeInputPath(target);
    if (!cleaned) return;
    if (dirs.includes(cleaned)) removeDir(cleaned);
    else addDir(cleaned);
  };

  const submitManual = () => {
    const cleaned = normalizeInputPath(manual);
    if (!cleaned) return;
    setManual("");
    addDir(cleaned);
  };

  const toggleOpen = () => {
    setOpen((wasOpen) => {
      if (wasOpen) return false;
      setFilter("");
      setBrowsePath(dirs[0] ?? suggestedDir ?? undefined);
      return true;
    });
  };

  useEffect(() => {
    if (!open || tab !== "repos") return;
    let stale = false;
    api.repos().then(
      (result) => {
        if (stale) return;
        setRepos(result);
        setReposError(null);
      },
      (err: unknown) => {
        if (stale) return;
        setReposError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      stale = true;
    };
  }, [open, tab]);

  useEffect(() => {
    if (!open || tab !== "browse") return;
    let stale = false;
    const load = async (target: string | undefined) => {
      setLoadingDir(true);
      setDirError(null);
      try {
        const result = await api.dirs(target);
        if (!stale) setListing(result);
      } catch (err) {
        if (target && !stale) {
          try {
            const fallback = await api.dirs();
            if (!stale) setListing(fallback);
            return;
          } catch {
            // Fall through to showing the original error.
          }
        }
        if (!stale) setDirError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!stale) setLoadingDir(false);
      }
    };
    void load(browsePath);
    return () => {
      stale = true;
    };
  }, [open, tab, browsePath]);

  const query = filter.trim().toLowerCase();
  const filteredRepos = (repos?.repos ?? []).filter(
    (repo) => !query || repo.label.toLowerCase().includes(query) || repo.path.toLowerCase().includes(query),
  );
  const busy = disabled || saving;
  const suggestion = suggestedDir ? normalizeInputPath(suggestedDir) : null;
  const showSuggestion = suggestion !== null && !dirs.includes(suggestion);
  const displayError = externalError ?? localError;

  return (
    <section
      aria-label="Folder access"
      className={
        compact
          ? "grid gap-2 rounded-[10px] border border-steel/30 bg-inkwell/40 p-2.5"
          : "grid gap-2.5 rounded-[12px] border border-steel/30 bg-inkwell/40 px-3.5 py-3"
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-fog">
          {dirs.length > 0 ? (
            <Folder aria-hidden className="size-3.5 text-amber" />
          ) : (
            <Lock aria-hidden className="size-3.5 text-fog" />
          )}
          Folder access
        </span>

        {dirs.length === 0 ? (
          <span className="text-[12px] text-fog">Read-only</span>
        ) : (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {dirs.map((dir) => (
              <span
                key={dir}
                title={dir}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-amber/40 bg-amber/10 py-0.5 pr-1 pl-2 font-mono text-[11.5px] text-bone"
              >
                <span className="truncate">{shortDirPath(dir)}</span>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Remove ${dir}`}
                  onClick={() => removeDir(dir)}
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-fog transition-colors hover:bg-channel hover:text-bone disabled:opacity-40"
                >
                  <X aria-hidden className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {showSuggestion && (
            <button
              type="button"
              disabled={busy}
              title={`Grant direct access to ${suggestion}`}
              onClick={() => addDir(suggestion)}
              className="btn btn-ghost btn-sm"
            >
              <Plus aria-hidden className="size-3.5 text-amber" />
              Allow {suggestion.split("/").filter(Boolean).at(-1) ?? suggestion}
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            aria-expanded={open}
            onClick={toggleOpen}
            className="btn btn-ghost btn-sm"
          >
            {open ? <X aria-hidden className="size-3.5" /> : <FolderOpen aria-hidden className="size-3.5" />}
            {open ? "Done" : dirs.length > 0 ? "Folders…" : "Choose repo / folder…"}
          </button>
        </div>
      </div>

      <ErrorNote error={displayError} />

      {open && (
        <div className="grid gap-3 rounded-[10px] border border-steel/45 bg-abyss/60 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div role="tablist" aria-label="Choose folders" className="segmented">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "repos"}
                aria-pressed={tab === "repos"}
                onClick={() => setTab("repos")}
              >
                Repositories
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "browse"}
                aria-pressed={tab === "browse"}
                onClick={() => {
                  setBrowsePath(dirs[0] ?? suggestedDir ?? undefined);
                  setTab("browse");
                }}
              >
                Browse folders
              </button>
            </div>
            {dirs.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void commit([])}
                className="text-[12px] font-semibold text-fog hover:text-bone disabled:opacity-40"
              >
                Clear all (read-only)
              </button>
            )}
          </div>

          <div className="flex gap-2">
            <input
              type="text"
              aria-label="Add folder path"
              className="field min-w-0 flex-1 font-mono text-[12.5px]"
              value={manual}
              onChange={(e) => setManual(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submitManual();
                }
              }}
              placeholder="/Users/me/local_code or ~/local_code/my-repo"
              spellCheck={false}
              autoCapitalize="off"
              disabled={busy}
            />
            <button type="button" className="btn btn-ghost btn-sm shrink-0" disabled={busy || !manual.trim()} onClick={submitManual}>
              <Plus aria-hidden className="size-3.5" />
              Add
            </button>
          </div>

          {tab === "repos" ? (
            <div className="grid gap-2.5">
              {repos && repos.roots.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11.5px] text-fog">Whole root:</span>
                  {repos.roots.map((root) => {
                    const selected = dirs.includes(root);
                    return (
                      <button
                        key={root}
                        type="button"
                        disabled={busy}
                        title={root}
                        onClick={() => toggleDir(root)}
                        className={`chip cursor-pointer gap-1 font-mono hover:text-bone ${selected ? "chip-current" : ""}`}
                      >
                        {selected ? <Check aria-hidden className="size-3 text-amber" /> : <Plus aria-hidden className="size-3" />}
                        {shortDirPath(root)}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="relative">
                <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-fog" />
                <input
                  type="search"
                  aria-label="Filter repositories"
                  className="field pl-8 text-[13px]"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Filter repositories…"
                  autoFocus={!compact}
                />
              </div>
              <ErrorNote error={reposError} />
              {!repos && !reposError ? (
                <p className="px-2 py-3 text-[13px] text-fog">Scanning repositories…</p>
              ) : filteredRepos.length === 0 ? (
                <p className="px-2 py-3 text-[13px] text-fog">
                  {query ? "No matching repositories." : "No git repositories found under the configured roots. Try Browse folders."}
                </p>
              ) : (
                <ul className="grid max-h-56 gap-1 overflow-y-auto pr-0.5">
                  {filteredRepos.map((repo) => {
                    const selected = dirs.includes(repo.path);
                    return (
                      <li key={repo.path}>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => toggleDir(repo.path)}
                          className={`flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-2 text-left transition-colors duration-150 ${
                            selected ? "bg-channel text-bone" : "text-bone hover:bg-channel/60"
                          }`}
                        >
                          <FolderGit2 aria-hidden className="size-4 shrink-0 text-amber" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-semibold">{repo.label}</span>
                            <span className="block truncate font-mono text-[11.5px] text-fog">{repo.path}</span>
                          </span>
                          {selected ? (
                            <Check aria-hidden className="size-4 shrink-0 text-amber" />
                          ) : (
                            <Plus aria-hidden className="size-4 shrink-0 text-fog" />
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : (
            <div className="grid gap-2.5">
              {listing && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {listing.roots.map((root) => (
                    <button
                      key={root.path}
                      type="button"
                      className={`chip cursor-pointer hover:text-bone ${listing.path === root.path ? "chip-current" : ""}`}
                      onClick={() => setBrowsePath(root.path)}
                    >
                      {root.label}
                    </button>
                  ))}
                  {listing.parent && (
                    <button
                      type="button"
                      className="chip ml-auto cursor-pointer gap-1 hover:text-bone"
                      onClick={() => setBrowsePath(listing.parent!)}
                    >
                      <ArrowUp aria-hidden className="size-3" />
                      Up
                    </button>
                  )}
                </div>
              )}

              {listing && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-steel/30 bg-inkwell/70 px-3 py-2">
                  <div className="min-w-0 flex-1 truncate font-mono text-[12px] text-bone" title={listing.path}>
                    {listing.path}
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    className={dirs.includes(listing.path) ? "btn btn-ghost btn-sm shrink-0" : "btn btn-primary btn-sm shrink-0"}
                    onClick={() => toggleDir(listing.path)}
                  >
                    <Check aria-hidden className="size-3.5" />
                    {dirs.includes(listing.path) ? "Allowed" : "Allow this folder"}
                  </button>
                </div>
              )}

              <ErrorNote error={dirError} />

              {loadingDir && !listing ? (
                <p className="px-2 py-3 text-[13px] text-fog">Loading folders…</p>
              ) : listing && listing.entries.length === 0 ? (
                <p className="px-2 py-3 text-[13px] text-fog">No subfolders here.</p>
              ) : (
                listing && (
                  <ul className="grid max-h-56 gap-1 overflow-y-auto pr-0.5">
                    {listing.entries.map((entry) => {
                      const selected = dirs.includes(entry.path);
                      return (
                        <li
                          key={entry.path}
                          className="flex items-center gap-1 rounded-[8px] transition-colors duration-150 hover:bg-channel/60"
                        >
                          <button
                            type="button"
                            onClick={() => setBrowsePath(entry.path)}
                            className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-left text-[13px] text-bone"
                          >
                            {entry.isGit ? (
                              <FolderGit2 aria-hidden className="size-4 shrink-0 text-amber" />
                            ) : (
                              <Folder aria-hidden className="size-4 shrink-0 text-fog" />
                            )}
                            <span className="truncate">{entry.name}</span>
                            {entry.isGit && <span className="chip">git</span>}
                            <ChevronRight aria-hidden className="ml-auto size-3.5 shrink-0 text-fog" />
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            className={`btn btn-sm mr-1.5 shrink-0 ${selected ? "btn-primary" : "btn-ghost"}`}
                            onClick={() => toggleDir(entry.path)}
                          >
                            {selected ? "Allowed" : "Allow"}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
