import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.join(__dirname, "..", "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");
const HELPER = "forge/cli.ts";

describe("one way to reach the forge (#80)", () => {
  it("starts gh, glab and tea only through src/forge/cli.ts", () => {
    const raw = /\b(execFileSync|spawnSync|execFile|spawn|execSync|exec)\(\s*["'`](gh|glab|tea)["'`\s]/;
    const offenders = files(SRC).filter((f) => rel(f) !== HELPER && raw.test(readFileSync(f, "utf8")));
    expect(offenders.map(rel)).toEqual([]);
  });

  it("has no file that starts programs and also names a forge CLI, besides the helper", () => {
    // A class holding `gh = "gh"` and its own promisify(execFile) would run gh without the token.
    const starts = /from\s+["']node:child_process["']/;
    const names = /["'`](gh|glab|tea)["'`]/;
    const offenders = files(SRC).filter((f) => {
      if (rel(f) === HELPER) return false;
      const text = readFileSync(f, "utf8");
      const code = text.split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l));
      return starts.test(text) && code.some((l) => names.test(l));
    });
    expect(offenders.map(rel)).toEqual([]);
  });

  it("runs doctor's gh through the helper", () => {
    const text = readFileSync(path.join(SRC, "setup", "doctor.ts"), "utf8");
    expect(text).not.toMatch(/shell\.run\(\s*gh\b/);
  });
});
