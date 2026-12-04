import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** Hosting services whose paths never name a directory on this server. */
const PUBLIC_FORGES = new Set(["github.com", "gitlab.com", "bitbucket.org", "codeberg.org", "git.sr.ht", "ssh.dev.azure.com"]);

export interface Checkout {
  path: string;
  remotes: string[];
}

export interface RepoOption {
  path: string;
  /** Display label relative to its root (e.g. "model-gateway" or "LanguageLearning/GreekFlow"). */
  label: string;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  isGit: boolean;
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  isGit: boolean;
  roots: { label: string; path: string }[];
  entries: DirectoryEntry[];
}

export type Resolution =
  | { status: "found"; path: string }
  | { status: "none" }
  | { status: "ambiguous"; candidates: string[] };

/**
 * Keys that identify a git remote URL independently of its spelling, so a checkout on another
 * machine can be matched to one here. Lowercased, without `.git`.
 *
 * - Network URLs (`https://`, `ssh://`, `user@host:path`) give `host/path` on both sides.
 * - A server checkout whose remote is a local path (`/…`, `~/…`, `file://…`) gives
 *   `path:/absolute/path` on this machine.
 * - A caller's SSH remote also gives `path:…`, resolving a home-relative path against this
 *   machine's home: SSH remotes are assumed to name a path on the server. The caller's own local
 *   paths name its disk, not the server's, so they give no keys.
 *
 * Path keys are one-sided (caller SSH path vs. server local path), so two SSH remotes on
 * different hosts never match each other through their paths.
 */
export function remoteKeys(url: string, side: "caller" | "server", home = os.homedir()): string[] {
  const clean = (value: string) =>
    value
      .trim()
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .toLowerCase();
  const local = (value: string) => `path:${clean(path.resolve(home, value.replace(/^~(?=$|\/)/, home)))}`;
  const trimmed = url.trim();
  if (!trimmed) return [];

  const localPath =
    trimmed.startsWith("/") || trimmed.startsWith("~")
      ? trimmed
      : trimmed.startsWith("file://")
        ? decodeURIComponent(trimmed.slice("file://".length))
        : null;
  if (localPath !== null) return side === "server" ? [local(localPath)] : [];

  // scp-like syntax: [user@]host:path (no scheme, a colon before the first slash).
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/\/)(.*)$/.exec(trimmed);
  if (scp && !trimmed.includes("://")) {
    const [, host, rest] = scp as unknown as [string, string, string];
    const network = clean(`${host}/${rest.replace(/^\/+/, "")}`);
    return side === "caller" && !PUBLIC_FORGES.has(host.toLowerCase()) ? [network, local(rest)] : [network];
  }

  const parsed = URL.parse(trimmed);
  if (!parsed?.hostname) return [];
  const urlPath = decodeURIComponent(parsed.pathname);
  const keys = [clean(`${parsed.hostname}/${urlPath.replace(/^\/+/, "")}`)];
  // ssh://host/~/repo and ssh://host/abs/path both name a path on that host.
  if (side === "caller" && parsed.protocol === "ssh:" && !PUBLIC_FORGES.has(parsed.hostname.toLowerCase())) {
    keys.push(local(urlPath.replace(/^\/~(?=\/|$)/, "~")));
  }
  return keys;
}

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "target", ".git"]);

async function hasGitDir(dir: string): Promise<boolean> {
  try {
    await stat(path.join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Git repositories under each root (up to `maxDepth` levels deep, so grouped folders like
 * `LanguageLearning/GreekFlow` are found), plus any extra paths already used by jobs.
 */
export async function listRepos(roots: string[], extraPaths: string[] = [], maxDepth = 2): Promise<RepoOption[]> {
  const seen = new Set<string>();
  const repos: RepoOption[] = [];

  const walk = async (root: string, dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (seen.has(full)) continue;
      if (await hasGitDir(full)) {
        seen.add(full);
        repos.push({ path: full, label: path.relative(root, full) || path.basename(full) });
      } else if (depth < maxDepth) {
        await walk(root, full, depth + 1);
      }
    }
  };

  for (const root of roots) {
    const resolved = path.resolve(root);
    await walk(resolved, resolved, 1);
  }

  for (const raw of extraPaths) {
    const resolved = path.resolve(raw);
    if (seen.has(resolved)) continue;
    if (await hasGitDir(resolved)) {
      seen.add(resolved);
      repos.push({ path: resolved, label: path.basename(resolved) || resolved });
    }
  }

  return repos.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
}

/** Subdirectories of `target` (defaulting to the first existing root or home), for the UI's folder browser. */
export async function listDirectory(target: string | null, roots: string[], home = os.homedir()): Promise<DirectoryListing> {
  const expand = (value: string) => path.resolve(home, value.replace(/^~(?=$|\/)/, home));
  const rootShortcuts: { label: string; path: string }[] = [];
  const seenRoots = new Set<string>();
  const addRoot = async (candidate: string, label?: string) => {
    const resolved = expand(candidate);
    if (seenRoots.has(resolved)) return;
    try {
      if ((await stat(resolved)).isDirectory()) {
        seenRoots.add(resolved);
        const display = label ?? (resolved === home ? "~" : resolved.startsWith(home + path.sep) ? `~/${resolved.slice(home.length + 1)}` : resolved);
        rootShortcuts.push({ label: display, path: resolved });
      }
    } catch {
      // Ignore missing root.
    }
  };
  for (const root of roots) await addRoot(root);
  await addRoot(home, "~");

  const resolvedTarget = target?.trim() ? expand(target.trim()) : (rootShortcuts[0]?.path ?? home);
  const info = await stat(resolvedTarget);
  if (!info.isDirectory()) throw Object.assign(new Error("Not a directory"), { code: "ENOTDIR" });

  const dirents = await readdir(resolvedTarget, { withFileTypes: true });
  const subdirs = dirents
    .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const entries: DirectoryEntry[] = [];
  for (const entry of subdirs) {
    const full = path.join(resolvedTarget, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        if (!(await stat(full)).isDirectory()) continue;
      } catch {
        continue;
      }
    }
    entries.push({ name: entry.name, path: full, isGit: await hasGitDir(full) });
  }

  const parentDir = path.dirname(resolvedTarget);
  return {
    path: resolvedTarget,
    parent: parentDir === resolvedTarget ? null : parentDir,
    isGit: await hasGitDir(resolvedTarget),
    roots: rootShortcuts,
    entries,
  };
}

/** Git checkouts directly under each root, with their remote URLs. */
export async function scanCheckouts(roots: string[]): Promise<Checkout[]> {
  const checkouts: Checkout[] = [];
  for (const root of roots) {
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch {
      continue;
    }
    for (const name of entries.sort()) {
      const dir = path.join(root, name);
      try {
        await stat(path.join(dir, ".git"));
        const { stdout } = await execFileP("git", ["-C", dir, "remote", "-v"]);
        const remotes = [...new Set(stdout.split("\n").map((line) => line.split(/\s+/)[1]).filter(Boolean))] as string[];
        checkouts.push({ path: dir, remotes });
      } catch {
        // Not a git checkout.
      }
    }
  }
  return checkouts;
}

/**
 * The checkout here that shares a remote with the caller's. `name`, the caller's checkout
 * directory name, breaks ties between several checkouts of one repo.
 */
export function resolveCheckout(checkouts: Checkout[], remotes: string[], name?: string): Resolution {
  const wanted = new Set(remotes.flatMap((url) => remoteKeys(url, "caller")));
  const matches = checkouts.filter((c) => c.remotes.some((url) => remoteKeys(url, "server").some((key) => wanted.has(key))));
  if (matches.length === 0) return { status: "none" };
  if (matches.length === 1) return { status: "found", path: matches[0]!.path };
  const named = matches.filter((c) => path.basename(c.path) === name);
  if (named.length === 1) return { status: "found", path: named[0]!.path };
  return { status: "ambiguous", candidates: matches.map((c) => c.path) };
}
