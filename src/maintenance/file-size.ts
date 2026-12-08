/**
 * File size tiers (the owner's, #139): illustrative heuristics for where a file's size may be
 * worth a look, never limits, gates, targets or task generators. Size alone is not a defect; the
 * `fileLines` health metric and `orchid adopt` use these only to describe a file.
 */
const TIERS: { upTo: number; range: string; hint: string }[] = [
  { upTo: 400, range: "up to 400", hint: "routine" },
  { upTo: 800, range: "401-800", hint: "consider cohesion" },
  { upTo: 1500, range: "801-1,500", hint: "examine responsibility boundaries when modifying" },
  { upTo: 3000, range: "1,501-3,000", hint: "consider opportunities for incremental decomposition" },
  { upTo: Infinity, range: "over 3,000", hint: "assess whether a dedicated foundation task is justified" },
];

/** "1200 lines (801-1,500: examine responsibility boundaries when modifying)". */
export function sizeTier(lines: number): string {
  const t = TIERS.find((x) => lines <= x.upTo)!;
  return `${lines} lines (${t.range}: ${t.hint})`;
}
