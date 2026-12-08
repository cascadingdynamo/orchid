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

describe("one way to run git", () => {
  it("starts git only through src/git/daemon-git.ts", () => {
    const raw = /\b(execFileSync|spawnSync|execFile|spawn|execSync|exec)\(\s*["'`]git["'`\s]/;
    const offenders = files(SRC).filter((f) => rel(f) !== "git/daemon-git.ts" && raw.test(readFileSync(f, "utf8")));
    expect(offenders.map(rel)).toEqual([]);
  });

  it("names the base branch in full wherever git is given it", () => {
    // Short names resolve through refs/tags and refs/heads before refs/remotes: an agent's tag or
    // branch could stand in for the base. Exempt: Orchid's own install (update.ts), and the shell
    // policy and its shared rule for what main fast-forwards from, which read the words of agents'
    // commands rather than running git.
    const exempt = new Set(["git/refs.ts", "update/update.ts", "cli/update.ts", "authority/bash.ts", "authority/base-source.ts", "streams/landing.ts"]);
    const short = /["'](origin\/(main|master))["']|\[\s*["']main["'],\s*["']master["']|(?<!refs\/remotes\/)`\$\{remote(Of\([a-z]+\))?\}\/\$\{base(Of\([a-z]+\))?\}`/;
    const offenders = files(SRC)
      .filter((f) => !exempt.has(rel(f)))
      .flatMap((f) =>
        readFileSync(f, "utf8")
          .split("\n")
          .map((line, i) => ({ line, at: `${rel(f)}:${i + 1}` }))
          .filter(({ line }) => !/^\s*(\/\/|\*)/.test(line) && short.test(line) && !/(message|Error|`[^`]*\b(not|on|Fetched|could|of|into)\b)/.test(line)),
      );
    expect(offenders.map((o) => `${o.at}: ${o.line.trim()}`)).toEqual([]);
  });
});
