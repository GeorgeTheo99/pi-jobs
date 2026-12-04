import { ArrowUp, Check, ChevronRight, Folder, FolderGit2, FolderOpen, Search, X } from "lucide-react";
import { useEffect, useState } from "react";
import { ErrorNote } from "@/components/ui";
import { api, type DirectoryListing, type RepoList } from "@/lib/api";

interface PathPickerProps {
  id: string;
  "aria-invalid": boolean;
  "aria-describedby"?: string;
  mode: "repo" | "directory";
  /** Which picker tab opens first; defaults to "repos" for repo mode and "browse" for directory mode. */
  defaultTab?: "repos" | "browse";
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
}

/**
 * Path input with a built-in server repository & folder picker so the owner can choose a local git
 * repo or directory without typing full paths from memory.
 */
export function PathPicker({ mode, defaultTab, value, placeholder, onChange, ...inputProps }: PathPickerProps) {
  const initialTab = defaultTab ?? (mode === "repo" ? "repos" : "browse");
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"repos" | "browse">(initialTab);
  const [filter, setFilter] = useState("");
  const [repos, setRepos] = useState<RepoList | null>(null);
  const [reposError, setReposError] = useState<string | null>(null);
  const [browsePath, setBrowsePath] = useState<string | undefined>(undefined);
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [dirError, setDirError] = useState<string | null>(null);
  const [loadingDir, setLoadingDir] = useState(false);

  const toggle = () => {
    setOpen((wasOpen) => {
      if (wasOpen) return false;
      setTab(initialTab);
      setFilter("");
      setBrowsePath(value.trim() || undefined);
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
        // If the typed path doesn't exist yet, fall back to the default root directory.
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

  const choose = (selected: string) => {
    onChange(selected);
    setOpen(false);
  };

  const query = filter.trim().toLowerCase();
  const filteredRepos = (repos?.repos ?? []).filter(
    (repo) => !query || repo.label.toLowerCase().includes(query) || repo.path.toLowerCase().includes(query),
  );

  return (
    <div className="grid gap-2">
      <div className="flex gap-2">
        <input
          {...inputProps}
          className="field min-w-0 flex-1 font-mono text-[13px]"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          spellCheck={false}
          autoCapitalize="off"
        />
        <button type="button" className="btn btn-ghost shrink-0" aria-expanded={open} onClick={toggle}>
          {open ? <X aria-hidden className="size-3.5" /> : <FolderOpen aria-hidden className="size-3.5" />}
          {open ? "Close" : "Choose…"}
        </button>
      </div>

      {open && (
        <div className="grid gap-3 rounded-[12px] border border-steel/45 bg-inkwell/70 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div role="tablist" aria-label="Choose path" className="segmented">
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
                  setBrowsePath(value.trim() || undefined);
                  setTab("browse");
                }}
              >
                Browse folders
              </button>
            </div>
            {tab === "repos" && repos && (
              <span className="text-[12px] text-fog">
                {filteredRepos.length} repo{filteredRepos.length === 1 ? "" : "s"}
              </span>
            )}
          </div>

          {tab === "repos" ? (
            <div className="grid gap-2">
              <div className="relative">
                <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-fog" />
                <input
                  type="search"
                  aria-label="Filter repositories"
                  className="field pl-8 text-[13px]"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Filter repositories…"
                  autoFocus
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
                <ul className="grid max-h-60 gap-1 overflow-y-auto pr-0.5">
                  {filteredRepos.map((repo) => {
                    const selected = value.trim() === repo.path;
                    return (
                      <li key={repo.path}>
                        <button
                          type="button"
                          onClick={() => choose(repo.path)}
                          className={`flex w-full items-center gap-2.5 rounded-[8px] px-2.5 py-2 text-left transition-colors duration-150 ${
                            selected ? "bg-channel text-bone" : "hover:bg-channel/60 text-bone"
                          }`}
                        >
                          <FolderGit2 aria-hidden className="size-4 shrink-0 text-amber" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-semibold">{repo.label}</span>
                            <span className="block truncate font-mono text-[11.5px] text-fog">{repo.path}</span>
                          </span>
                          {selected && <Check aria-hidden className="size-4 shrink-0 text-amber" />}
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
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-steel/30 bg-abyss/60 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-[12px] text-bone" title={listing.path}>
                      {listing.path}
                    </div>
                    {mode === "repo" && !listing.isGit && (
                      <div className="text-[11.5px] text-fog">Not a git repo — open a subfolder marked git.</div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm shrink-0"
                    disabled={mode === "repo" && !listing.isGit}
                    onClick={() => choose(listing.path)}
                  >
                    <Check aria-hidden className="size-3.5" />
                    {mode === "repo" ? "Use this repo" : "Use this folder"}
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
                  <ul className="grid max-h-60 gap-1 overflow-y-auto pr-0.5">
                    {listing.entries.map((entry) => {
                      const canSelect = mode === "directory" || entry.isGit;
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
                          {canSelect && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm mr-1.5 shrink-0"
                              onClick={() => choose(entry.path)}
                            >
                              Select
                            </button>
                          )}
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
    </div>
  );
}
