import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { HttpError } from "./http.ts";

const MiB = 1024 * 1024;
const types: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8",
};
const statuses = ["passed", "failed", "partial", "blocked", "skipped", "untested", "unsupported", "physical", "na"] as const;

export interface Coverage {
  feature: string;
  screen: string;
  action: string;
  plane: string;
  role: string;
  scenario: string;
  status: (typeof statuses)[number];
  reason: string;
  evidence: string[];
}

export interface Manifest {
  title: string;
  outcome: string;
  report: string;
  artifacts: string[];
  findings: { key: string; title: string; detail: string; evidence: string[] }[];
  verified: string[];
  coverage: Coverage[];
}

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new HttpError(400, `Invalid report: ${field}`);
}

function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), "expected an object");
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, limit = 2000, allowEmpty = false): string {
  check(typeof value === "string" && value.length <= limit && (allowEmpty || value.trim()) &&
    !value.includes("\0") && value.isWellFormed(), field);
  return value;
}

function array(value: unknown, field: string, limit: number): unknown[] {
  check(Array.isArray(value) && value.length <= limit, `${field} (maximum ${limit})`);
  return value;
}

function key(value: unknown): string {
  const k = text(value, "finding key", 200);
  check(/^[A-Za-z0-9._:/-]+$/.test(k), "finding key");
  return k;
}

function filename(value: unknown): string {
  const name = text(value, "file name", 1024);
  const parts = name.split("/");
  check(!/[\\:\x00-\x1f\x7f]/.test(name) && parts.length <= 64 &&
    parts.every((p) => p && p !== "." && p !== "..") && types[path.extname(name).toLowerCase()], "file path or extension");
  return name;
}

function unique(values: string[], field: string): string[] {
  check(new Set(values).size === values.length, `duplicate ${field}`);
  return values;
}

function parse(data: Buffer): Manifest {
  const m = record(json(data));
  check(m.schemaVersion === 1, "schemaVersion");
  const title = text(m.title, "title");
  const outcome = text(m.outcome, "outcome");
  check(["passed", "issues", "incomplete"].includes(outcome), "outcome");
  const report = filename(m.report);
  check(/\.md$/i.test(report), "expected Markdown report");
  const artifacts = unique(array(m.artifacts, "artifacts", 2000).map(filename), "artifact");
  const allowed = new Set(artifacts);
  check(!allowed.has(report) && !allowed.has("manifest.json"), "reserved artifact");
  function evidence(value: unknown) {
    return unique(array(value, "evidence", artifacts.length).map((v) => {
      check(typeof v === "string" && allowed.has(v), "evidence must name an artifact");
      return v;
    }), "evidence");
  }
  const findings = array(m.findings, "findings", 200).map((v) => {
    const f = record(v);
    return { key: key(f.key), title: text(f.title, "finding title"), detail: text(f.detail, "detail", 64_000, true), evidence: evidence(f.evidence) };
  });
  const verified = array(m.verified, "verified", 2000).map(key);
  unique([...findings.map((f) => f.key), ...verified], "or conflicting finding key");
  const coverage = array(m.coverage === undefined ? [] : m.coverage, "coverage", 5000).map((v) => {
    const c = record(v);
    const status = statuses.find((s) => s === c.status);
    check(status, "coverage status");
    const field = (k: string) => text(c[k], `coverage ${k}`, 2000, true);
    return {
      feature: field("feature"), screen: field("screen"), action: field("action"), plane: field("plane"),
      role: field("role"), scenario: field("scenario"), status, reason: field("reason"), evidence: evidence(c.evidence),
    };
  });
  return { title, outcome, report, artifacts, findings, verified, coverage };
}

function utf8(data: Buffer): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data); }
  catch { throw new HttpError(400, "Invalid report: expected UTF-8"); }
}

function json(data: Buffer): unknown {
  try { return JSON.parse(utf8(data)); }
  catch { throw new HttpError(400, "Invalid report JSON"); }
}

function validateContent(name: string, data: Buffer): string {
  const type = types[path.extname(name).toLowerCase()]!;
  switch (type) {
    case "image/png": check(data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")), "PNG signature"); break;
    case "image/jpeg": check(data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")), "JPEG signature"); break;
    case "image/webp": check(data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP", "WebP signature"); break;
    case "application/json": json(data); break;
    default: check(!utf8(data).includes("\0"), "binary content in text file");
  }
  return type;
}

/** Never use stat + readFile: the producer can replace or grow a file, or leave a FIFO. */
function boundedRead(root: string, name: string, limit: number, seen?: Set<string>): Buffer {
  const parts = name.split("/");
  const file = path.join(root, name);
  const inspect = () => {
    let dir = root;
    check(lstatSync(dir).isDirectory(), "unsafe root directory");
    for (const p of parts.slice(0, -1)) {
      dir = path.join(dir, p);
      check(lstatSync(dir).isDirectory(), "unsafe parent directory");
    }
    const info = lstatSync(file, { bigint: true });
    check(info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid!()), "expected a regular file without links");
    check(info.size <= limit, "file exceeds size limit");
    return info;
  };
  const before = inspect();
  const id = `${before.dev}:${before.ino}`;
  check(!seen?.has(id), "file listed more than once");
  seen?.add(id);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    const same = (s: typeof info) => s.dev === before.dev && s.ino === before.ino && s.size === before.size &&
      s.ctimeNs === before.ctimeNs && s.nlink === 1n && s.isFile();
    check(same(info) && same(inspect()), "file changed during publication");
    const data = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < data.length;) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      check(n > 0, "truncated file");
      offset += n;
    }
    check(same(fstatSync(fd, { bigint: true })), "file changed during read");
    return data;
  } finally { closeSync(fd); }
}

// The server owns stateDir/workspace-reports/<jobId>/. Never use producer paths there.
function directory(parent: string, child: string, create: boolean): string {
  const dir = path.join(parent, child);
  if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
  const info = lstatSync(dir);
  check(info.isDirectory() && !(info.mode & 0o077) && info.uid === process.getuid!(), "unsafe report storage");
  return dir;
}

function jobDirectory(stateDir: string, jobId: number, create: boolean): string {
  check(Number.isSafeInteger(jobId) && jobId > 0, "job id");
  return directory(directory(stateDir, "workspace-reports", create), String(jobId), create);
}

export function reportDirectory(stateDir: string, jobId: number, folder: string): string {
  check(/^\d+-[a-zA-Z0-9]+$/.test(folder), "report folder");
  return directory(jobDirectory(stateDir, jobId, false), folder, false);
}

interface PublishedFile { name: string; ordinal: number; bytes: number; type: string; digest: string }
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Publish a private snapshot by committing its index in SQLite only after all copies succeed. */
export function snapshot(stateDir: string, jobId: number, runId: number, root: string,
  commit: (manifest: Manifest, folder: string, files: PublishedFile[]) => void): void {
  // A producer could also swap the staging parent. Check components from the trusted
  // state root when staging there; an external import supplies its own trusted root.
  const rel = path.relative(stateDir, root);
  const inside = rel !== ".." && !rel.startsWith("../");
  const base = inside ? stateDir : root;
  const staged = (name: string) => inside ? path.join(rel, name) : name;
  const info = lstatSync(root, { throwIfNoEntry: false });
  if (!info) return;
  check(info.isDirectory(), "unsafe staging directory");
  if (!lstatSync(path.join(root, "manifest.json"), { throwIfNoEntry: false })) return;
  const seen = new Set<string>();
  const read = (name: string, limit: number) => {
    try { return boundedRead(base, staged(name), limit, seen); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, "Invalid report: a listed file is missing or unreadable");
    }
  };
  const raw = read("manifest.json", 8 * MiB);
  const manifest = parse(raw);
  const dir = mkdtempSync(path.join(jobDirectory(stateDir, jobId, true), `${runId}-`));
  try {
    let remaining = 250 * MiB - raw.length;
    const files = [manifest.report, ...manifest.artifacts].map((name, ordinal) => {
      const data = read(name, Math.min(remaining, (/\.md$/i.test(name) ? 1 : 20) * MiB));
      remaining -= data.length;
      const type = validateContent(name, data);
      writeFileSync(path.join(dir, String(ordinal)), data, { flag: "wx", mode: 0o400 });
      return { name, ordinal, bytes: data.length, type, digest: digest(data) };
    });
    commit(manifest, path.basename(dir), files);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export function readPublished(stateDir: string, jobId: number, file: { folder: string; ordinal: number; bytes: number; digest: string }): Buffer {
  try {
    const dir = reportDirectory(stateDir, jobId, file.folder);
    const data = boundedRead(dir, String(file.ordinal), Math.min(file.bytes, (file.ordinal ? 20 : 1) * MiB));
    if (digest(data) === file.digest) return data;
  } catch { /* Missing or replaced files are never served. */ }
  throw new HttpError(404, "Report file unavailable");
}
