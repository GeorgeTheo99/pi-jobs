/** Read-only weekly command. Scopes are explicit, never inferred from a directory listing.
 * The shared reviewer inspects Markdown; only counts leave this process. */
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { privateDir } from "./workspace.ts";

const { values } = parseArgs({ options: {
  reviewer: { type: "string" },
  job: { type: "string", multiple: true },
  project: { type: "string", multiple: true },
} });

const jobs = [...new Set(values.job ?? [])];
const projects = [...new Set(values.project ?? [])];
const reviewer = values.reviewer ?? "pi-memory-review";
const { stateDir } = loadConfig();
if (!jobs.length && !projects.length) {
  console.error("Select at least one --job ID or --project /absolute/memory.md");
  process.exit(2);
}
const totals = { inspected: 0, empty: 0, approachingLimit: 0, nearLimit: 0, staleSections: 0, duplicates: 0, blocked: 0 };
function inspect(file: string, scope: string) {
  if (!lstatSync(file, { throwIfNoEntry: false })) { totals.empty++; return; }
  const info = JSON.parse(execFileSync(reviewer, [file, "--json"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000, maxBuffer: 2_000_000,
  }));
  const ratio = info.chars / info.limit;
  const stale = info.sections.filter((section: {ageDays: number | null; protected: boolean}) =>
    !section.protected && section.ageDays !== null && section.ageDays >= 90).length;
  const blocked = info.possibleSecret || info.unclosedFence;
  totals.inspected++;
  if (ratio >= 0.9) totals.nearLimit++;
  else if (ratio >= 0.75) totals.approachingLimit++;
  totals.staleSections += stale;
  totals.duplicates += info.duplicates.length;
  if (blocked) totals.blocked++;
  if (blocked || ratio >= 0.75 || stale || info.duplicates.length) {
    console.log(JSON.stringify({ scope, percent: Math.round(ratio * 100), stale, duplicates: info.duplicates.length, blocked }));
  }
}
try {
  for (const id of jobs) {
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error();
    inspect(path.join(privateDir(stateDir, ["workspaces", id], false), "memory.md"), "job:" + id);
  }
  for (const [index, file] of projects.entries()) {
    if (!path.isAbsolute(file) || !file.endsWith(".md")) throw new Error();
    inspect(file, "project:" + (index + 1));
  }
  console.log(JSON.stringify(totals));
} catch {
  console.error("Memory inspection failed. Check the scope, private file permissions and reviewer installation.");
  process.exitCode = 1;
}
