import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, renameSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { Run } from "../src/store.ts";
import {
  getReport, listFindings, listReports, pruneReports, publishReport, readArtifact, setDisposition,
} from "../src/workspace-reports.ts";
import { setup } from "./helpers.ts";

const key = "screen:orders/1.2_create-new";
const proof = "images/order.txt";
const finding = { key, title: "Order", detail: "Missing confirmation", evidence: [proof] };
const coverage = { feature: "orders", screen: "new", action: "create", plane: "web", role: "user", scenario: "submit",
  status: "failed", reason: "No confirmation", evidence: [proof] };
const manifest = { schemaVersion: 1, title: "QA", outcome: "issues", report: "report.md", artifacts: [proof, "metrics.json", "other.txt"],
  findings: [finding], verified: [], coverage: [coverage] };
const pass = { outcome: "passed", findings: [], verified: [key], coverage: [], artifacts: [] };

function fixture(t: TestContext) {
  const { root, store, jobInput, cleanup } = setup();
  t.after(cleanup);
  const state = path.join(root, "state");
  const output = mkdtempSync(path.join(state, "output-"));
  mkdirSync(path.join(output, "images"));
  const write = (name: string, data: string | Buffer) => writeFileSync(path.join(output, name), data);
  write("report.md", "# Orders");
  write(proof, "problem");
  write("metrics.json", "{}");
  write("other.txt", "ok");
  const job = () => store.createJob(jobInput({ kind: "command", command: "true", prompt: "" }), null).id;
  const id = job();
  const next = (jobId = id, mode: "command" | "change" = "command") =>
    store.createRun(jobId, "manual", "pi", null, "queued", mode);
  const publish = (run: Run, patch: Record<string, unknown> = {}, canVerify = true) => {
    write("manifest.json", JSON.stringify({ ...manifest, ...patch }));
    publishReport(store, state, run, output, canVerify);
  };
  const current = () => listFindings(store, id)[0]!;
  const read = (run: Run, name = proof) => readArtifact(store, state, run.jobId, run.id, name);
  const dir = path.join(state, "workspace-reports", String(id));
  return { store, jobInput, state, output, write, job, id, next, publish, current, read, dir };
}

test("publication is private, immutable, idempotent and scoped by both run and job", (t) => {
  const { store, state, output, write, job, id, next, publish, current, read, dir } = fixture(t);
  const run = next();
  publishReport(store, state, run, output, true);
  assert.deepEqual(listReports(store, id), []);
  publish(run);
  write(proof, "changed");
  write("report.md", "edited");
  publish(run, pass);
  const [summary] = listReports(store, id);
  assert.deepEqual(summary, { jobId: id, runId: run.id, createdAt: summary?.createdAt, title: "QA", outcome: "issues", artifactCount: 3, coverageCount: 1 });
  assert.deepEqual(getReport(store, state, id, run.id), { ...summary, markdown: "# Orders", artifacts: manifest.artifacts, coverage: [coverage] });
  assert.equal(current().count, 1);
  assert.deepEqual(read(run), { data: Buffer.from("problem"), type: "text/plain; charset=utf-8" });
  const other = job();
  assert.throws(() => getReport(store, state, other, run.id), { status: 404 });
  assert.throws(() => read({ ...run, jobId: other }), { status: 404 });
  assert.throws(() => publish({ ...run, jobId: other }), { status: 404 });
  for (const name of ["report.md", "manifest.json", "../other.txt", "images/../other.txt", "other.txt\0"]) {
    assert.throws(() => read(run, name), { status: 404 });
  }
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const folder = path.join(dir, readdirSync(dir)[0]!);
  const copy = path.join(folder, "1");
  assert.equal(statSync(copy).mode & 0o777, 0o400);
  chmodSync(copy, 0o600);
  writeFileSync(copy, "altered");
  assert.throws(() => read(run), { status: 404 });
  unlinkSync(copy);
  symlinkSync(path.join(output, proof), copy);
  assert.throws(() => read(run), { status: 404 });
  renameSync(folder, folder + "-old");
  symlinkSync(folder + "-old", folder);
  assert.throws(() => getReport(store, state, id, run.id), { status: 404 });
});

test("rejects traversal, linked parents, hard links, malformed files and oversized reads without partial publication", (t) => {
  const { store, state, output, write, id, next, publish, dir } = fixture(t);
  const run = next();
  const raw = () => publishReport(store, state, run, output, true);
  const file = path.join(output, "manifest.json");
  symlinkSync("report.md", file);
  assert.throws(raw, /links/);
  unlinkSync(file);
  write("manifest.json", "{bad");
  assert.throws(raw, /JSON/);
  truncateSync(file, 8 * 1024 ** 2 + 1);
  assert.throws(raw, /size/);
  for (const report of ["../report.md", "/report.md", "foo/../report.md", "./report.md", "foo\\report.md", "x\0.md", "x.html"]) {
    assert.throws(() => publish(run, { report }), { status: 400 });
  }
  for (const patch of [
    { schemaVersion: 2 }, { outcome: "bad" }, { findings: [{ ...finding, key: " " }] }, { findings: [finding, finding] },
    { findings: [{ ...finding, key: "a".repeat(201) }] }, { verified: [key] }, { verified: ["x", "x"] },
    { artifacts: [proof, proof] }, { artifacts: [proof, "report.md"] }, { artifacts: ["metrics.json"] },
    { artifacts: [proof, "missing.txt"] },
    { coverage: [{ ...coverage, status: "ok" }] }, { coverage: [{ ...coverage, evidence: ["not-listed.txt"] }] },
    { coverage: Array(5001).fill(coverage) }, { findings: Array(201).fill(finding) }, { verified: Array(2001).fill("key") },
    { artifacts: Array(2001).fill(proof) },
  ]) assert.throws(() => publish(run, patch), { status: 400 });
  renameSync(path.join(output, "images"), path.join(output, "real"));
  symlinkSync("real", path.join(output, "images"));
  assert.throws(() => publish(run), /directory/);
  unlinkSync(path.join(output, "images"));
  renameSync(path.join(output, "real"), path.join(output, "images"));
  linkSync(path.join(output, proof), path.join(output, "linked"));
  assert.throws(() => publish(run), /links/);
  unlinkSync(path.join(output, "linked"));
  truncateSync(path.join(output, proof), 20 * 1024 ** 2 + 1);
  assert.throws(() => publish(run), /size/);
  write(proof, "new");
  truncateSync(path.join(output, "report.md"), 1024 ** 2 + 1);
  assert.throws(() => publish(run), /size/);
  write("report.md", "# QA");
  write("fake.png", "<html>");
  assert.throws(() => publish(run, { artifacts: [proof, "fake.png"] }), /PNG/);
  write("metrics.json", "[invalid]");
  assert.throws(() => publish(run), /JSON/);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(listReports(store, id), []);
  assert.deepEqual(listFindings(store), []);
  write("metrics.json", "{}");
  publish(run);
  assert.equal(listReports(store, id).length, 1);
});

test("storage rejects linked destinations and rolls back the snapshot on an indexing failure", (t) => {
  const { store, state, output, id, next, publish, dir } = fixture(t);
  const run = next();
  const base = path.join(state, "workspace-reports");
  symlinkSync(output, base);
  assert.throws(() => publish(run), /unsafe report storage/);
  unlinkSync(base);
  store.db.exec(`CREATE TRIGGER reject_file BEFORE INSERT ON workspace_report_files
    BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  assert.throws(() => publish(run), /refused/);
  assert.deepEqual(listReports(store, id), []);
  assert.deepEqual(listFindings(store), []);
  assert.deepEqual(readdirSync(dir), []);
  store.db.exec("DROP TRIGGER reject_file");
  publish(run);
  assert.equal(listFindings(store).length, 1);
});

test("only newer trusted complete command assertions verify; observations and reopens use run order", (t) => {
  const { store, id, next, publish, current } = fixture(t);
  const oldest = next(), oldPass = next(), recent = next();
  publish(recent, { findings: [{ ...finding, title: "Latest" }] });
  publish(oldPass, pass);
  publish(oldest);
  publish(next(), { ...pass, verified: [] });
  publish(next(), pass, false);
  publish(next(id, "change"), pass);
  publish(next(), { ...pass, outcome: "incomplete" });
  publish(store.updateRun(next().id, { status: "failed" }), pass);
  assert.deepEqual(current(), { id: current().id, jobId: id, ...finding, title: "Latest", status: "open", reason: "", itemId: null,
    firstRunId: oldest.id, lastRunId: recent.id, count: 2 });
  const late = next(), verified = next();
  publish(verified, pass);
  publish(late);
  assert.equal(current().status, "verified");
  assert.equal(current().lastRunId, late.id);
  assert.equal(listReports(store, id)[0]!.runId, verified.id);
  assert.deepEqual(listFindings(store), []);
  publish(next());
  assert.equal(current().status, "open");
  assert.equal(current().count, 4);
  const neverSeen = next();
  publish(next(), { ...pass, verified: ["late"] });
  assert.equal(listFindings(store, id).length, 1);
  publish(neverSeen, { findings: [{ ...finding, key: "late" }] });
  assert.equal(listFindings(store, id).find((f) => f.key === "late")!.status, "verified");
});

test("owner decisions survive stale results, preserve history and govern retests", (t) => {
  const { store, id, next, publish, current } = fixture(t);
  publish(next());
  const fid = current().id;
  const decide = (action: string, reason = "Owner decision") => setDisposition(store, id, fid, action, reason);
  assert.throws(() => decide("resolve"), { status: 400 });
  assert.throws(() => decide("defer", "   "), { status: 400 });
  decide("defer");
  publish(next());
  assert.equal(current().status, "deferred");
  assert.deepEqual(listFindings(store), []);
  publish(next(), pass);
  assert.equal(current().status, "verified");
  const checking = next();
  decide("reopen", "Still broken");
  publish(checking, pass);
  assert.equal(current().status, "open");
  assert.equal(current().reason, "Still broken");
  for (const [action, status] of [["expected", "expected"], ["physical", "physical"], ["dismiss", "dismissed"]] as const) {
    decide(action);
    publish(next());
    publish(next(), pass);
    assert.equal(current().status, status);
    assert.deepEqual(listFindings(store), []);
  }
  decide("reopen");
  assert.equal(listFindings(store).length, 1);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM workspace_finding_actions").get()!.n, 6);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM workspace_finding_history").get()!.n, 10);
});

test("job isolation, merge validation and non-executing links to manually released items", (t) => {
  const { store, jobInput, id, next, publish, current, job } = fixture(t);
  const other = job();
  publish(next(), { findings: [finding, { ...finding, key: "similar" }] });
  publish(next(other));
  publish(next(other), pass);
  const a = current().id, b = listFindings(store, id)[1]!.id, c = listFindings(store, other)[0]!.id;
  assert.equal(listFindings(store).length, 2);
  assert.throws(() => setDisposition(store, id, c, "dismiss", "wrong job"), { status: 404 });
  const merge = (from: number, to: number) => setDisposition(store, id, from, "merge", "same", to);
  assert.throws(() => merge(a, c), { status: 400 });
  assert.throws(() => merge(a, a), { status: 400 });
  merge(b, a);
  assert.throws(() => merge(a, b), { status: 400 });
  assert.equal(listFindings(store).length, 1);
  const item = next(store.createJob(jobInput(), null).id, "change");
  const auto = next(store.createJob(jobInput({ autoRelease: true }), null).id, "change");
  const later = store.createFollowUp(item, "pi", "review");
  const link = (target: number) => setDisposition(store, id, a, "link", "diagnose", target);
  for (const target of [0, 0.5, 5000, auto.id, later.id]) assert.throws(() => link(target), { status: 400 });
  link(item.id);
  assert.equal(current().itemId, item.id);
  assert.equal(current().status, "open");
  assert.deepEqual(store.getRun(item.id), item);
  store.deleteJob(item.jobId);
  assert.equal(current().itemId, null);
  store.deleteJob(id);
  assert.deepEqual(listFindings(store, id), []);
  assert.deepEqual(listReports(store, id), []);
  assert.equal(listFindings(store, other)[0]!.status, "verified");
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("retention protects all unresolved evidence, honors pins, resolution grace and JSON history", (t) => {
  const { store, state, id, next, publish, current, read } = fixture(t);
  const first = next(), second = next();
  publish(first);
  publish(second);
  const prune = (days: number, dryRun = false) => pruneReports(store, state, new Date(Date.now() + days * 86_400_000), dryRun);
  assert.equal(prune(29).files, 0);
  assert.deepEqual(prune(31, true), { files: 2, bytes: 4 });
  assert.equal(read(first, "other.txt").data.toString(), "ok");
  assert.deepEqual(prune(31), { files: 2, bytes: 4 });
  assert.throws(() => read(first, "other.txt"), { status: 404 });
  setDisposition(store, id, current().id, "defer", "later");
  assert.deepEqual(prune(400, true), { files: 2, bytes: 4 });
  assert.equal(read(first).data.toString(), "problem");
  setDisposition(store, id, current().id, "dismiss", "by design");
  assert.equal(prune(89).files, 0);
  store.db.prepare("UPDATE workspace_reports SET pinned=1 WHERE run_id=?").run(first.id);
  assert.equal(prune(91).files, 2);
  assert.equal(read(first).data.toString(), "problem");
  assert.throws(() => read(second), { status: 404 });
  assert.equal(read(second, "metrics.json").data.toString(), "{}");
  assert.equal(prune(366).files, 1);
  assert.equal(prune(366).files, 0);
  assert.equal(listReports(store, id)[0]!.artifactCount, 3);
  const detail = getReport(store, state, id, second.id);
  assert.equal(detail.markdown, "");
  assert.deepEqual(detail.artifacts, []);
  assert.deepEqual(detail.coverage[0]!.evidence, []);
  assert.deepEqual(current().evidence, []);
});

test("paged pruning keeps evidence for a merged issue and never applies another job's resolution", (t) => {
  const { store, state, id, job, write, next, publish, current, read } = fixture(t);
  const first = next();
  const extras = Array.from({ length: 501 }, (_, i) => `${i}.txt`);
  for (const name of extras) write(name, "x");
  publish(first, { artifacts: [proof, ...extras], findings: [finding, { ...finding, key: "target", evidence: [] }] });
  const target = listFindings(store, id)[1]!;
  setDisposition(store, id, current().id, "merge", "duplicate", target.id);
  const other = job(), another = next(other);
  publish(another);
  publish(next(other), pass);
  const future = new Date(Date.now() + 400 * 86_400_000);
  const estimate = pruneReports(store, state, future, true);
  assert.equal(estimate.files, extras.length + 5);
  assert.deepEqual(pruneReports(store, state, future, false), estimate);
  assert.equal(read(first).data.toString(), "problem");
  assert.throws(() => read(another), { status: 404 });
  setDisposition(store, id, target.id, "expected", "known");
  assert.equal(pruneReports(store, state, future, false).files, 2);
});
