import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { installKind } from "../../src/update/update.js";
import { git, orchidSourceArgs, tempDir, tempRepo, testEnv } from "../helpers.js";

/**
 * `npm install -g github:...` then `orchid --version` / `orchid --help` in any folder (the README's
 * install, and its CI job, issue #95): nothing on stderr. git's own "not a git repository" used to
 * leak through from the project lookup every command runs at startup.
 */
function orchidOutsideRepo(...argv: string[]) {
  // Removed after the test (tempDir): one folder per run used to pile up in the temp folder (#178).
  const dir = tempDir("orchid-norepo-");
  // Stop git's search at the temp folder's parent, so a repository above it cannot count.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[k];
  const [node, args] = orchidSourceArgs(...argv);
  const r = spawnSync(node, args, { cwd: dir, env, encoding: "utf8" });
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
    const [start, daily, project, tools] = r.out.split(/Daily use|Manage your project|Agent and development tools/);
    expect(start).toMatch(/Start here[\s\S]*setup [\s\S]*adopt [\s\S]*supervise [\s\S]*--no-discord/);
    expect(daily).toMatch(/status [\s\S]*question [\s\S]*plan [\s\S]*dashboard /);
    expect(project).toContain("goal ");
    for (const name of ["hook", "agent", "checkpoint", "prompt", "review", "ratchet", "catalog", "reuse", "warn"]) {
      expect(tools).toMatch(new RegExp(`^  ${name} `, "m"));
    }
    expect(r.out.split("\n").slice(0, 22).join("\n")).toContain("List or answer questions.");
  });
});

describe("orchid --version identifies the installation (#677)", () => {
  async function version(orchidRoot: string) {
    writeFileSync(path.join(orchidRoot, "package.json"), JSON.stringify({ version: "1.2.3" }));
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["--version"], {
      cwd: tempDir(), env: testEnv(), orchidRoot, out: s => out.push(s), err: s => err.push(s),
    });
    expect(err).toEqual([]);
    expect(code).toBe(0);
    return out;
  }

  it("never reports an enclosing repository's commit for an npm install", async () => {
    const root = path.join(tempRepo(), "lib", "node_modules", "orchid");
    mkdirSync(root, { recursive: true });
    expect(installKind(root)).toBe("npm");
    expect(await version(root)).toEqual(["1.2.3"]);
  });

  it("reports the checkout's own commit when run elsewhere", async () => {
    const root = tempRepo();
    expect(await version(root)).toEqual([`1.2.3 (${git(root, "rev-parse", "--short", "HEAD")})`]);
  });
});
