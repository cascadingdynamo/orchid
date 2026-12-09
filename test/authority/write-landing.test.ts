import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sedScriptWrites } from "../../src/authority/bash.js";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { PROTECTED_NAMES, SETTINGS_NAME } from "../../src/authority/paths.js";
import { componentRegex, extglobAt, hasGlob, mayExpand, mayStartWith, meetName } from "../../src/shell/glob.js";
import { readings } from "../../src/shell/options.js";
import { tempDir } from "../helpers.js";

/**
 * #226 round 13: a write into a folder is judged as the file that lands there (`cp settings.json
 * .claude/` is `.claude/settings.json`), with the target read by the shared option reader; dd's
 * operands and sed's w, W and s///w are judged; a glob is judged against the protected name patterns
 * the rules are made from; an extglob is a glob.
 */

function project(): string {
  const p = tempDir();
  for (const dir of [".claude", "src", "docs"]) mkdirSync(path.join(p, dir));
  for (const file of [".claude/settings.json", "settings.json", "ROADMAP.md", "orchid.config.json", "a.ts"]) writeFileSync(path.join(p, file), "x\n");
  return p;
}
const judge = (command: string, root: string) =>
  (["orchestrator", "worker"] as const).map((kind) => shellAuthorityProblem(command, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }));

describe("the target a copy, move or link writes into (#226 round 13)", () => {
  it("reads -t as each program's getopt does, and rsync's last operand", () => {
    const targets = (program: string, args: string[]) =>
      readings(program, args).map((r) => [r.options.filter((o) => o.could.includes("-t") || o.could.includes("--target-directory")).map((o) => o.value), r.operands.at(-1)]);
    expect(targets("cp", ["-t.claude", "a"])[0]![0]).toEqual([".claude"]);
    expect(targets("cp", ["-at.claude", "a"])[0]![0]).toEqual([".claude"]);
    expect(targets("cp", ["--target=.claude", "a"])[0]![0]).toEqual([".claude"]);
    expect(targets("mv", ["--target-dir=.claude", "a"])[0]![0]).toEqual([".claude"]);
    expect(targets("install", ["-m", "644", "-t", ".claude", "a"])[0]![0]).toEqual([".claude"]);
    // rsync's -t is --times: no value, and the last operand is the target.
    expect(targets("rsync", ["-t", "a", ".claude/"])[0]).toEqual([[undefined], ".claude/"]);
  });

  it("names the file that lands and says -T writes the target itself", () => {
    const root = project();
    expect(judge("cp settings.json .claude/", root)[0]).toMatch(/writes \.claude\/settings\.json \(where it lands if \.claude\/ is a folder; `cp -T` writes \.claude\/ itself\)/);
    expect(judge("cp -T a.ts b.ts", root).every((p) => p === undefined)).toBe(true);
    expect(judge("cp -T ROADMAP.md b.md", root).every((p) => p === undefined)).toBe(true);
  });

  it("refuses copying a folder's contents into one that holds protected places", () => {
    const root = project();
    for (const command of ["cp -r src/. ./", "rsync -a src/ ./", "rsync -a src/ .claude/"]) for (const p of judge(command, root)) expect(p, command).toBeTruthy();
    for (const command of ["rsync -av src/ dst/", "cp -R src/. dst/"]) for (const p of judge(command, root)) expect(p, command).toBeUndefined();
  });
});

describe("dd and sed's w (#226 round 13)", () => {
  it("reads the files a sed script writes, as sed reads it", () => {
    expect(sedScriptWrites("w ROADMAP.md")).toEqual(["ROADMAP.md"]);
    expect(sedScriptWrites("1,3{w a.txt\n}")).toEqual(["a.txt"]);
    expect(sedScriptWrites("s/a/b/gw out;x")).toEqual(["out;x"]);
    expect(sedScriptWrites("s|a|b|w x\nW y")).toEqual(["x", "y"]);
    expect(sedScriptWrites("/w/p;s/w/W/g")).toEqual([]);
    expect(sedScriptWrites("a\\\nw text\np")).toEqual([]);
    // Unsure, or runs a command: undefined.
    expect(sedScriptWrites("s/[/]/x/w y")).toBeUndefined();
    expect(sedScriptWrites("1e id")).toBeUndefined();
    expect(sedScriptWrites("s/a/b/e")).toBeUndefined();
  });

  it("refuses a dd operand bash may rewrite, and names it", () => {
    const root = project();
    expect(judge("dd if=a.ts o{f,f}=ROADMAP.md", root)[0]).toMatch(/may become another dd operand/);
    expect(judge("dd if=./*.ts of=out.bin", root)[0]).toMatch(/may become another dd operand/);
  });

  it("refuses sed -f and a script bash may rewrite, but not one sed would refuse whole", () => {
    const root = project();
    expect(judge("sed -f s.sed a.ts", root)[0]).toMatch(/script from a file/);
    expect(judge("sed -n --sandbox -f s.sed a.ts", root)[0]).toBeUndefined();
    expect(judge("sed -n 1* a.ts", root)[0]).toMatch(/where sed reads its script/);
    // BSD sed reads `-i s/a/b/` as a suffix and `./*.ts` as the script, which sed refuses before running.
    expect(judge("sed -i s/a/b/ ./*.ts", root)[0]).toBeUndefined();
    expect(judge("sed -i* s/a/b/ a.ts", root)[0]).toMatch(/may become an option of sed/);
    // BSD sed's `-i <suffix>`: a suffix bash may rewrite.
    expect(judge("sed -i ./*.bak s/a/b/ a.ts", root)[0]).toMatch(/backup suffix/);
  });
});

describe("a glob is judged against the protected name patterns (#226 round 13)", () => {
  it("derives the settings name from the settings rule", () => {
    expect(PROTECTED_NAMES).toContain(SETTINGS_NAME);
    expect(PROTECTED_NAMES).not.toContain("settings.local.json");
  });

  it("finds a name both patterns match, in the protected pattern's case", () => {
    expect(meetName("settings-*", SETTINGS_NAME)).toBe("settings-.json");
    expect(meetName("*", SETTINGS_NAME)).toBe("settings.json");
    expect(meetName("s?ttings.l*", SETTINGS_NAME)).toBe("settings.l.json");
    expect(meetName("r*", "ROADMAP.md")).toBe("ROADMAP.md");
    expect(meetName("*.ts", "ROADMAP.md")).toBeUndefined();
    expect(meetName("[x]*", "ROADMAP.md")).toBe("ROADMAP.md");
    expect(meetName("@(a)", ".git")).toBe(".git");
  });

  it("refuses a write through a glob that meets the settings pattern", () => {
    const root = project();
    for (const command of ["cp a.ts .claude/settings-*", "echo x > .claude/settingsX?json", "touch x; cp a.ts .claude/*.json"]) for (const p of judge(command, root)) expect(p, command).toBeTruthy();
  });
});

describe("an extglob is a glob (#226 round 13)", () => {
  it("counts @( !( +( *( ?( as globs in every check", () => {
    for (const w of ["@(R)OADMAP.md", "!(x)", "+(a)", "*(a)", "?(a)"]) {
      expect(mayExpand(w), w).toBe(true);
      expect(hasGlob(w), w).toBe(true);
      expect(extglobAt(w), w).toBe(0);
    }
    expect(mayStartWith("@(-x)", "-")).toBe(true);
    expect(componentRegex("@(R)OADMAP.md").test("ROADMAP.md")).toBe(true);
    expect(extglobAt("\u0001*(a)")).toBe(-1);
  });

  it("refuses a line Orchid cannot read in the hook, as the callback does", () => {
    const root = project();
    for (const command of ["echo x > @(R)OADMAP.md", "f(){ echo x > ROADMAP.md; }; f"]) for (const p of judge(command, root)) expect(p, command).toMatch(/could not read it \(\( inside a command\)/);
  });
});
