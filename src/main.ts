import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { createApp } from "./app.ts";
import { ChatRunner } from "./chat.ts";
import { alive } from "./update.ts";
import { loadConfig } from "./config.ts";
import { JobManager } from "./manager.ts";
import { Notifier, finishedNotification } from "./notify.ts";
import { summarizePayload, summaryHeadline } from "./report.ts";
import { Runner } from "./runner.ts";
import { Scheduler } from "./scheduler.ts";
import { RELEASE_MODES, Store } from "./store.ts";

const config = loadConfig();
mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
chmodSync(config.stateDir, 0o700);
// The LaunchAgent starts with Umask 077 so launchd opens server.log as 0600; restore 022 now so
// git worktrees, agents, builds and check commands run with standard file permissions.
process.umask(0o022);
const store = new Store(path.join(config.stateDir, "pi-jobs.db"));
const runner = new Runner({ store, stateDir: config.stateDir });
const notifier = new Notifier(store, config);
runner.on("finished", (run, { retrying }) => {
  const notification = finishedNotification(run, store.getJob(run.jobId), retrying, store.scheduleStreak(run));
  if (notification) void notifier.send(notification);
});
runner.on("awaiting", (runs) => {
  const job = store.getJob(runs[0]!.jobId);
  const first = runs[0]!;
  const proposal = store
    .itemRuns(first.itemId)
    .filter((r) => r.mode === "propose" && r.status === "succeeded" && r.summary)
    .at(-1);
  const headline = proposal ? summaryHeadline(proposal.summary) : null;
  void notifier.send(
    runs.length === 1
      ? {
          event: "approval",
          title: `New: ${summarizePayload(first.payload) ?? job?.name ?? `run #${first.id}`}`,
          message: headline ? headline : `${job?.name ?? "A job"} has a run waiting for your approval.`,
          path: `/runs/${first.id}`,
          jobId: first.jobId,
          runId: first.id,
        }
      : {
          event: "approval",
          title: `${runs.length} new: ${job?.name ?? "a job"}`,
          message: runs.map((run) => summarizePayload(run.payload) ?? `run #${run.id}`).join("; ").slice(0, 300),
          path: "/inbox",
          jobId: first.jobId,
        },
  );
});
runner.on("autoReleaseFailed", (run, error) => {
  void notifier.send({ event: "review", title: `Ready to review (not released automatically): ${store.getJob(run.jobId)?.name ?? `job #${run.jobId}`}`, message: error.slice(0, 300), path: `/runs/${run.id}`, jobId: run.jobId, runId: run.id });
});
// A failed release found to be out after all no longer waits for the owner: they hear that too.
runner.on("reverified", ({ run, settled, stillToShip }) => {
  if (!settled) return;
  const name = store.getJob(run.jobId)?.name ?? `job #${run.jobId}`;
  void notifier.send({
    event: "released",
    title: `${stillToShip.length > 0 ? "Partly released" : "Released"} after all: ${name}`,
    message: stillToShip.length > 0 ? `Run #${run.id} is out. Still to ship: ${stillToShip.join("; ")}`.slice(0, 300) : `Run #${run.id} had failed, but its result is out: it counts as released now.`,
    path: `/runs/${run.id}`,
    jobId: run.jobId,
    runId: run.id,
  });
});
runner.on("watchFailed", (job, error) => {
  void notifier.send({ event: "watch_failed", title: `Watch failing: ${job.name}`, message: error.slice(0, 300), path: `/jobs/${job.id}`, jobId: job.id });
});

const interrupted = store.failInterruptedRuns();
if (interrupted.length > 0) console.warn(`Marked ${interrupted.length} interrupted run(s) as failed`);
for (const run of interrupted) {
  const retrying = runner.retry(run) !== null;
  // A run cut off with no retry to come failed like any other: the owner hears of it.
  const notification = RELEASE_MODES.includes(run.mode) ? null : finishedNotification(run, store.getJob(run.jobId), retrying, store.scheduleStreak(run));
  if (notification) void notifier.send(notification);
}
// A release the stop cut off needs the owner: it may have gone out.
for (const run of interrupted.filter((r) => RELEASE_MODES.includes(r.mode))) {
  void notifier.send({ event: "release_failed", title: `Release interrupted: ${store.getJob(run.jobId)?.name ?? `job #${run.jobId}`}`, message: "The server stopped during the release. Check whether it went out before trying again.", path: `/runs/${run.id}`, jobId: run.jobId, runId: run.id });
}
runner.backfillSummaries();
const cutOff = store.failInterruptedTurns();
if (cutOff.length > 0) console.warn(`Marked ${cutOff.length} interrupted chat repl${cutOff.length === 1 ? "y" : "ies"} as failed`);

const fireSchedule = (jobId: number, missed: boolean, scheduledFor?: string | null, delayedReason?: string | null) => {
  const job = store.getJob(jobId);
  if (!job) return;
  try {
    const result = runner.fireSchedule(job, missed, scheduledFor ?? null, delayedReason ?? (missed ? "sleep" : null));
    if ("skipped" in result) console.log(`Skipped scheduled run of "${job.name}": ${result.skipped}`);
    else if ("watch" in result) {
      void result.watch.then(({ runs, error }) => {
        if (runs.length > 0) console.log(`Watch of "${job.name}" started run(s) ${runs.map((run) => `#${run.id}`).join(", ")}`);
        if (error) console.warn(`Watch of "${job.name}": ${error}`);
      });
    } else if (missed) console.log(`Caught up a missed scheduled run of "${job.name}" (run #${result.run.id})`);
  } catch (error) {
    console.error(`Scheduled run of "${job.name}" failed to queue:`, error);
  }
};
const scheduler = new Scheduler(fireSchedule);
// The updater requests a drain via private local state. Only acknowledge it
// between requests and after all work has finished. On startup, hold scheduled
// work until the new server has passed its health check or the updater exits.
const drainFile = path.join(config.stateDir, "update-drain.json");
function drainRequested() {
  if (!existsSync(drainFile)) return false;
  try {
    return alive(JSON.parse(readFileSync(drainFile, "utf8")).pid);
  } catch { return false; }
}

function startWork() {
  // Releases cut off by this stop, or a graceful one in the last day, may have gone out anyway.
  void runner.recheckInterruptedReleases(new Date(Date.now() - 24 * 60 * 60_000).toISOString()).catch((error) => {
    console.error("Could not recheck interrupted releases:", error);
  });
  for (const job of store.listJobs()) {
    scheduler.sync(job);
    const missedAt = scheduler.missedAt(job);
    if (missedAt) fireSchedule(job.id, true, missedAt, "server_down");
  }
  runner.pump();
}
runner.drained = drainRequested();
if (!runner.drained) startWork();
// Poll for due checks even if no browser is connected and no other job finishes.
const releaseTimer = setInterval(() => {
  if (runner.drained) return;
  void runner.reverifyDue().catch((error) => console.error("Could not check pending releases:", error));
}, 60_000);
releaseTimer.unref();

const chats = new ChatRunner({
  store,
  stateDir: config.stateDir,
  serverOrigin: `http://127.0.0.1:${config.port}`,
  nextRun: (jobId) => scheduler.nextRun(jobId),
  piModels: runner.piModels,
  repos: runner.repos,
});
const manager = new JobManager({ store, runner, repos: runner.repos, stateDir: config.stateDir, serverOrigin: `http://127.0.0.1:${config.port}` });
runner.reviewFix = (prompt, reviewer) => manager.reviewFix(prompt, reviewer);
manager.channels.seedReports();
manager.reportChanges();
runner.on("finished", (run, { retrying }) => {
  if (retrying) return;
  try { manager.channels.report(run); }
  catch { console.error("Could not post the agent's run report"); }
});
runner.on("settled", id => {
  try {
    const run = store.getRun(id);
    if (run && !runner.drained && !drainRequested()) manager.runFinished(run);
  } catch { console.error("Could not wake Main Chat for a finished run"); }
});
const handle = createApp({ config, store, runner, scheduler, chats, manager, notifier });
// The manager checks its persisted clock first. Defer new work while an updater waits to drain.
const checkManager = () => {
  if (!runner.drained && !drainRequested()) void manager.check().catch(() => console.error("Job Manager check failed"));
};
const managerTimer = setInterval(checkManager, 15_000);
managerTimer.unref();
let pendingWrites = 0;
const drainTimer = setInterval(() => {
  if (runner.drained) {
    if (!drainRequested()) {
      runner.drained = false;
      startWork();
      manager.assignments.pump();
    }
  } else if (!pendingWrites && drainRequested() && !runner.busyForUpdate() && !chats.busyForUpdate() && !manager.busyForUpdate()) {
    scheduler.stop();
    runner.drained = true;
  }
}, 500);
drainTimer.unref();
const server = createServer(async (req, res) => {
  const write = req.method !== "GET" && req.method !== "HEAD";
  if (write && runner.drained) {
    res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "5" });
    res.end(JSON.stringify({ error: "Server update in progress. Retry shortly." }));
    return;
  }
  if (write) pendingWrites++;
  try { await handle(req, res); } finally { if (write) pendingWrites--; }
});
server.listen(config.port, config.host, () => {
  console.log(`pi-jobs listening on http://${config.host}:${config.port} (state: ${config.stateDir})`);
  if (!runner.drained) manager.assignments.pump();
  checkManager();
});

const shutdown = async () => {
  clearInterval(managerTimer);
  clearInterval(releaseTimer);
  clearInterval(drainTimer);
  scheduler.stop();
  server.close();
  await Promise.all([runner.shutdown(), chats.shutdown(), manager.shutdown()]);
  store.close();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
