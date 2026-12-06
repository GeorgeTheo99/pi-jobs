export interface SearchCandidate {
  path: string;
  name: string;
  label: string;
  isGit: boolean;
}

function splitWords(text: string): string[] {
  return text
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter(Boolean);
}

function isSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j += 1) {
    if (haystack[j] === needle[i]) i += 1;
  }
  return i === needle.length;
}

/** Ranked search score (0 = no match) across exact, prefix, word-token, substring, and subsequence matches. */
export function scoreFolderMatch(candidate: SearchCandidate, rawQuery: string): number {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return 0;
  const nameLower = candidate.name.toLowerCase();
  const labelLower = candidate.label.toLowerCase();
  const pathLower = candidate.path.toLowerCase();
  const tokens = splitWords(query);
  const nameWords = splitWords(candidate.name);
  const labelWords = splitWords(candidate.label);
  const gitBonus = candidate.isGit ? 4 : 0;

  if (nameLower === query || labelLower === query) return 100 + gitBonus;
  if (nameLower.startsWith(query)) return 85 + gitBonus;
  if (labelLower.startsWith(query)) return 80 + gitBonus;
  if (tokens.length > 0 && tokens.every((tok) => nameWords.some((word) => word.startsWith(tok)))) {
    return 75 + gitBonus;
  }
  if (tokens.length > 0 && tokens.every((tok) => labelWords.some((word) => word.startsWith(tok)))) {
    return 65 + gitBonus;
  }
  if (tokens.length > 0 && tokens.every((tok) => labelLower.includes(tok) || pathLower.includes(tok))) {
    return 55 + gitBonus;
  }
  if (labelLower.includes(query) || pathLower.includes(query)) return 45 + gitBonus;
  const compactQuery = query.replace(/\s+/g, "");
  if (compactQuery.length >= 2 && isSubsequence(compactQuery, nameLower)) return 30 + gitBonus;
  return 0;
}
