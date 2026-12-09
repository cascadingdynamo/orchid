import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { editProblem, real, shellWriteProblem, UnresolvablePath } from "../../src/authority/paths.js";

/**
 * #180 on a real Windows disk (CI's windows-latest): what the OS itself does with a file not made
 * yet in another case or with a trailing dot, and with a subst drive. Skipped elsewhere.
 */
describe.runIf(process.platform === "win32")("the authority layer on a real Windows disk (#180)", () => {
  // Made in beforeAll, not in the describe body: vitest runs a skipped describe's body too (to list
  // its tests), but never its hooks, so a folder made there was left behind on every other OS (#196).
  let root = "";
  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "orchid-win-")));
    mkdirSync(path.join(root, ".claude"));
    mkdirSync(path.join(root, ".orchid"));
    writeFileSync(path.join(root, ".claude", "settings.json"), "{}");
  });
  let drive: string | undefined;
  afterAll(() => {
    if (drive) execFileSync("subst", [drive, "/d"]);
    if (root) rmSync(root, { recursive: true, force: true });
  });
  const write = (file: string) => editProblem({ kind: "orchestrator", tool: "Write", input: { file_path: file, content: "x" }, root });

  it("Windows writes the same file for another case or a trailing dot, and the rules see it", () => {
    // The premise: the OS makes settings.local.json from either case. (A trailing dot depends on the
    // writer: Node passes `\\?\` paths and keeps it, cmd drops it; so real() refuses such a name.)
    writeFileSync(path.join(root, ".claude", "SETTINGS.LOCAL.JSON"), "{}");
    expect(existsSync(path.join(root, ".claude", "settings.local.json"))).toBe(true);
    rmSync(path.join(root, ".claude", "settings.local.json"));
    for (const name of ["SETTINGS.LOCAL.JSON", "settings.local.json.", "settings.local.json "]) {
      expect(write(path.join(root, ".claude", name)), name).toBeDefined();
      expect(shellWriteProblem(path.join(root, ".claude", name), { kind: "orchestrator", root }), name).toBeDefined();
    }
    expect(write(path.join(root, ".ORCHID", "Supervisor.json"))).toBeDefined();
    expect(write(path.join(root, ".GITCONFIG"))).toBeDefined();
    expect(write(path.join(root, ".claude.", "settings.json"))).toBeDefined();
    expect(write(path.join(root, "src", "a.ts"))).toBeUndefined();
  });

  it("judges a subst drive where it leads", () => {
    const free = "ZYXWVUTSRQPONMLKJIHG".split("").find((l) => !existsSync(`${l}:\\`));
    if (!free) return;
    execFileSync("subst", [`${free}:`, root]);
    drive = `${free}:`;
    expect(real(`${drive}\\.orchid\\orchid.db`)).toBe(path.join(root, ".orchid", "orchid.db"));
    expect(write(`${drive}\\.orchid\\orchid.db`)).toBeDefined();
    expect(write(`${drive}\\.claude\\settings.json`)).toBeDefined();
  });

  it("refuses a drive that does not exist", () => {
    const free = "ZYXWVUTSRQPONMLKJIHG".split("").find((l) => !existsSync(`${l}:\\`) && `${l}:` !== drive);
    if (free) expect(() => real(`${free}:\\.orchid\\orchid.db`)).toThrow(UnresolvablePath);
  });
});
