import { diffLines } from "./diff";

test("computes additions, deletions, and unified hunks with context", () => {
  const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
  const after = ["a", "b", "c", "D", "e", "f", "g", "h", "i", "j", "k"].join("\n");
  const diff = diffLines(before, after, 1);

  expect(diff.additions).toBe(2);
  expect(diff.deletions).toBe(1);
  expect(diff.firstAdded).toBe("D");
  expect(diff.hunks).toHaveLength(2);
  expect(diff.hunks[0]).toEqual({
    skippedBefore: 2,
    lines: [
      { kind: "same", text: "c" },
      { kind: "del", text: "d" },
      { kind: "add", text: "D" },
      { kind: "same", text: "e" },
    ],
  });
  expect(diff.hunks[1]).toEqual({
    skippedBefore: 4,
    lines: [
      { kind: "same", text: "j" },
      { kind: "add", text: "k" },
    ],
  });
});

test("returns empty hunks when inputs are identical", () => {
  const diff = diffLines("one\ntwo", "one\ntwo");
  expect(diff.additions).toBe(0);
  expect(diff.deletions).toBe(0);
  expect(diff.hunks).toEqual([]);
  expect(diff.firstAdded).toBeNull();
});
