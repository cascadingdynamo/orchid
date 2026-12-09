import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fromGit } from "../../src/git/reported-path.js";

const ROOT = path.resolve(__dirname, "../..");
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));

describe("paths git prints, in Orchid's spelling (#317 class 4)", () => {
  it("turns Git for Windows' C:/ form into the one path.join builds, on any host", () => {
    const printed = "C:/Users/runneradmin/AppData/Local/Temp/t/repo/.orchid/mirrors/worktrees-s1.git";
    expect(fromGit(printed, path.win32)).toBe(path.win32.join("C:\\Users\\runneradmin\\AppData\\Local\\Temp\\t\\repo", ".orchid", "mirrors", "worktrees-s1.git"));
    expect(fromGit(printed, path.win32)).toContain(path.win32.join(".orchid", "mirrors"));
    expect(fromGit("//server/share/repo/.git", path.win32)).toBe("\\\\server\\share\\repo\\.git");
    expect(fromGit("/home/u/repo/.git", path.posix)).toBe("/home/u/repo/.git");
    expect(fromGit("", path.win32)).toBe("");
  });

  /**
   * Guard: every path git reports about where it works is read through fromGit, or straight into a
   * resolver that settles the spelling itself (tryReal, real, normalizePath, path.resolve,
   * canonical); listed here otherwise, with the reason.
   */
  it("reads git's top-level and git-folder paths only through fromGit or a resolver", () => {
    const ASKS = /["'](--show-toplevel|--absolute-git-dir|--git-common-dir)["']/;
    const SETTLED = /\b(fromGit|tryReal|real|normalizePath|path\.resolve|canonical)\(/;
    const LISTED: Record<string, string> = {
      // The top folder is read byte-exact (#317 class 5) and goes straight to inArea -> agentAreaOf -> real().
      "src/git/daemon-git.ts": "--show-toplevel",
    };
    const found: string[] = [];
    for (const f of files(path.join(ROOT, "src"))) {
      const rel = path.relative(ROOT, f).split(path.sep).join("/");
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((l, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(l) || !ASKS.test(l)) return;
        if (LISTED[rel] && l.includes(LISTED[rel])) return;
        if (!SETTLED.test(lines.slice(i, i + 4).join("\n"))) found.push(`${rel}:${i + 1}: ${l.trim()}`);
      });
    }
    expect(found).toEqual([]);
  });
});
