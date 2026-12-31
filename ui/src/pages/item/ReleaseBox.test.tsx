import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Job, ReleasePreview, Run } from "@/lib/api";
import type { Item } from "@/lib/items";
import { MemoryRouter } from "react-router-dom";
import { ReleaseBox } from "./ReleaseBox";

const preview: ReleasePreview = {
  head: "a".repeat(40),
  headLabel: "run #4",
  base: "origin/main",
  ahead: 1,
  behind: 2,
  conflicts: false,
  files: 3,
  additions: 10,
  deletions: 2,
  checkCommand: null,
  checkStatus: null,
  touchedHooks: ["scripts/check.sh"],
  agent: "pi-claude",
  instructions: "Release it the way AGENTS.md says.",
  verifyCommand: "curl -f localhost",
};

const release = vi.fn(async () => ({}) as Run);
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { ...actual.api, releasePreview: vi.fn(async () => preview), release: (...args: unknown[]) => release(...(args as [])) } };
});

const run = { id: 4, mode: "change", status: "succeeded" } as Run;
const item = { id: 4, root: run, runs: [run], latest: run, latestWork: run, state: "review", verdict: "implemented", withChanges: run, replied: false, canRelease: true } as Item;
const job = { id: 1, releaseInstructions: "Release it", effectiveAgent: "pi-claude", updatedAt: "job-version" } as Job;

test("release shows what goes out, warns about touched hooks and an unchecked result, and is pinned to the reviewed commit", async () => {
  const onReleased = vi.fn();
  render(<MemoryRouter initialEntries={["/runs/4#release"]}>
    <ReleaseBox item={item} job={job} onReleased={onReleased} />
  </MemoryRouter>);
  expect(screen.getByRole("link", { name: "Review diff" }).getAttribute("href")).toBe("/runs/4#changes");
  await screen.findByText(/origin\/main has 2 newer commits; merges cleanly/);
  expect(screen.getByText(/No check configured/)).toBeTruthy();
  expect(screen.getByText(/Touches check\/hook files/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Approve & release/ }));
  expect(screen.getByText(/Modifies check or hook files \(scripts\/check\.sh\)/)).toBeTruthy();
  expect(screen.getByText(/Nothing checked this result/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Release" }));
  await waitFor(() => expect(onReleased).toHaveBeenCalled());
  expect(release).toHaveBeenCalledWith(4, preview.head, { expectedUpdatedAt: "job-version", expectedReleaseAgent: "pi-claude" });
});
