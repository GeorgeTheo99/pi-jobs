export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

export interface DiffHunk {
  /** Number of unchanged lines skipped before this hunk (0 for the first hunk if starting at line 0). */
  skippedBefore: number;
  lines: DiffLine[];
}

export interface LineDiff {
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  /** First added line (trimmed), useful for a quick one-line human preview. */
  firstAdded: string | null;
}

const MAX_LCS_CELLS = 250_000;

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.split("\n");
}

/**
 * Computes a clean line-by-line diff between two strings and groups edits into unified hunks
 * with `context` surrounding lines. Falls back to a simple block diff for huge inputs.
 */
export function diffLines(before: string, after: string, context = 2): LineDiff {
  const a = splitLines(before);
  const b = splitLines(after);

  let prefix = 0;
  const maxPrefix = Math.min(a.length, b.length);
  while (prefix < maxPrefix && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  const maxSuffix = Math.min(a.length - prefix, b.length - prefix);
  while (suffix < maxSuffix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  const ops: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: "same", text: a[i]! });

  if (aMid.length === 0) {
    for (const line of bMid) ops.push({ kind: "add", text: line });
  } else if (bMid.length === 0) {
    for (const line of aMid) ops.push({ kind: "del", text: line });
  } else if (aMid.length * bMid.length <= MAX_LCS_CELLS) {
    const m = aMid.length;
    const n = bMid.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      const ai = aMid[i];
      for (let j = n - 1; j >= 0; j--) {
        if (ai === bMid[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ kind: "same", text: aMid[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        ops.push({ kind: "del", text: aMid[i]! });
        i++;
      } else {
        ops.push({ kind: "add", text: bMid[j]! });
        j++;
      }
    }
    while (i < m) ops.push({ kind: "del", text: aMid[i++]! });
    while (j < n) ops.push({ kind: "add", text: bMid[j++]! });
  } else {
    for (const line of aMid) ops.push({ kind: "del", text: line });
    for (const line of bMid) ops.push({ kind: "add", text: line });
  }

  for (let i = a.length - suffix; i < a.length; i++) ops.push({ kind: "same", text: a[i]! });

  let additions = 0;
  let deletions = 0;
  let firstAdded: string | null = null;
  for (const op of ops) {
    if (op.kind === "add") {
      additions++;
      if (firstAdded === null && op.text.trim()) firstAdded = op.text.trim();
    } else if (op.kind === "del") {
      deletions++;
    }
  }

  // Group into hunks with `context` unchanged lines around each changed run.
  const keep = new Uint8Array(ops.length);
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind !== "same") {
      const start = Math.max(0, i - context);
      const end = Math.min(ops.length - 1, i + context);
      for (let k = start; k <= end; k++) keep[k] = 1;
    }
  }

  const hunks: DiffHunk[] = [];
  let idx = 0;
  while (idx < ops.length) {
    let skipped = 0;
    while (idx < ops.length && !keep[idx]) {
      skipped++;
      idx++;
    }
    if (idx >= ops.length) break;
    const lines: DiffLine[] = [];
    while (idx < ops.length && keep[idx]) {
      lines.push(ops[idx]!);
      idx++;
    }
    hunks.push({ skippedBefore: skipped, lines });
  }

  return { additions, deletions, hunks, firstAdded };
}
