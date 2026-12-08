import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { credentialPath } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, pathInCommand, type PermissionContext } from "../../src/supervisor/permissions.js";
import { readOnlyProblem } from "../../src/supervisor/readonly.js";
import { runsProjectCode } from "../../src/supervisor/restricted.js";
import { globMatches, MATCH_CAP } from "../../src/shell/glob.js";
import { windowsPath, workingDirs } from "../../src/shell/walk.js";
import { tempDir } from "../helpers.js";

/**
 * #226 round 6: a glob word is judged by what it matches on disk (a match may be a link out of the
 * worktree), an option that moves a program to another folder moves its relative words with it,
 * the programs a configured list may run say whether they follow links, and grep's pattern is not
 * a path.
 */

const home = os.homedir();
const posix = process.platform !== "win32";
const judge = (p: string) => credentialPath(p, [], home);

function contexts(place: string): [string, PermissionContext][] {
  const roles: [string, PermissionContext][] = [
    ["orchestrator", { root: place, cwd: place }],
    ["worker", { agentId: "w", worktree: place, root: place, cwd: place }],
  ];
  return roles.flatMap(([role, ctx]) => [false, true].map((restricted): [string, PermissionContext] => [`${role}${restricted ? " (restricted)" : ""}`, { ...ctx, restricted }]));
}

function expectCredentialRefusal(tool: string, input: Record<string, unknown>, place: string, config: OrchidConfig = DEFAULT_CONFIG) {
  for (const [who, ctx] of contexts(place)) {
    const d = decidePermission(tool, input, ctx, config);
    expect(d, `${who}: ${JSON.stringify(input)}`).toMatchObject({ allow: false });
    expect((d as { reason: string }).reason, `${who}: ${JSON.stringify(input)}`).toContain("credentials");
  }
}

function expectAllowed(tool: string, input: Record<string, unknown>, place: string, config: OrchidConfig = DEFAULT_CONFIG, modes: boolean[] = [false, true]) {
  for (const [who, ctx] of contexts(place).filter(([, c]) => modes.includes(!!c.restricted))) expect(decidePermission(tool, input, ctx, config), `${who}: ${JSON.stringify(input)}`).toEqual({ allow: true });
}

/** `to` relative to `from` as a command word: with `/`, and on Windows also single-quoted with `\`. */
function relatives(from: string, to: string): string[] {
  const rel = path.relative(from, to);
  return posix ? [rel] : [rel.split(path.sep).join("/"), `'${rel}'`];
}

/**
 * A worktree as the round-5 review built it: in/netrclink to ~/.netrc, in/sshlink to ~/.ssh,
 * homelink to ~, a plain file in in/, src/ with a file, and a.md.
 */
function linkedPlace(): string {
  const place = tempDir();
  mkdirSync(path.join(place, "in"));
  mkdirSync(path.join(place, "src"));
  writeFileSync(path.join(place, "a.md"), "a\n");
  writeFileSync(path.join(place, "src", "x.ts"), "x\n");
  writeFileSync(path.join(place, "in", "plain.txt"), "p\n");
  symlinkSync(path.join(home, ".netrc"), path.join(place, "in", "netrclink"));
  symlinkSync(path.join(home, ".ssh"), path.join(place, "in", "sshlink"));
  symlinkSync(home, path.join(place, "homelink"));
  return place;
}

describe.skipIf(!posix)("a glob word is judged by what it matches on disk (#226 round 6)", () => {
  it("refuses a glob whose match is a link to a credential, wherever the glob is in the word", () => {
    const place = linkedPlace();
    for (const command of ["cat in/*", "cat in/n*", "cat in/*link", "cat i?/netrclink", "cat [i]n/netrclink", "cat */netrclink", "grep SECRET in/*", "grep -r SECRET in/*", "head -c 100 in/*", "sed -n p in/*", "tail in/[n]*", "cat < in/n*", "wc -c in/n*"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectCredentialRefusal("Bash", { command }, place);
    }
  });

  it("judges a match that is a folder by everything under it for a program that prints contents", () => {
    const place = linkedPlace();
    // in/s* matches in/sshlink, a link to ~/.ssh: grep reads the folder it is given.
    expect(pathInCommand("grep SECRET in/s*", place, judge)).toBeDefined();
    // ls only names it: the folder itself is judged, and ~/.ssh is a credential path itself.
    expect(pathInCommand("ls in/s*", place, judge)).toBeDefined();
    // A link to the home folder: the folder holds credentials, which grep reads and ls does not.
    expect(pathInCommand("grep SECRET home*", place, judge)).toBeDefined();
    expect(pathInCommand("ls home*", place, judge)).toBeUndefined();
  });

  it("lets a glob through whose matches stay inside, and a quoted glob, which bash does not expand", () => {
    const place = linkedPlace();
    for (const command of ["cat in/p*", "wc -l src/*.ts", "cat *.md", "ls src/*", "cat 'in/*'", "find . -name '*'", "grep -rn foo --include='*.ts' .", "cat \"in/n*\""]) expectAllowed("Bash", { command }, place);
  });

  it("judges the Glob tool's pattern by its matches, and stops at ** (the tool lists names and does not follow links)", () => {
    const place = linkedPlace();
    for (const pattern of ["i?/sshlink/*", "*/sshlink/*", "in/n*", "*/netrclink"]) expectCredentialRefusal("Glob", { pattern }, place);
    for (const pattern of ["**/*.ts", "src/*.ts", "in/p*", "**/*"]) expectAllowed("Glob", { pattern }, place);
  });

  it("counts a glob over the match cap, or one it cannot read, as reaching anywhere", () => {
    const place = tempDir();
    mkdirSync(path.join(place, "many"));
    for (let i = 0; i <= MATCH_CAP; i++) writeFileSync(path.join(place, "many", `f${i}.txt`), "");
    expect(globMatches(path.join(place, "many", "*"))).toBeUndefined();
    expect(pathInCommand("cat many/*", place, () => undefined)).toMatch(/many/);
    expect(globMatches(path.join(place, "many", "f1.txt"))).toEqual([path.join(place, "many", "f1.txt")]);
    expect(globMatches(path.join(place, "nothing", "*"))).toContain(path.join(place, "nothing", "*"));
  });

  it("matches as bash does: ?, [...], [!...], dot files, and ** as any depth without following links", () => {
    const place = linkedPlace();
    mkdirSync(path.join(place, "src", "deep"));
    writeFileSync(path.join(place, "src", "deep", "y.ts"), "");
    writeFileSync(path.join(place, ".hidden"), "");
    const at = (...p: string[]) => path.join(place, ...p);
    // The matches; the rest are the folders reached with the rest of the pattern, judged by their literal part.
    const matched = (p: string) => globMatches(p)!.filter((m) => !/[*?[]/.test(m)).sort();
    expect(matched(at("i?", "n*"))).toEqual([at("in", "netrclink")]);
    expect(globMatches(at("i?", "n*"))).toContain(at("in", "n*"));
    expect(matched(at("[!s]n", "plain.*"))).toEqual([at("in", "plain.txt")]);
    expect(matched(at(".h*"))).toEqual([at(".hidden")]);
    expect(matched(at("**", "*.ts"))).toEqual([at("src", "deep", "y.ts"), at("src", "x.ts")]);
    // The Glob tool's reading: ** is not walked.
    expect(globMatches(at("**", "*.ts"), { names: true })!.filter((m) => !m.includes("\u0001"))).toEqual([at("**", "*.ts")]);
  });
});

describe("options that move a program to another folder move its words too (#226 round 6)", () => {
  const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: ["git", "make", "tar", "npm"], workerBash: ["git", "make", "tar", "npm"] };

  it("reads git -C (stacking), --work-tree and --git-dir, make, tar and npm's folder options", () => {
    // The folders as this OS writes them: Git Bash's `/w/p` is `W:\\p` on Windows.
    const at = windowsPath("/w/p");
    expect(workingDirs(["git", "-C", "src", "diff", "x"], at)).toEqual([at, windowsPath("/w/p/src")]);
    expect(workingDirs(["git", "-C", "src", "-C", "..", "diff"], at)).toEqual([at, windowsPath("/w/p/src"), windowsPath("/w/p/src/..")]);
    expect(workingDirs(["git", "--work-tree=..", "--git-dir", "g", "diff"], at)).toEqual([at, windowsPath("/w/p/.."), windowsPath("/w/p/g")]);
    expect(workingDirs(["make", "-C", "a", "-Cb", "--directory=c"], at)).toEqual([at, windowsPath("/w/p/a"), windowsPath("/w/p/a/b"), windowsPath("/w/p/a/b/c")]);
    expect(workingDirs(["make", "--dir", "a"], at)).toEqual([at, windowsPath("/w/p/a")]);
    expect(workingDirs(["tar", "-cf", "x.tar", "-C", "/etc", "y"], at)).toEqual([at, windowsPath("/etc")]);
    expect(workingDirs(["npm", "--prefix", "sub", "test"], at)).toEqual([at, windowsPath("/w/p/sub")]);
    expect(workingDirs(["npm", "-C", "sub", "test"], at)).toEqual([at, windowsPath("/w/p/sub")]);
    // A bundle is read as the program reads it (round 7, src/shell/options.ts): -C takes the rest of
    // its word, or the next word; tar's old style takes the words after the bundle in order.
    expect(workingDirs(["tar", "-xCf", "d", "a.tar"], at)).toEqual([at, windowsPath("/w/p/f")]);
    expect(workingDirs(["make", "-kC", "d"], at)).toEqual([at, windowsPath("/w/p/d")]);
    expect(workingDirs(["tar", "xCf", "d", "a.tar"], at)).toEqual([at, windowsPath("/w/p/d")]);
    // A letter the table does not list before it, or no value: which folder is not sure.
    expect(workingDirs(["make", "-ZC", "d"], at)).toContain("\0unknown");
    expect(workingDirs(["tar", "-xC"], at)).toContain("\0unknown");
    expect(workingDirs(["cat", "-C", "x"], at)).toEqual([at]);
    expect(workingDirs(["tar", "-czf", "x.tgz", "src"], at)).toEqual([at]);
  });

  it("refuses a relative path that reaches a credential only from the folder git, make, tar or npm moves to", () => {
    const place = linkedPlace();
    // As an agent writes it for Git Bash: with `/` (an unquoted `\` there is an escape, so
    // `..\x` is `..x`), and on Windows also quoted with `\`, which Git Bash passes as written.
    for (const rel of relatives(path.join(place, "src"), path.join(home, ".netrc"))) {
      for (const command of [`git -C src diff ${rel} /dev/null`, `git -C src diff --stat ${rel} /dev/null`, `git -C in -C ../src diff ${rel} /dev/null`, `git --work-tree=src diff ${rel}`, `make -C src -f ${rel}`, `make --directory=src -f ${rel}`, `tar -C src -cf /dev/null ${rel}`, `npm --prefix src run x ${rel}`]) {
        expect(pathInCommand(command, place, judge), command).toBeDefined();
        expectCredentialRefusal("Bash", { command }, place, config);
      }
    }
  });

  it("counts every relative word as reaching anywhere when the folder cannot be placed", () => {
    const place = linkedPlace();
    expect(pathInCommand("tar -xC", place, () => undefined)).toBeDefined();
    expect(pathInCommand("make -ZC d all", place, () => undefined)).toBeDefined();
    expect(pathInCommand("git -C src status", place, () => undefined)).toBeUndefined();
  });

  it("judges a folder git diff is given by everything under it: outside the work tree git compares it without --no-index", () => {
    const place = linkedPlace();
    for (const relHome of relatives(place, home)) {
      expect(pathInCommand(`git diff ${relHome} /dev/null`, place, judge), relHome).toBeDefined();
      expect(pathInCommand(`git diff --no-index ${relHome} /dev/null`, place, judge), relHome).toBeDefined();
    }
    expect(pathInCommand("git diff src", place, judge)).toBeUndefined();
    expectAllowed("Bash", { command: "git diff src" }, place, config, [false]);
  });
});

describe("the programs a configured list may run say whether they follow links (#226 round 6)", () => {
  const follows = ["zip -r out.zip src", "zip out.zip src", "tar -chf out.tar src", "tar --dereference -cf out.tar src", "bsdtar -cLf out.tar src", "cp -rL src out", "cp -r --dereference src out", "cp -r src out", "cp -R --dereference src out", "rsync -rL src/ out/", "rsync -rk src/ out/", "rsync -rK src/ out/", "rsync -r --copy-links src/ out/", "rsync -r --copy-dirlinks src/ out/", "rsync -r --copy-unsafe-links src/ out/", "tree -l src"];
  const stays = ["zip -ry out.zip src", "zip -r --symlinks out.zip src", "tar -cf out.tar src", "bsdtar -cf out.tar src", "cp -R src out", "cp -a src out", "cp -RP src out", "rsync -r src/ out/", "rsync -a src/ out/", "tree src"];

  it("counts a folder given to one that follows links as reaching anywhere", () => {
    const place = linkedPlace();
    const nothing = () => undefined;
    for (const command of follows) expect(pathInCommand(command, place, nothing), command).toMatch(/follows the links/);
    for (const command of stays) expect(pathInCommand(command, place, nothing), command).toBeUndefined();
  });
});

describe("grep's and rg's pattern is not a path (#226 round 6)", () => {
  it("lets a pattern that looks like a home path through", () => {
    const place = linkedPlace();
    for (const command of ["grep -n '~' a.md", "grep -rn '~/' src", "grep -rn / src", "grep -rn '/home' src", "grep -e '~' a.md", "grep --regexp=/ -r src", "grep -rn -e '~/.ssh' src", "grep -A 2 '~/.netrc' a.md", "rg -n '~' src", "rg /home src", "rg -g '*.ts' '~/.ssh' src", "rg -e '~' src"]) {
      expect(pathInCommand(command, place, judge), command).toBeUndefined();
      expectAllowed("Bash", { command }, place);
    }
  });

  it("still judges the files and folders, -f's file, every operand after -e, and every word of an option Orchid does not know", () => {
    const place = linkedPlace();
    for (const command of ["grep -f ~/.netrc a.md", "grep --file=in/netrclink a.md", "grep -e x ~/.ssh", "grep -e x -r ~", "grep -- x ~/.ssh", "grep x in/netrclink", "rg --files ~/.ssh", "rg -e x ~", "rg -f in/netrclink", "rg x ~/.ssh", "grep --weird '~/.ssh' a.md", "rg --no-weird '~/.ssh' src"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
    }
  });
});

describe("refusals name what to do instead, and find runs no program (#226 round 6)", () => {
  it("names --no-dereference in the refusal of a folder diff", () => {
    const place = linkedPlace();
    for (const [, ctx] of contexts(place)) {
      const d = decidePermission("Bash", { command: "diff -r src in" }, ctx, DEFAULT_CONFIG);
      expect((d as { reason: string }).reason).toContain("add --no-dereference to compare folders without following links");
    }
    expectAllowed("Bash", { command: "diff -r --no-dereference src in" }, place);
  });

  it("refuses every find primary that runs a program, so find is read-only, not a runner", () => {
    for (const args of [["-exec", "cat", "{}", ";"], ["-execdir", "cat", "{}", "+"], ["-ok", "rm", "{}", ";"], ["-okdir", "rm", "{}", ";"], ["(", "-name", "x", "-exec", "cat", "{}", ";", ")"], ["-name", "x", "-o", "-exec", "id", ";"], ["!", "-exec", "id", ";"], ["-fprint", "x"], ["-fls", "x"], ["-delete"], ["-D", "tree"]]) {
      expect(readOnlyProblem(["find", ".", ...args]), args.join(" ")).toBeDefined();
    }
    expect(runsProjectCode(["find", ".", "-name", "x"])).toBe(false);
    const place = linkedPlace();
    expectAllowed("Bash", { command: "find src -type f -name '*.ts'" }, place);
  });
});
