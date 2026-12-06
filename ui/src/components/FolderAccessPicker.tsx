import { Check, ChevronDown, ChevronRight, Folder, FolderGit2, FolderOpen, Lock, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ErrorNote } from "@/components/ui";
import { api, type DirectoryEntry, type DirectoryListing, type RepoList } from "@/lib/api";
import { scoreFolderMatch, type SearchCandidate } from "@/lib/folderSearch";
import { shortDirPath } from "@/lib/format";

function normalizeInputPath(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

function isPathQuery(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.startsWith("/") || trimmed.startsWith("~");
}

function displayFolderLabel(fullPath: string, roots: { label: string; path: string }[]): string {
  const sorted = [...roots].sort((a, b) => b.path.length - a.path.length);
  for (const root of sorted) {
    if (fullPath === root.path) return root.label;
    if (fullPath.startsWith(`${root.path}/`)) {
      const rel = fullPath.slice(root.path.length + 1);
      return root.label === "~" ? `~/${rel}` : `${root.label}/${rel}`;
    }
  }
  return fullPath;
}

function buildBreadcrumbs(currentPath: string, roots: { label: string; path: string }[]): { label: string; path: string }[] {
  const home = roots.find((r) => r.label === "~")?.path;
  if (home && (currentPath === home || currentPath.startsWith(`${home}/`))) {
    const rest = currentPath === home ? [] : currentPath.slice(home.length + 1).split("/").filter(Boolean);
    const crumbs = [{ label: "~", path: home }];
    let acc = home;
    for (const part of rest) {
      acc = `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }
  const parts = currentPath.split("/").filter(Boolean);
  if (parts.length === 0) return [{ label: "/", path: "/" }];
  const crumbs = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of parts) {
    acc = `${acc}/${part}`;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

function TreeRows({
  entries,
  depth,
  dirs,
  busy,
  expanded,
  loadingPaths,
  childrenByPath,
  onToggleExpand,
  onToggleDir,
}: {
  entries: DirectoryEntry[];
  depth: number;
  dirs: string[];
  busy: boolean;
  expanded: ReadonlySet<string>;
  loadingPaths: ReadonlySet<string>;
  childrenByPath: Readonly<Record<string, DirectoryEntry[]>>;
  onToggleExpand: (dirPath: string) => void;
  onToggleDir: (dirPath: string) => void;
}) {
  return (
    <ul className={depth === 0 ? "grid gap-0.5" : "ml-3 grid gap-0.5 border-l border-steel/25 pl-2"}>
      {entries.map((entry) => {
        const selected = dirs.includes(entry.path);
        const isExpanded = expanded.has(entry.path);
        const isLoading = loadingPaths.has(entry.path);
        const children = childrenByPath[entry.path];
        return (
          <li key={entry.path} className="grid gap-0.5">
            <div
              className={`flex items-center gap-1 rounded-[8px] transition-colors duration-150 ${
                selected ? "bg-channel text-bone" : "text-bone hover:bg-channel/50"
              }`}
            >
              <button
                type="button"
                aria-label={`${isExpanded ? "Collapse" : "Expand"} ${entry.name}`}
                aria-expanded={isExpanded}
                onClick={() => onToggleExpand(entry.path)}
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] text-fog transition-colors hover:bg-channel hover:text-bone"
              >
                {isExpanded ? <ChevronDown aria-hidden className="size-3.5" /> : <ChevronRight aria-hidden className="size-3.5" />}
              </button>
              <button
                type="button"
                disabled={busy}
                aria-pressed={selected}
                title={entry.path}
                onClick={() => onToggleDir(entry.path)}
                className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pr-2.5 text-left text-[13px] disabled:opacity-50"
              >
                {entry.isGit ? (
                  <FolderGit2 aria-hidden className="size-4 shrink-0 text-amber" />
                ) : (
                  <Folder aria-hidden className="size-4 shrink-0 text-fog" />
                )}
                <span className="truncate font-medium">{entry.name}</span>
                {entry.isGit && <span className="chip">git</span>}
                <span className="ml-auto shrink-0">
                  {selected ? (
                    <Check aria-hidden className="size-4 text-amber" />
                  ) : (
                    <Plus aria-hidden className="size-3.5 text-fog" />
                  )}
                </span>
              </button>
            </div>
            {isExpanded &&
              (isLoading && !children ? (
                <p className="ml-5 py-1 text-[12px] text-fog">Loading…</p>
              ) : children && children.length === 0 ? (
                <p className="ml-5 py-1 text-[12px] text-fog">No subfolders</p>
              ) : children ? (
                <TreeRows
                  entries={children}
                  depth={depth + 1}
                  dirs={dirs}
                  busy={busy}
                  expanded={expanded}
                  loadingPaths={loadingPaths}
                  childrenByPath={childrenByPath}
                  onToggleExpand={onToggleExpand}
                  onToggleDir={onToggleDir}
                />
              ) : null)}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Compact folder & repository access control for Chat: unified ranked search/path bar + expandable
 * nested folder tree, keeping the composer uncluttered until opened.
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
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [repos, setRepos] = useState<RepoList | null>(null);
  const [rootPath, setRootPath] = useState<string | undefined>(undefined);
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [loadingRoot, setLoadingRoot] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(() => new Set());
  const [childrenByPath, setChildrenByPath] = useState<Record<string, DirectoryEntry[]>>({});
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
    if (!cleaned || dirs.includes(cleaned)) return;
    commit([...dirs, cleaned]);
  };

  const removeDir = (target: string) => {
    commit(dirs.filter((d) => d !== target));
  };

  const toggleDir = (target: string) => {
    const cleaned = normalizeInputPath(target);
    if (!cleaned) return;
    if (dirs.includes(cleaned)) removeDir(cleaned);
    else addDir(cleaned);
  };

  /** Browses into a folder in the tree so its subfolders can be checked before it is allowed. */
  const openFolder = (target: string) => {
    setRootPath(normalizeInputPath(target));
    setQuery("");
    setActiveIndex(0);
  };

  const toggleOpen = () => {
    setOpen((wasOpen) => {
      if (wasOpen) return false;
      setQuery("");
      setActiveIndex(0);
      setLocalError(null);
      return true;
    });
  };

  // Load repository index once when opened (used for instant ranked search across nested git repos).
  useEffect(() => {
    if (!open || repos !== null) return;
    let stale = false;
    api.repos().then(
      (result) => {
        if (!stale) setRepos(result);
      },
      () => {
        // Tree browsing still works even if /api/repos fails.
      },
    );
    return () => {
      stale = true;
    };
  }, [open, repos]);

  // Load the current tree root directory whenever opened or navigated via breadcrumbs.
  useEffect(() => {
    if (!open) return;
    let stale = false;
    const load = async (target: string | undefined) => {
      setLoadingRoot(true);
      setLoadError(null);
      try {
        const result = await api.dirs(target);
        if (!stale) {
          setListing(result);
          setChildrenByPath((prev) => ({ ...prev, [result.path]: result.entries }));
        }
      } catch (err) {
        if (target && !stale) {
          try {
            const fallback = await api.dirs();
            if (!stale) {
              setListing(fallback);
              setChildrenByPath((prev) => ({ ...prev, [fallback.path]: fallback.entries }));
            }
            return;
          } catch {
            // Fall through to reporting original error.
          }
        }
        if (!stale) setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!stale) setLoadingRoot(false);
      }
    };
    void load(rootPath);
    return () => {
      stale = true;
    };
  }, [open, rootPath]);

  const toggleExpand = (dirPath: string) => {
    if (expanded.has(dirPath)) {
      setExpanded((prev) => {
        const next = new Set(prev);
        next.delete(dirPath);
        return next;
      });
      return;
    }
    setExpanded((prev) => new Set(prev).add(dirPath));
    if (childrenByPath[dirPath]) return;
    setLoadingPaths((prev) => new Set(prev).add(dirPath));
    void api.dirs(dirPath).then(
      (result) => {
        setChildrenByPath((prev) => ({ ...prev, [dirPath]: result.entries }));
        setLoadingPaths((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      },
      (err: unknown) => {
        setLocalError(err instanceof Error ? err.message : String(err));
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
        setLoadingPaths((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      },
    );
  };

  // Build deduplicated searchable index from roots, git repos, current root entries, and expanded subtrees.
  const searchPool = useMemo<SearchCandidate[]>(() => {
    const byPath = new Map<string, SearchCandidate>();
    const roots = listing?.roots ?? [];
    const upsert = (candidate: SearchCandidate) => {
      const existing = byPath.get(candidate.path);
      if (!existing || (!existing.isGit && candidate.isGit)) {
        byPath.set(candidate.path, candidate);
      }
    };
    for (const root of roots) {
      const name = root.path.split("/").filter(Boolean).at(-1) ?? root.label;
      upsert({ path: root.path, name, label: root.label, isGit: false });
    }
    for (const repo of repos?.repos ?? []) {
      const name = repo.path.split("/").filter(Boolean).at(-1) ?? repo.label;
      upsert({ path: repo.path, name, label: repo.label, isGit: true });
    }
    for (const entries of Object.values(childrenByPath)) {
      for (const entry of entries) {
        upsert({
          path: entry.path,
          name: entry.name,
          label: displayFolderLabel(entry.path, roots),
          isGit: entry.isGit,
        });
      }
    }
    return [...byPath.values()];
  }, [childrenByPath, listing?.roots, repos?.repos]);

  const trimmedQuery = query.trim();
  const pathMode = isPathQuery(trimmedQuery);
  const searchResults = useMemo(() => {
    if (!trimmedQuery || pathMode) return [];
    return searchPool
      .map((candidate) => ({ candidate, score: scoreFolderMatch(candidate, trimmedQuery) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.candidate.label.length - b.candidate.label.length || a.candidate.label.localeCompare(b.candidate.label))
      .slice(0, 12)
      .map((item) => item.candidate);
  }, [pathMode, searchPool, trimmedQuery]);

  const clampedActiveIndex = searchResults.length === 0 ? 0 : Math.min(activeIndex, searchResults.length - 1);
  const busy = disabled || saving;
  const suggestion = suggestedDir ? normalizeInputPath(suggestedDir) : null;
  const showSuggestion = suggestion !== null && !dirs.includes(suggestion);
  const displayError = externalError ?? localError ?? loadError;
  const breadcrumbs = listing ? buildBreadcrumbs(listing.path, listing.roots) : [];
  const currentSelected = listing ? dirs.includes(listing.path) : false;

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
            {open ? "Done" : dirs.length > 0 ? "Folders…" : "Choose folder…"}
          </button>
        </div>
      </div>

      <ErrorNote error={displayError} />

      {open && (
        <div className="grid gap-2.5 rounded-[10px] border border-steel/45 bg-abyss/60 p-3">
          <div className="relative">
            <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-fog" />
            <input
              type="search"
              aria-label="Search repositories and folders or enter path"
              className="field pl-8 text-[13px]"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  if (query) setQuery("");
                  else setOpen(false);
                  return;
                }
                if (pathMode && e.key === "Enter") {
                  e.preventDefault();
                  addDir(trimmedQuery);
                  setQuery("");
                  return;
                }
                if (searchResults.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setActiveIndex((i) => Math.min(i + 1, searchResults.length - 1));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setActiveIndex((i) => Math.max(i - 1, 0));
                  } else if (e.key === "Enter") {
                    // Enter browses into the folder; Cmd/Ctrl+Enter allows it straight away.
                    e.preventDefault();
                    const picked = searchResults[clampedActiveIndex];
                    if (!picked) return;
                    if (e.metaKey || e.ctrlKey) {
                      toggleDir(picked.path);
                      setQuery("");
                      setActiveIndex(0);
                    } else {
                      openFolder(picked.path);
                    }
                  }
                }
              }}
              placeholder="Search repos & folders to open, or enter a path (~/… or /…)…"
              spellCheck={false}
              autoCapitalize="off"
              autoFocus={!compact}
              disabled={busy}
            />
          </div>

          {pathMode ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-steel/30 bg-inkwell/60 px-3 py-2">
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-bone" title={trimmedQuery}>
                {trimmedQuery}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  className="btn btn-ghost btn-sm"
                  onClick={() => openFolder(trimmedQuery)}
                >
                  Open in tree
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    addDir(trimmedQuery);
                    setQuery("");
                  }}
                >
                  <Plus aria-hidden className="size-3.5" />
                  Allow path
                </button>
              </div>
            </div>
          ) : trimmedQuery ? (
            searchResults.length === 0 ? (
              <p className="px-2 py-2.5 text-[13px] text-fog">
                No matching folders. Enter a full path (e.g. <span className="font-mono">~/…</span>) to add or open it directly.
              </p>
            ) : (
              <ul className="grid max-h-64 gap-1 overflow-y-auto pr-0.5" aria-label="Search results">
                {searchResults.map((item, idx) => {
                  const selected = dirs.includes(item.path);
                  const highlighted = idx === clampedActiveIndex;
                  return (
                    <li
                      key={item.path}
                      onMouseEnter={() => setActiveIndex(idx)}
                      className={`flex items-center gap-1 rounded-[8px] pr-1 transition-colors duration-150 ${
                        highlighted ? "bg-channel text-bone" : selected ? "bg-channel/70 text-bone" : "text-bone hover:bg-channel/50"
                      }`}
                    >
                      <button
                        type="button"
                        title={`Open ${item.path}`}
                        onClick={() => openFolder(item.path)}
                        className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left"
                      >
                        {item.isGit ? (
                          <FolderGit2 aria-hidden className="size-4 shrink-0 text-amber" />
                        ) : (
                          <Folder aria-hidden className="size-4 shrink-0 text-fog" />
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-semibold">{item.name}</span>
                          <span className="block truncate font-mono text-[11.5px] text-fog">{item.path}</span>
                        </span>
                        <ChevronRight aria-hidden className="size-3.5 shrink-0 text-fog" />
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        aria-pressed={selected}
                        aria-label={`${selected ? "Remove" : "Allow"} ${item.name}`}
                        title={selected ? `Remove access to ${item.path}` : `Allow ${item.path}`}
                        onClick={() => {
                          toggleDir(item.path);
                          setQuery("");
                          setActiveIndex(0);
                        }}
                        className="inline-flex size-8 shrink-0 items-center justify-center rounded-[6px] text-fog transition-colors hover:bg-abyss/60 hover:text-bone disabled:opacity-40"
                      >
                        {selected ? <Check aria-hidden className="size-4 text-amber" /> : <Plus aria-hidden className="size-4" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )
          ) : (
            <div className="grid gap-2">
              {listing && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <nav aria-label="Folder breadcrumbs" className="flex min-w-0 flex-wrap items-center gap-1 text-[12px]">
                    {breadcrumbs.map((crumb, idx) => (
                      <span key={crumb.path} className="inline-flex items-center gap-1">
                        {idx > 0 && <span className="text-fog/60">/</span>}
                        <button
                          type="button"
                          onClick={() => setRootPath(crumb.path)}
                          className={`rounded px-1.5 py-0.5 font-mono transition-colors ${
                            idx === breadcrumbs.length - 1 ? "font-semibold text-bone" : "text-fog hover:bg-channel hover:text-bone"
                          }`}
                        >
                          {crumb.label}
                        </button>
                      </span>
                    ))}
                  </nav>
                  <div className="ml-auto flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={currentSelected}
                      onClick={() => toggleDir(listing.path)}
                      className={currentSelected ? "btn btn-primary btn-sm" : "btn btn-ghost btn-sm"}
                    >
                      {currentSelected ? <Check aria-hidden className="size-3.5" /> : <Plus aria-hidden className="size-3.5" />}
                      {currentSelected ? "Allowed" : "Allow this folder"}
                    </button>
                    {dirs.length > 0 && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => commit([])}
                        className="text-[12px] font-semibold text-fog hover:text-bone disabled:opacity-40"
                      >
                        Clear all
                      </button>
                    )}
                  </div>
                </div>
              )}

              {loadingRoot && !listing ? (
                <p className="px-2 py-3 text-[13px] text-fog">Loading folders…</p>
              ) : listing && listing.entries.length === 0 ? (
                <p className="px-2 py-3 text-[13px] text-fog">No subfolders here.</p>
              ) : listing ? (
                <div className="max-h-72 overflow-y-auto pr-0.5" aria-label="Folder tree">
                  <TreeRows
                    entries={listing.entries}
                    depth={0}
                    dirs={dirs}
                    busy={busy}
                    expanded={expanded}
                    loadingPaths={loadingPaths}
                    childrenByPath={childrenByPath}
                    onToggleExpand={toggleExpand}
                    onToggleDir={toggleDir}
                  />
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
