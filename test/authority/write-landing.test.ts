import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { programWrites, sedScriptWrites, WRITERS } from "../../src/authority/writes.js";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { PROTECTED_NAMES, SETTINGS_NAME } from "../../src/authority/paths.js";
import { componentRegex, extglobAt, hasGlob, mayExpand, mayStartWith, meetName } from "../../src/shell/glob.js";
import { readings } from "../../src/shell/options.js";
import { readOnlyProblem } from "../../src/supervisor/readonly.js";
import { shq, tempDir } from "../helpers.js";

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
    expect(judge("cp settings.json .claude/", root)[0]).toMatch(/writes \.claude\/settings\.json \(where it lands in \.claude\/\)/);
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

/** A word as the write table takes it: its text, and a glob source with nothing quoted. */
const w = (text: string) => ({ text, source: text });
const writes = (command: string) => {
  const [name, ...args] = command.split(" ");
  const out = programWrites(name!, args.map(w));
  return typeof out === "string" ? out : out.map((x) => x.text);
};

describe("one table of what each program writes (#226 round 14, #317 class 5)", () => {
  it("reads the outputs readonly.ts treated as writes, and the archivers', in one place", () => {
    expect(writes("sort -o out a")).toEqual(["out"]);
    expect(writes("sort a --out=out")).toEqual(["out"]);
    expect(writes("sort -oout a")).toEqual(["out"]);
    expect(writes("sort -T tmp a")).toEqual(["tmp/x"]);
    expect(writes("uniq a b")).toEqual(["b"]);
    expect(writes("uniq -f 1 a")).toEqual([]);
    expect(programWrites("uniq", [{ text: "./*.txt", source: "./*.txt" }])).toEqual([{ text: "./*.txt", source: "./*.txt" }]);
    expect(writes("find . -fprint a -fprint0 b -fls c -fprintf d %p")).toEqual(["a", "b", "c", "d"]);
    expect(writes("find . -exec cp a.ts b.ts ;")).toEqual(expect.arrayContaining(["b.ts"]));
    expect(writes("find . -exec cp {} b.ts ;")).toMatch(/writes \{\}/);
    expect(writes("find . -exec sh -c x ;")).toMatch(/runs a command Orchid can't read/);
    expect(programWrites("find", ["-execdir", "cp", "a", "b", ";"].map(w))).toEqual(expect.arrayContaining([expect.objectContaining({ text: "b", unplaced: true })]));
    expect(writes("tree -o out src")).toEqual(["out"]);
    expect(new Set(writes("tar -cf o.tar src"))).toEqual(new Set(["o.tar"]));
    expect(writes("tar cf o.tar src")).toContain("o.tar");
    expect(writes("tar --append --file=o.tar a")).toContain("o.tar");
    expect(writes("tar -xf o.tar")).toEqual([]);
    expect(writes("tar -cf - src")).toEqual([]);
    expect(writes("gtar -g snap -cf - src")).toEqual(["snap"]);
    expect(new Set(writes("bsdtar -cf o.tar src"))).toEqual(new Set(["o.tar"]));
    expect(writes("zip out a.ts")).toEqual(["out", "out.zip"]);
    expect(writes("zip -r o.zip src -x *.o")).toEqual(["o.zip"]);
    expect(writes("zip -x *.o -r o.zip src")).toEqual(["o.zip"]);
    expect(writes("zip -r o.zip src -O p.zip")).toEqual(["o.zip", "p.zip"]);
    expect(writes("xxd a b")).toEqual(["b"]);
    expect(writes("xxd -c 8 a b")).toEqual(["b"]);
    expect(writes("xxd -cols 8 a b")).toEqual(["b"]);
    expect(writes("patch a p.diff")).toEqual(["a"]);
    expect(writes("patch -o out a p.diff")).toEqual(["out"]);
    expect(writes("patch -p1 -i p.diff")).toMatch(/files a patch names/);
    expect(writes("patch --dry-run -p1 -i p.diff")).toEqual([]);
    expect(writes("tee -a a b")).toEqual(["a", "b"]);
    expect(writes("truncate -s 0 a")).toEqual(["a"]);
    expect(writes("touch a")).toEqual([]);
    expect(writes("ed a")).toEqual(["a"]);
  });

  it("is the read-only checks' knowledge of writes too", () => {
    expect(readOnlyProblem(["uniq", "a", "ROADMAP.md"])).toMatch(/would write ROADMAP\.md/);
    expect(readOnlyProblem(["uniq", "./*.txt"])).toMatch(/several names/);
    expect(readOnlyProblem(["uniq", "-c", "./a.txt"])).toBeUndefined();
    expect(Object.keys(WRITERS)).toEqual(expect.arrayContaining(["cp", "mv", "ln", "install", "rsync", "dd", "sed", "tee", "truncate", "sort", "uniq", "find", "tree", "tar", "bsdtar", "zip"]));
  });
});

describe("rsync -R and --files-from (#226 round 14, blocker 1)", () => {
  it("lands each source's path after its last /./, or all of it, under the target", () => {
    const root = project();
    for (const command of [
      "rsync --relative src/./.claude/settings.json .",
      "rsync -R src/./.claude/settings.json ./",
      "rsync -vR src/./.claude/settings.json .",
      "rsync --rel src/./.claude/settings.json .",
      "rsync -aR src/./.claude ./",
      "rsync -R ./.claude/settings.json docs",
      "rsync -R ./src/../.claude/settings.json docs",
      "rsync --files-from=list src .",
      "rsync --files-from list src .",
    ]) {
      for (const p of judge(command, root)) expect(p, command).toBeTruthy();
    }
    for (const command of ["rsync -R src/./a.ts out/", "rsync -t a.ts out/", "rsync --files-from=list src out/"]) for (const p of judge(command, root)) expect(p, command).toBeUndefined();
  });

  it("reads -R as --relative, not as recursive", () => {
    const root = project();
    // Not recursive: src/ is skipped as a folder, so nothing is written whole.
    for (const p of judge("rsync -R a.ts out/", root)) expect(p).toBeUndefined();
  });
});

describe("the disk rule: a copy to a name that is no folder writes that name alone (#226 round 14)", () => {
  it("passes the everyday copies and a protected file copied out", () => {
    const root = project();
    mkdirSync(path.join(root, "dist"));
    writeFileSync(path.join(root, "src", "s.ts"), "x\n");
    for (const command of [
      "cp ROADMAP.md ROADMAP.md.bak",
      "cp ROADMAP.md docs/roadmap-old.md",
      "cp orchid.config.json orchid.config.json.bak",
      "cp -r src/* dist/",
      "cp -R src/* dist/",
      "cp .claude/settings.json settings-copy.json",
      "mv a.ts b.ts",
    ]) {
      for (const p of judge(command, root)) expect(p, command).toBeUndefined();
    }
  });

  it("judges a folder's landings by the names its glob matches now, and a link by where it leads", () => {
    const root = project();
    symlinkSync(".claude", path.join(root, "lc"));
    symlinkSync(".", path.join(root, "dot"));
    writeFileSync(path.join(root, "src", "ROADMAP.md"), "x\n");
    for (const command of ["cp -R src/* .", "cp settings.json lc", "cp ROADMAP.md dot/", "cp ./R* dot/"]) for (const p of judge(command, root)) expect(p, command).toBeTruthy();
    // Round 16: ROADMAP.md is the checkout's own only at its top; docs/ROADMAP.md is the project's file.
    for (const command of ["cp -R src/* docs/", "cp ./R* docs/"]) for (const p of judge(command, root)) expect(p, command).toBeUndefined();
  });

  it("does not judge ROADMAP.md or orchid.config.json by name outside the project", () => {
    const root = project();
    const away = tempDir();
    for (const command of [`cp a.ts ${shq(away)}/ROADMAP.md`, `echo x > ${shq(away)}/orchid.config.json`]) for (const p of judge(command, root)) expect(p, command).toBeUndefined();
    for (const command of [`cp a.ts ${shq(away)}/.claude/settings.json`]) for (const p of judge(command, root)) expect(p, command).toBeTruthy();
  });

  it("names a candidate bash makes without dotglob first, and says when one needs dotglob", () => {
    const root = project();
    expect(judge("tee ./*", root)[0]).toMatch(/may be \.\/orchid\.config\.json once bash expands it\./);
    expect(judge("tee docs/*", root)[0]).toMatch(/may be docs\/\.git once bash expands it with dotglob on/);
    expect(judge("tee src/*/config", root)[0]).toMatch(/may be src\/\.git\/config once bash expands it with dotglob on/);
  });
});
