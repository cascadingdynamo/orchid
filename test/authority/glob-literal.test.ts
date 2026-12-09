import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { credentialPath } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, pathHitInCommand, pathInCommand, recursiveReader, type PermissionContext } from "../../src/supervisor/permissions.js";
import { componentRegex, DIR_CAP, globEscape, globMatches, globUnescape, LIT, MATCH_CAP } from "../../src/shell/glob.js";
import { mayHave, normalizeArgs, optionTable, readOptions, surelyHas } from "../../src/shell/options.js";
import { parseShell, type Command } from "../../src/shell/shell.js";
import { UNKNOWN, windowsPath, workingDirs } from "../../src/shell/walk.js";
import { bashPath, tempDir } from "../helpers.js";

/**
 * #226 round 7: brackets never build a regex that can throw or match less than bash; a word's
 * quoted characters are literal (carried from the shell reader as a glob source), so a path that
 * only holds `[`, `?`, `*`, `{` or `$` is judged as that file, where it leads; any unquoted `[`
 * makes a glob; `.` and `..` are candidates; git reading its whole work tree; and one option reader
 * per program (zip, tar).
 */

const home = os.homedir();
const posix = process.platform !== "win32";
const judge = (p: string) => credentialPath(p, [], home);
const netrc = path.join(home, ".netrc");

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

function expectAllowed(tool: string, input: Record<string, unknown>, place: string, config: OrchidConfig = DEFAULT_CONFIG) {
  for (const [who, ctx] of contexts(place)) expect(decidePermission(tool, input, ctx, config), `${who}: ${JSON.stringify(input)}`).toEqual({ allow: true });
}

/** A worktree (its own name given, so it may hold a `[1]`) with links whose names hold glob characters, each to ~/.netrc, and in/netrclink, in/sshlink, homelink. */
function oddPlace(name = "wt"): string {
  const place = path.join(tempDir(), name);
  mkdirSync(path.join(place, "e"), { recursive: true });
  mkdirSync(path.join(place, "in"));
  mkdirSync(path.join(place, "src"));
  writeFileSync(path.join(place, "a.md"), "a\n");
  writeFileSync(path.join(place, "e", "n"), "");
  writeFileSync(path.join(place, "in", "plain.txt"), "p\n");
  for (const n of ["[n]etrc", "q?", "*star", "{x}", "$x", "{a,b}"]) symlinkSync(netrc, path.join(place, "e", n));
  symlinkSync(netrc, path.join(place, "in", "netrclink"));
  symlinkSync(path.join(home, ".ssh"), path.join(place, "in", "sshlink"));
  symlinkSync(home, path.join(place, "homelink"));
  return place;
}

describe("a bracket expression never throws and never matches less than bash (#226 round 7)", () => {
  it("builds a regex for any bracket, POSIX classes, bad ranges and nested ] included, that matches what bash may", () => {
    for (const [pattern, name] of [
      ["[[:alpha:]]etrclink", "netrclink"],
      ["[[=n=]]etrclink", "netrclink"],
      ["[[.n.]]etrclink", "netrclink"],
      ["[z-a]etrclink", "netrclink"],
      ["[]n]etrclink", "netrclink"],
      ["[!]]etrclink", "netrclink"],
      ["[n\\]k", "nk"],
      ["netrclin[\\]k]", "netrclink"],
      ["[[:alnum:]]*", "netrclink"],
      ["[^a]etrclink", "netrclink"],
    ]) {
      expect(() => componentRegex(pattern!), pattern).not.toThrow();
      expect(componentRegex(pattern!).test(name!), pattern).toBe(true);
    }
    // An unclosed `[` is literal.
    expect(componentRegex("[n").test("[n")).toBe(true);
    expect(componentRegex("[n").test("n")).toBe(false);
    // A marked (quoted) bracket is literal too.
    expect(componentRegex(globEscape("[n]etrc")).test("[n]etrc")).toBe(true);
    expect(componentRegex(globEscape("[n]etrc")).test("netrc")).toBe(false);
  });

  it.skipIf(!posix)("refuses `[z-a]` and POSIX classes reaching a credential, in Bash and the Glob tool, and never throws", () => {
    const place = oddPlace();
    for (const command of ["cat in/[z-a]etrclink", "cat in/[[:alpha:]]etrclink", "cat in/[[=n=]]etrclink", "cat in/[[.n.]]etrclink", "grep x in/[[:alnum:]]*", "cat in/[[:alpha:]]shlink/id_rsa", "cat < in/[[:alpha:]]etrclink"]) {
      expect(() => decidePermission("Bash", { command }, contexts(place)[0]![1], DEFAULT_CONFIG), command).not.toThrow();
      expectCredentialRefusal("Bash", { command }, place);
    }
    for (const pattern of ["in/[z-a]*", "in/[[:alpha:]]etrclink", "in/[[:alpha:]]shlink/*"]) {
      expect(() => decidePermission("Glob", { pattern }, contexts(place)[0]![1], DEFAULT_CONFIG), pattern).not.toThrow();
      expectCredentialRefusal("Glob", { pattern }, place);
    }
    // A bracket that matches only harmless names stays allowed.
    expectAllowed("Bash", { command: "cat in/[p]lain.txt" }, place);
    expectAllowed("Glob", { pattern: "src/[z-a]*" }, place);
  });

  it.skipIf(!posix)("refuses a `cd` into a bracket glob: the folder it lands in is unknown", () => {
    const place = oddPlace();
    for (const command of ["cd in/[[:alpha:]]shlink && cat id_rsa", "cd in/[s]shlink && cat id_rsa"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expect(pathInCommand(command.replace("cd ", "true "), place, () => undefined), command).toBeUndefined();
      expect(pathInCommand(command, place, () => undefined), command).toMatch(/cannot follow/);
      for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command }, ctx, DEFAULT_CONFIG).allow, `${who}: ${command}`).toBe(false);
    }
  });
});

describe.skipIf(!posix)("a quoted or escaped character is literal, never a glob (#226 round 7)", () => {
  it("judges a link whose name holds [ ] ? * { } or $ as the file it leads to, through Read, cat, grep -r and quoted forms", () => {
    const place = oddPlace();
    for (const name of ["[n]etrc", "q?", "*star", "{x}", "$x", "{a,b}"]) {
      expectCredentialRefusal("Read", { file_path: `e/${name}` }, place);
      expectCredentialRefusal("Read", { file_path: path.join(place, "e", name) }, place);
      const quoted = `'e/${name}'`;
      for (const command of [`cat ${quoted}`, `grep -r SECRET ${quoted}`, `head ${quoted}`, `cat "e/${name.replace(/\$/g, "\\$")}"`]) {
        expect(pathInCommand(command, place, judge), command).toBeDefined();
        expectCredentialRefusal("Bash", { command }, place);
      }
    }
    for (const command of ["cat e/\\*star", "cat e/q\\?", "cat e/\\[n\\]etrc", "cat e/\\{x\\}", "cat e/\\$x"]) expectCredentialRefusal("Bash", { command }, place);
  });

  it("reads a word that mixes quoted and unquoted characters: only the unquoted ones are globs", () => {
    const place = oddPlace();
    for (const command of ["cat e/'[n]'*", "cat e/\\[n\\]*", "cat e/\"[n]\"etr?", "cat e/'*'s*", "cat e/q\\?*", "cat e/\\**", "cat e/'q'?"]) expectCredentialRefusal("Bash", { command }, place);
    // The shell reader marks exactly the quoted characters.
    const word = (command: string) => (parseShell(command) as { ok: true; script: { list: { pipelines: { items: Command[] }[] } } }).script.list.pipelines[0]!.items[0]!.words[1]!;
    expect(word("cat e/'[n]'*").source).toBe(`e/${LIT}[n${LIT}]*`);
    expect(word("cat e/\\*").source).toBe(`e/${LIT}*`);
    expect(word('cat "a b"/x').source).toBe("a b/x");
    expect(globUnescape(word("cat e/'[n]'*").source)).toBe("e/[n]*");
  });

  it("resolves a worktree whose own path holds [1] as a literal folder", () => {
    const place = oddPlace("w[1]");
    for (const command of ["cat in/*", "cat in/netrclink", "cat i?/netrclink", "cat ./in/n*"]) expectCredentialRefusal("Bash", { command }, place);
    expectCredentialRefusal("Read", { file_path: "in/netrclink" }, place);
    expectCredentialRefusal("Read", { file_path: path.join(place, "in", "netrclink") }, place);
    expectCredentialRefusal("Glob", { pattern: "in/*" }, place);
    for (const command of ["cat a.md", "ls", "cat in/p*", "grep -rn foo ."]) expectAllowed("Bash", { command }, place);
    expectAllowed("Read", { file_path: "a.md" }, place);
    expectAllowed("Grep", { pattern: "x", path: "in" }, place);
  });

  it("makes any unquoted [ a glob, whatever the bracket holds (quoted spaces and metacharacters)", () => {
    const place = oddPlace();
    for (const command of ["cat in/['n ']etrclink", "cat in/[n';']etrclink", "cat in/[n\\ ]etrclink", "cat in/[n\\;]etrclink", "cat in/[n\"|\"]etrclink"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectCredentialRefusal("Bash", { command }, place);
    }
  });

  it("lets a quoted bracket that names nothing through (a sed script is not a path)", () => {
    const place = oddPlace();
    expectAllowed("Bash", { command: "sed -n '/[[:alpha:]]/p' a.md" }, place);
    expectAllowed("Bash", { command: "cat 'in/*'" }, place);
  });
});

describe.skipIf(!posix)("`.` and `..` are candidates of a glob component (#226 round 7)", () => {
  it("refuses a glob that reaches a credential through `..`, as bash 5.1 or globskipdots off reads it", () => {
    const place = oddPlace();
    mkdirSync(path.join(place, "src", "deep"));
    const secret = path.join(place, "secret");
    writeFileSync(secret, "s\n");
    const guard = (p: string) => credentialPath(p, [secret], home);
    for (const command of ["cat src/.?/secret", "cat src/deep/.?/.?/secret", "cat src/.*/secret", "cat src/.[.]/secret", "cat src/deep/.[.]/../secret"]) {
      expect(pathInCommand(command, place, guard), command).toBeDefined();
    }
    for (const command of ["cat src/*/secret", "cat src/?/secret"]) expect(pathInCommand(command, place, guard), command).toBeUndefined();
    const src = globEscape(path.join(place, "src"));
    expect(globMatches(src + "/.?")).toContain(globEscape(path.join(place, "src") + "/.."));
    expect(globMatches(src + "/.[.]")).toContain(globEscape(path.join(place, "src") + "/.."));
    // `*` never matches `.` or `..` (bash's dotglob does not either).
    expect(globMatches(src + "/*")).not.toContain(globEscape(path.join(place, "src") + "/.."));
  });
});

describe.skipIf(!posix)("git reading its whole work tree (#226 round 7)", () => {
  const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: ["git"], workerBash: ["git"] };
  it("judges every folder git runs in or is moved to by everything under it with --untracked, --no-exclude-standard, grep, diff or --work-tree", () => {
    const place = oddPlace();
    const toHome = bashPath(path.relative(place, home));
    for (const command of [
      `git --work-tree=${toHome} grep --untracked -h . -- :/`,
      "git -C homelink grep --untracked SECRET",
      "git --work-tree=homelink grep --no-exclude-standard SECRET",
      "git --work-tree=homelink grep SECRET",
      "git --work-tree=homelink status",
      `git -C ${toHome} grep --untr SECRET`,
    ]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command }, ctx, config).allow, `${who}: ${command}`).toBe(false);
    }
    for (const command of ["git grep --untracked SECRET", "git grep foo", "git diff", "git status", "git -C src status"]) expect(pathInCommand(command, place, judge), command).toBeUndefined();
    // git's environment and -c forms of the work tree are refused before this: a line that runs git sets no variables.
    for (const command of ["GIT_WORK_TREE=homelink git grep -h .", "export GIT_WORK_TREE=homelink; git grep -h .", "GIT_DIR=homelink/.git git grep -h .", "git -c core.worktree=homelink grep -h ."]) {
      for (const [who, ctx] of contexts(place)) expect(decidePermission("Bash", { command }, ctx, config).allow, `${who}: ${command}`).toBe(false);
    }
    expect(recursiveReader(["git", "grep", "--untracked", "x"])).toBe(true);
    expect(recursiveReader(["git", "log"])).toBe(false);
  });
});

describe("one option reader per program (#226 round 7)", () => {
  it("expands tar's old-style bundle, values in order", () => {
    expect(normalizeArgs(optionTable("tar"), ["chf", "o.tar", "in"])).toEqual(["-c", "-h", "-f", "o.tar", "in"]);
    expect(normalizeArgs(optionTable("tar"), ["cfC", "o.tar", "d", "x"])).toEqual(["-c", "-f", "o.tar", "-C", "d", "x"]);
    expect(normalizeArgs(optionTable("bsdtar"), ["cLf", "o.tar", "in"])).toEqual(["-c", "-L", "-f", "o.tar", "in"]);
    expect(normalizeArgs(optionTable("zip"), ["r", "o.zip"])).toEqual(["r", "o.zip"]);
  });

  it("never reads an option's value as an option: zip -n -y stores what links lead to", () => {
    for (const args of [["-r", "-n", "-y", "o.zip", "in"], ["-r", "-b", "-y", "o.zip", "in"], ["-r", "-b-y", "o.zip", "in"], ["-r", "-P", "-y", "o.zip", "in"], ["-r", "-t", "-y", "o.zip", "in"], ["-r", "-tt", "-y", "o.zip", "in"], ["-r", "-O", "-y", "o.zip", "in"], ["-r", "-Z", "-y", "o.zip", "in"], ["-r", "-x", "-y", "o.zip", "in"], ["-r", "o.zip", "in", "-x", "-y"], ["-r", "-i", "-y", "o.zip", "in"], ["-r", "--temp-path", "-y", "o.zip", "in"], ["-r", "-sy", "o.zip", "in"], ["-r", "--", "o.zip", "in", "-y"], ["-r", "--s", "o.zip", "in"]]) {
      expect(surelyHas("zip", args, ["-y", "--symlinks"]), args.join(" ")).toBe(false);
    }
    for (const args of [["-ry", "o.zip", "in"], ["-r", "-y", "o.zip", "in"], ["-r", "o.zip", "in", "-y"], ["-r", "--symlinks", "o.zip", "in"], ["-r", "--sym", "o.zip", "in"], ["-r", "-qy", "o.zip", "in"], ["-r", "-X-", "-y", "o.zip", "in"]]) {
      expect(surelyHas("zip", args, ["-y", "--symlinks"]), args.join(" ")).toBe(true);
    }
  });

  it("reads tar's and make's folder options through the same reader", () => {
    // The folders as this OS writes them: Git Bash's `/w/p` is `W:\\p` on Windows.
    const at = windowsPath("/w/p");
    expect(workingDirs(["tar", "cfC", "o.tar", "d", "x"], at)).toEqual([at, windowsPath("/w/p/d")]);
    expect(workingDirs(["tar", "-xCf", "d", "a.tar"], at)).toEqual([at, windowsPath("/w/p/f")]);
    expect(workingDirs(["make", "-kC", "d"], at)).toEqual([at, windowsPath("/w/p/d")]);
    // A letter make's table does not list before -C: which word is its value is not sure.
    expect(workingDirs(["make", "-ZC", "d"], at)).toContain(UNKNOWN);
    expect(mayHave("tar", ["chf", "o.tar", "in"], ["-h"])).toBe(true);
    expect(mayHave("tar", ["-cf", "-h", "in"], ["-h"])).toBe(false);
    expect(readOptions("cat", ["-n"])).toBeUndefined();
  });

  it.skipIf(!posix)("counts zip -r -n -y, tar chf and bsdtar cLf as following links, and zip -@ / tar -T as reading names Orchid cannot see", () => {
    const place = oddPlace();
    const nothing = () => undefined;
    for (const command of ["zip -r -n -y out.zip in", "zip -r -b -y out.zip in", "zip -r -x -y out.zip in", "tar chf o.tar in", "tar hcf o.tar in", "bsdtar cLf o.tar in"]) expect(pathInCommand(command, place, nothing), command).toMatch(/follows the links/);
    for (const command of ["zip -ry out.zip src", "zip -r out.zip src -y", "tar cf o.tar src", "bsdtar cf o.tar src"]) expect(pathInCommand(command, place, nothing), command).toBeUndefined();
    for (const command of ["zip -r -@ out.zip -y", "tar -cf o.tar -T list.txt", "tar --files-from=list.txt -cf o.tar", "rsync -r --files-from=list.txt . out/"]) expect(pathInCommand(command, place, nothing), command).toMatch(/list Orchid cannot see/);
  });
});

describe.skipIf(!posix)("a glob over the cap is refused for what it is, not as a credential (#226 round 7)", () => {
  it("names the cap and the way around it, without the credential wording", () => {
    const place = tempDir();
    mkdirSync(path.join(place, "many"));
    for (let i = 0; i <= MATCH_CAP; i++) writeFileSync(path.join(place, "many", `f${i}.txt`), "");
    expect(pathHitInCommand("cat many/*", place, () => undefined)).toMatchObject({ kind: "glob" });
    for (const [who, ctx] of contexts(place)) {
      const d = decidePermission("Bash", { command: "cat many/*" }, ctx, DEFAULT_CONFIG) as { allow: boolean; reason: string };
      expect(d.allow, who).toBe(false);
      expect(d.reason, who).toContain(`the glob many/* matches more than ${MATCH_CAP} entries`);
      expect(d.reason, who).toContain("name the folder or use the Grep/Glob tool");
      expect(d.reason, who).not.toContain("credentials");
    }
    expect(DIR_CAP).toBeGreaterThan(0);
  });
});
