import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * No test writes a large random buffer as a file's content (#511). Orchid reads what files hold
 * (archive and compression sniffing, credential scans, binary checks), and random bytes sometimes
 * look like something: about 1 random 120 KB file in 4,000 started with a gzip or compress magic
 * or had a 512-byte block with a valid tar checksum, so `orchid share` refused it and the test
 * failed now and then. A fixture of fixed bytes (a sha256 chain is incompressible too) fails every
 * run or never.
 *
 * Small random values (a 6-byte hex name or nonce) are fine: below one 512-byte tar block, and
 * used as names, not content. So `randomBytes(n)` passes only with a literal n under 512.
 */
const LIMIT = 512;

/** Files allowed a larger or non-literal randomBytes, each with its reason. None today. */
const ALLOWED = new Map<string, string>([]);

/** Each `randomBytes(...)` in `source` that is not a literal under LIMIT: its line and text. */
function largeRandom(source: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  for (const m of source.matchAll(/\brandomBytes\s*\(([^)]*)\)/g)) {
    const arg = m[1]!.trim().replace(/_/g, "");
    if (/^\d+$/.test(arg) && Number(arg) < LIMIT) continue;
    out.push({ line: source.slice(0, m.index).split("\n").length, text: m[0] });
  }
  return out;
}

describe("no large random file content in tests (#511)", () => {
  it("knows a large random buffer when it sees one", () => {
    for (const bad of [`t.file("build/app.bin", randomBytes(120_000));`, `randomBytes(512)`, `crypto.randomBytes( 4096 )`, `randomBytes(SIZE)`, `randomBytes(n * 2)`])
      expect(largeRandom(bad), bad).toHaveLength(1);
    for (const ok of [`randomBytes(6).toString("hex")`, `randomBytes(511)`, `createHash("sha256").update("x").digest()`, `randomUUID()`])
      expect(largeRandom(ok), ok).toEqual([]);
  });

  it("writes no randomBytes(n >= 512) anywhere under test/", () => {
    const self = path.join("test", "random-fixtures.test.ts");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.[cm]?[tj]sx?$/.test(e.name) && full !== self && !ALLOWED.has(full.split(path.sep).join("/")))
          for (const hit of largeRandom(readFileSync(full, "utf8"))) offenders.push(`${full.split(path.sep).join("/")}:${hit.line} ${hit.text}`);
      }
    };
    walk("test");
    expect(offenders, "use fixed bytes (for example a sha256 chain) instead; see #511").toEqual([]);
  });

  it("lists no allowed file that is no longer there", () => {
    for (const file of ALLOWED.keys()) expect(() => readFileSync(file), file).not.toThrow();
  });
});
