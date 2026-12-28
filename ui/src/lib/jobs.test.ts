import type { Job, Run } from "@/lib/api";
import { buildAiOrganizePrompt, compareJobs, filterJobs, groupJobsByFolder } from "./jobs";

test("organizing a large selection identifies every job, not just the first forty", () => {
  const selectedJobs = Array.from({ length: 55 }, (_, i) => ({ id: i + 1, name: "Nightly" }));
  const prompt = buildAiOrganizePrompt({ scope: "selected", selectedJobs });
  expect(prompt.match(/#\d+/g)).toEqual(selectedJobs.map(job => `#${job.id}`));
});

const makeRun = (overrides: Partial<Run>): Run => ({
  id: 10,
  jobId: 1,
  trigger: "schedule",
  status: "succeeded",
  agent: "pi",
  payload: null,
  attempt: 1,
  retryOf: null,
  notBefore: null,
  followUpOf: null,
  instructions: null,
  mode: "change",
  itemId: 10,
  sessionId: null,
  repliedAt: null,
  closedAt: null,
  branch: null,
  worktree: null,
  baseCommit: null,
  headCommit: null,
  commits: null,
  exitCode: 0,
  checkStatus: null,
  pushedTo: null,
  stillToShip: null,
  error: null,
  createdAt: "2026-12-10T10:00:00.000Z",
  startedAt: "2026-12-10T10:00:01.000Z",
  finishedAt: "2026-12-10T10:01:00.000Z",
  ...overrides,
});

const makeJob = (overrides: Partial<Job>): Job => ({
  id: 1,
  name: "Job",
  folder: null,
  kind: "agent",
  repoPath: "/Users/me/local_code/app",
  baseRef: "main",
  prompt: "Do work",
  command: null,
  agent: null,
  schedule: "0 3 * * *",
  webhookToken: null,
  timeoutMinutes: 30,
  checkCommand: null,
  pushBranch: false,
  catchUp: true,
  retries: 2,
  watchCommand: null,
  approveRuns: false,
  proposeBeforeApproval: false,
  releaseInstructions: null,
  verifyCommand: null,
  autoRelease: false,
  enabled: true,
  lastFiredAt: null,
  watchCheckedAt: null,
  watchError: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  effectiveAgent: "pi",
  nextRunAt: null,
  lastRun: null,
  webhookPath: "/api/hooks/1",
  ...overrides,
});

test("filterJobs filters by query tokens, status, and kind", () => {
  const jobs = [
    makeJob({ id: 1, name: "DB backup", folder: "Backups", kind: "command", repoPath: "/backups/db", command: "pg_dump", prompt: "" }),
    makeJob({ id: 2, name: "Support triage", folder: "Support", kind: "agent", watchError: "timeout" }),
    makeJob({ id: 3, name: "Mac release", folder: "Releases", kind: "command", enabled: false, command: "ship.sh", prompt: "" }),
    makeJob({ id: 4, name: "Nightly sync", folder: "Finance", kind: "agent", lastRun: makeRun({ status: "running" }) }),
  ];

  expect(filterJobs(jobs, { query: "backup pg_dump", status: "all", kind: "all" }).map((j) => j.id)).toEqual([1]);
  expect(filterJobs(jobs, { query: "", status: "paused", kind: "all" }).map((j) => j.id)).toEqual([3]);
  expect(filterJobs(jobs, { query: "", status: "enabled", kind: "command" }).map((j) => j.id)).toEqual([1]);
  expect(filterJobs(jobs, { query: "", status: "attention", kind: "all" }).map((j) => j.id)).toEqual([2]);
  expect(filterJobs(jobs, { query: "", status: "active", kind: "all" }).map((j) => j.id)).toEqual([4]);
});

test("compareJobs orders by name, attention, last run, next run, and updated time", () => {
  const healthy = makeJob({
    id: 1,
    name: "Alpha",
    nextRunAt: "2026-12-11T15:00:00.000Z",
    updatedAt: "2026-12-05T00:00:00.000Z",
    lastRun: makeRun({ createdAt: "2026-12-11T08:00:00.000Z", status: "succeeded" }),
  });
  const failing = makeJob({
    id: 2,
    name: "Zulu",
    nextRunAt: "2026-12-11T13:00:00.000Z",
    updatedAt: "2026-12-11T10:00:00.000Z",
    lastRun: makeRun({ createdAt: "2026-12-11T11:00:00.000Z", status: "failed" }),
  });
  const paused = makeJob({
    id: 3,
    name: "Beta",
    enabled: false,
    nextRunAt: null,
    updatedAt: "2026-12-09T00:00:00.000Z",
    lastRun: null,
  });

  const list = [healthy, failing, paused];
  expect([...list].sort((a, b) => compareJobs(a, b, "name")).map((j) => j.name)).toEqual(["Alpha", "Beta", "Zulu"]);
  expect([...list].sort((a, b) => compareJobs(a, b, "name_desc")).map((j) => j.name)).toEqual(["Zulu", "Beta", "Alpha"]);
  expect([...list].sort((a, b) => compareJobs(a, b, "attention")).map((j) => j.name)).toEqual(["Zulu", "Alpha", "Beta"]);
  expect([...list].sort((a, b) => compareJobs(a, b, "last_run")).map((j) => j.name)).toEqual(["Zulu", "Alpha", "Beta"]);
  expect([...list].sort((a, b) => compareJobs(a, b, "next_run")).map((j) => j.name)).toEqual(["Zulu", "Alpha", "Beta"]);
  expect([...list].sort((a, b) => compareJobs(a, b, "updated")).map((j) => j.name)).toEqual(["Zulu", "Beta", "Alpha"]);
});

test("groupJobsByFolder orders both folder sections and jobs inside them according to sort", () => {
  const jobs = [
    makeJob({ id: 1, name: "A backup", folder: "Backups", lastRun: makeRun({ status: "succeeded", createdAt: "2026-12-10T01:00:00.000Z" }) }),
    makeJob({ id: 2, name: "Z triage", folder: "Support", watchError: "boom", lastRun: makeRun({ status: "succeeded", createdAt: "2026-12-11T09:00:00.000Z" }) }),
    makeJob({ id: 3, name: "Loose job", folder: null }),
  ];

  const byName = groupJobsByFolder(jobs, "name");
  expect(byName.groups.map((g) => g.name)).toEqual(["Backups", "Support", null]);

  const byAttention = groupJobsByFolder(jobs, "attention");
  expect(byAttention.groups.map((g) => g.name)).toEqual(["Support", "Backups", null]);

  const byLastRun = groupJobsByFolder(jobs, "last_run");
  expect(byLastRun.groups.map((g) => g.name)).toEqual(["Support", "Backups", null]);
});
