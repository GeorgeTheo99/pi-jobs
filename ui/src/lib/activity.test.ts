import { currentStatus, evidence, parallelWork } from "./activity";
import type { ItemData, Job, Run } from "./api";
import { itemRun, toItem } from "./items";

const run = (id: number, itemId = 10, mode = "change", status = "succeeded") => ({ id, itemId, jobId: 2, mode, status } as Run);
const done = run(11);
const pending: ItemData = {
  id: 10, jobId: 2, runs: [run(10), done], state: "review", verdict: "fixed", latestWorkId: 11,
  replied: false, canRelease: true, withChangesId: 11,
};

test("a superseded approval notification points to the actual release, not a proposal or a claim of verification", () => {
  const release = run(12, 10, "release", "running");
  const rows: ItemData[] = [{ ...pending, state: "running", runs: [...pending.runs, release, run(13, 10, "propose")], latestWorkId: 12 }];
  const source = { role: "notification", relatedRun: 11, text: "Please approve." };
  expect(currentStatus(source, [pending])).toBeNull();
  expect(currentStatus(source, rows)).toEqual({ to: "/runs/12", label: "Releasing" });
  const old = { role: "notification", text: "Please release item 10 / run 11." };
  expect(currentStatus(old, rows)).toEqual({ to: "/runs/12", label: "Releasing" });
  expect(currentStatus({ ...old, text: "item 99 / run 11" }, rows)).toBeNull();
  expect(currentStatus({ ...old, text: "item 10 / run 11 and item 20" }, rows)).toBeNull();
  expect(currentStatus({ ...old, text: "run 11" }, rows)).toBeNull();
  expect(currentStatus({ ...source, role: "user" }, rows)).toBeNull();
  expect(currentStatus(source, [{ ...rows[0], state: "partial", runs: [done, { ...release, status: "succeeded" }] }])?.label).toBe("Partly released");
});

test("other work is a comparison cue, never proof of replacement or a reason to hide a decision", () => {
  const jobs = new Map([[2, { repoPath: "/shop/" } as Job], [3, { repoPath: "/shop" } as Job], [4, { repoPath: "/elsewhere" } as Job]]);
  const candidate = toItem({ ...pending, runs: [{ ...done, headCommit: "a7b91fbeebb9" }] });
  const active = (id: number, jobId: number, instructions: string): ItemData => ({ ...pending, id, jobId, state: "running",
    runs: [{ ...run(id, id, "change", "queued"), jobId, instructions }, run(id + 1, id, "propose")] });
  const others = [active(15, 2, "For item 100"), active(20, 3, "Integrate a7b91fbe"), active(30, 4, "For item 10")];
  expect(parallelWork(candidate, others, jobs).map(({ run, references }) => [run.id, references])).toEqual([[20, true], [15, false]]);
  expect(candidate.state).toBe("review");
  expect(itemRun(toItem(others[0])).id).toBe(15);
});

test("a closed branch or a manual release mark is never labeled verified", () => {
  const item = toItem(pending);
  expect(evidence({ ...item, state: "closed", latestWork: { ...done, closedAt: "today" } })).toBe("Closed without merging");
  const release: Run = { ...done, mode: "release", phases: [{ name: "verify", status: "succeeded" }] as Run["phases"] };
  expect(evidence({ ...item, state: "released", latestWork: release })).toBe("Verification not recorded");
  expect(evidence({ ...item, state: "released", latestWork: { ...release, releaseEvidence: "manual" } })).toBe("Marked released by owner");
  expect(evidence({ ...item, state: "released", latestWork: { ...release, releaseEvidence: "base" } })).toContain("No verification");
  expect(evidence({ ...item, state: "released", latestWork: { ...release, releaseEvidence: "verified" } })).toBe("Release verified");
  expect(evidence({ ...item, state: "released", latestWork: {
    ...release, releaseEvidence: "verified", verifiedByRunId: 86,
  } })).toBe("Verified after run #86");
});
