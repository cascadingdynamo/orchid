import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { programPath, tryProgramPath } from "../../src/fs/program.js";
import { realShell } from "../../src/update/update.js";
import { tempDir } from "../helpers.js";

const posix = process.platform !== "win32";

/** A folder holding an executable `name`. */
function planted(name: string): string {
  const dir = tempDir();
  writeFileSync(path.join(dir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return dir;
}

describe("one resolver for the programs Orchid starts (#237)", () => {
  it.runIf(posix)("takes a program only from PATH's absolute folders, never the working folder or a relative entry", () => {
    const real = planted("orchid-tool");
    const rel = path.relative(process.cwd(), planted("orchid-tool"));
    // Empty and relative entries (the working folder, or found from it) come first and are skipped.
    expect(programPath("orchid-tool", { PATH: `::.:${rel}:${real}` })).toBe(path.join(real, "orchid-tool"));
    expect(() => programPath("orchid-tool", { PATH: `.:${rel}` })).toThrow(expect.objectContaining({ code: "ENOENT" }));
  });

  it.runIf(posix)("skips a file that is not executable, and finds one installed later (no stale miss)", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "later"), "x", { mode: 0o644 });
    expect(tryProgramPath("later", { PATH: dir })).toBeUndefined();
    expect(tryProgramPath("later2", { PATH: dir })).toBeUndefined();
    writeFileSync(path.join(dir, "later2"), "#!/bin/sh\n", { mode: 0o755 });
    expect(tryProgramPath("later2", { PATH: dir })).toBe(path.join(dir, "later2"));
  });

  it("keeps an absolute path and refuses a name with a folder that is not absolute", () => {
    expect(programPath("/usr/bin/env", {}, "linux")).toBe("/usr/bin/env");
    expect(programPath("C:\\Git\\cmd\\git.exe", {}, "win32")).toBe("C:\\Git\\cmd\\git.exe");
    for (const [name, platform] of [["./git", "linux"], ["bin/git", "linux"], [".\\git.exe", "win32"], ["C:git.exe", "win32"], ["\\git.exe", "win32"], ["", "linux"]] as const) {
      expect(() => programPath(name, { PATH: "/usr/bin" }, platform), name).toThrow(/never one found from the working folder/);
    }
  });

  it("on Windows reads PATH whatever its key's case, and skips entries that are not full paths", () => {
    // None of these exist on the test machine; only the shape of the search is checked.
    expect(() => programPath("git", { Path: ".;relative\\bin;\\rooted;C:relative" }, "win32")).toThrow(expect.objectContaining({ code: "ENOENT" }));
  });

  it("is what realShell starts: a missing program is a failed run, not a throw", () => {
    const r = realShell.run("orchid-no-such-program", [], tempDir());
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/ENOENT/);
  });

  it.runIf(posix)("never runs a program planted in the folder realShell runs in", () => {
    const dir = tempDir();
    const proof = path.join(dir, "ran");
    mkdirSync(path.join(dir, "w"));
    writeFileSync(path.join(dir, "w", "orchid-planted"), `#!/bin/sh\necho x > '${proof}'\n`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `.:${before}`;
    try {
      expect(realShell.run("orchid-planted", [], path.join(dir, "w")).code).not.toBe(0);
    } finally {
      process.env.PATH = before;
    }
    expect(() => programPath("orchid-planted", { PATH: "." })).toThrow();
  });
});
