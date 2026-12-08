import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `npm install -g github:...` then `orchid --version` / `orchid --help` in any folder (the README's
 * install, and its CI job, issue #95): nothing on stderr. git's own "not a git repository" used to
 * leak through from the project lookup every command runs at startup.
 */
function orchidOutsideRepo(...argv: string[]) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "orchid-norepo-")));
  // Stop git's search at the temp folder's parent, so a repository above it cannot count.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[k];
  // Node runs tsx's own entry: node_modules/.bin/tsx is a .cmd shim on Windows, which needs a shell.
  const r = spawnSync(process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), path.resolve("src/cli/main.ts"), ...argv], { cwd: dir, env, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("orchid outside a git repository", () => {
  it("prints its version with nothing on stderr", () => {
    const r = orchidOutsideRepo("--version");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("prints its help with nothing on stderr", () => {
    const r = orchidOutsideRepo("--help");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Usage: orchid");
  });
});
