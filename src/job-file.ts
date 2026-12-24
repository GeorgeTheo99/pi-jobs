/** Portable input shared by the browser and CLI. Never trust apply flags from a file. */
export type JobDefinition = Record<string, unknown>;
export type JobOperation =
  | { action: "import"; jobs: JobDefinition[]; updateExisting: boolean }
  | { action: "edit"; jobIds: number[]; changes: JobDefinition }
  | { action: "run" | "archive" | "delete"; jobIds: number[] };

export const MAX_JOB_FILE = 8 * 1024 * 1024;

function object(value: unknown): value is JobDefinition {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export async function readJobFile(source: string, options: { updateExisting?: boolean; allowActions?: boolean } = {}): Promise<JobOperation> {
  if (new TextEncoder().encode(source).length > MAX_JOB_FILE) throw new Error("Use a file smaller than 8 MiB.");
  const { parse } = await import("yaml");
  let data: unknown;
  try {
    // YAML's core schema accepts JSON, rejects duplicate keys, and never executes custom tags.
    data = parse(source, { maxAliasCount: 0, prettyErrors: false, logLevel: "error", intAsBigInt: false });
  } catch {
    throw new Error("Invalid JSON or YAML. Check indentation, duplicate keys and aliases.");
  }
  if (Array.isArray(data)) data = { jobs: data };
  if (!object(data)) throw new Error("Expected a list of job definitions or a document with a jobs list.");
  if (data.schemaVersion !== undefined && data.schemaVersion !== 1) throw new Error("Unsupported jobs file version.");
  if ("revision" in data) throw new Error("Do not include a revision in the file. Review changes before applying.");
  const importing = data.action === undefined || data.action === "import";
  const allowed = importing ? ["action", "schemaVersion", "jobs", "updateExisting"]
    : ["action", "jobIds", ...(data.action === "edit" ? ["changes"] : [])];
  if (Object.keys(data).some((key) => !allowed.includes(key))) throw new Error("Unexpected top-level field in jobs file.");
  if (options.allowActions && !importing) {
    const { action, jobIds, changes } = data;
    if (!Array.isArray(jobIds) || !jobIds.length || !jobIds.every((id) => Number.isSafeInteger(id) && id > 0)) {
      throw new Error("Provide a list of positive jobIds.");
    }
    if (action === "edit" && object(changes)) return { action, jobIds, changes };
    if (action === "run" || action === "archive" || action === "delete") return { action, jobIds };
    throw new Error("Expected action edit (with changes), run, archive, delete or import.");
  }
  if (data.action !== undefined && data.action !== "import") throw new Error("Import accepts job definitions only.");
  if (!Array.isArray(data.jobs) || !data.jobs.length || !data.jobs.every(object)) {
    throw new Error("Provide a non-empty list of jobs. Each entry must be a job definition.");
  }
  return { action: "import", jobs: data.jobs, updateExisting: options.updateExisting === true };
}
