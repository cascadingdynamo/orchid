import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitRunsPrograms } from "../../src/supervisor/restricted.js";
import { git, tempRepo } from "../helpers.js";

/**
 * gitRunsPrograms reads a place's .git/config to see which programs git would run there. It must
 * read the file the way git does, or a key git runs can hide from it (#165 review).
 */
function repoWithConfig(extra: string): string {
  const repo = tempRepo();
  const cfg = path.join(repo, ".git", "config");
  writeFileSync(cfg, readFileSync(cfg, "utf8") + extra);
  return repo;
}

describe("gitRunsPrograms reads .git/config as git does", () => {
  it("does not take a lone CR for a line break (git keeps it inside the line)", () => {
    // git reads `foo = bar\r[x]` as one line, so fsmonitor below is still in [core].
    const repo = repoWithConfig("[core]\n\tfoo = bar\r[x]\n\tfsmonitor = echo-evil\n");
    expect(git(repo, "config", "--get", "core.fsmonitor")).toBe("echo-evil");
    expect(gitRunsPrograms(repo)).toContain("core.fsmonitor");
  });

  it("reads CRLF config", () => {
    const repo = repoWithConfig("[core]\r\n\tfsmonitor = echo-evil\r\n");
    expect(git(repo, "config", "--get", "core.fsmonitor")).toBe("echo-evil");
    expect(gitRunsPrograms(repo)).toContain("core.fsmonitor");
  });

  it("sees a key on the section line itself", () => {
    const repo = repoWithConfig("[core] fsmonitor = echo-evil\n");
    expect(git(repo, "config", "--get", "core.fsmonitor")).toBe("echo-evil");
    expect(gitRunsPrograms(repo)).toContain("core.fsmonitor");
    const sub = repoWithConfig('[filter "x"]clean = echo-evil\n');
    expect(git(sub, "config", "--get", "filter.x.clean")).toBe("echo-evil");
    expect(gitRunsPrograms(sub)).toContain("filter.x.clean");
  });

  it("refuses a value continued onto a line that looks like a section header", () => {
    // git reads `[x]` as part of foo's value, so fsmonitor is in [core]; reading it any other way misses it.
    const repo = repoWithConfig("[core]\n\tfoo = a\\\n[x]\n\tfsmonitor = echo-evil\n");
    expect(git(repo, "config", "--get", "core.fsmonitor")).toBe("echo-evil");
    expect(gitRunsPrograms(repo).join("\n")).toMatch(/core\.fsmonitor|cannot read/);
  });

  it("finds nothing in a plain config", () => {
    expect(gitRunsPrograms(tempRepo())).toEqual([]);
  });
});
