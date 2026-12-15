/** Offline operator command only. The weekly memory job never invokes retention. */
import { lstatSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { pruneReports } from "./workspace-reports.ts";

const { values } = parseArgs({ options: {
  state: { type: "string" }, "delete-expired-evidence": { type: "boolean" },
} });
if (!values.state || !path.isAbsolute(values.state) || process.env.PI_JOBS_RUN_ID || process.env.PI_JOBS_CHAT_ID) {
  console.error("Run outside a job: node src/report-retention.ts --state /explicit/state/directory [--delete-expired-evidence]");
  process.exit(2);
}
const file = path.join(values.state, "pi-jobs.db");
if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("Expected an existing pi-jobs database");
const dryRun = !values["delete-expired-evidence"];
// Never create or migrate a database as part of a preview.
const db = new DatabaseSync(file, { readOnly: dryRun });
const store = {
  db,
  transaction<T>(fn: () => T): T {
    db.exec(dryRun ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
};
try {
  if (store.db.prepare("SELECT 1 FROM runs WHERE status='running'").get()) throw new Error("Stop the runner before retention");
  console.log(JSON.stringify({ dryRun, ...pruneReports(store, values.state, new Date(), dryRun) }));
} finally {
  db.close();
}
