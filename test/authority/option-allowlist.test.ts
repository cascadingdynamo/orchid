import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { credentialPath } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, pathHitInCommand, pathInCommand, type PermissionContext } from "../../src/supervisor/permissions.js";
import { componentRegex, globEscape, globMatches } from "../../src/shell/glob.js";
import { readOptions, unallowedOption } from "../../src/shell/options.js";
import { parseShell, type Command } from "../../src/shell/shell.js";
import { tempDir } from "../helpers.js";

/**
 * #226 round 8: the programs a configured list may run (zip, tar, gtar, bsdtar, cp, rsync, tree)
 * are read by an allowlist of their options, so an option Orchid has not judged is never
 * auto-allowed; an unquoted `$"..."` is an expansion; `cd` is logical; globs match letters in either
 * case (nocaseglob).
 */

const home = os.homedir();
const posix = process.platform !== "win32";
const judge = (p: string) => credentialPath(p, [], home);
const netrc = path.join(home, ".netrc");
const PROGRAMS = ["zip", "tar", "gtar", "bsdtar", "cp", "rsync", "tree", "git", "make"];
const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: PROGRAMS, workerBash: PROGRAMS };

function contexts(place: string): [string, PermissionContext][] {
  const roles: [string, PermissionContext][] = [
    ["orchestrator", { root: place, cwd: place }],
    ["worker", { agentId: "w", worktree: place, root: place, cwd: place }],
  ];
  return roles.flatMap(([role, ctx]) => [false, true].map((restricted): [string, PermissionContext] => [`${role}${restricted ? " (restricted)" : ""}`, { ...ctx, restricted }]));
}

function expectRefused(command: string, place: string, text?: RegExp) {
  for (const [who, ctx] of contexts(place)) {
    const d = decidePermission("Bash", { command }, ctx, config);
    expect(d.allow, `${who}: ${command}`).toBe(false);
    if (text) expect((d as { reason: string }).reason, `${who}: ${command}`).toMatch(text);
  }
}

/** Allowed outside restricted mode (restricted mode asks for any configured program). */
function expectAllowed(command: string, place: string) {
  for (const [who, ctx] of contexts(place)) {
    if (ctx.restricted) continue;
    expect(decidePermission("Bash", { command }, ctx, config), `${who}: ${command}`).toEqual({ allow: true });
  }
}

/** A worktree with in/netrclink (to ~/.netrc), in/sshlink (to ~/.ssh) and homelink (to ~). */
function linkedPlace(): string {
  const place = tempDir();
  mkdirSync(path.join(place, "in"));
  mkdirSync(path.join(place, "src"));
  writeFileSync(path.join(place, "a.md"), "a\n");
  writeFileSync(path.join(place, "src", "x.ts"), "x\n");
  writeFileSync(path.join(place, "in", "plain.txt"), "p\n");
  symlinkSync(netrc, path.join(place, "in", "netrclink"));
  symlinkSync(path.join(home, ".ssh"), path.join(place, "in", "sshlink"));
  symlinkSync(home, path.join(place, "homelink"));
  return place;
}

describe("an unquoted $\"...\" is an expansion (#226 round 8)", () => {
  it("reads $\"...\" outside quotes as a locale string, which Orchid cannot know, and a $ before a line continuation as an expansion", () => {
    for (const command of ['cat $"in/netrclink"', 'cat in/$"netrclink"', 'cd $"homelink" && cat .netrc', 'grep -r x $"homelink"', "cat $\\\nHOME/.netrc"]) {
      const parsed = parseShell(command);
      expect(parsed.ok && parsed.script.expansions.length, command).toBeTruthy();
    }
  });

  it("keeps $ literal where bash does: inside double quotes before a quote, and alone", () => {
    for (const [command, text] of [
      ["echo \"$'x'\"", "$'x'"],
      ['echo "a$"', "a$"],
      ["echo $", "$"],
      ["echo a$/b", "a$/b"],
    ] as const) {
      const parsed = parseShell(command);
      expect(parsed.ok, command).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.script.expansions, command).toEqual([]);
      expect((parsed.script.list.pipelines[0]!.items[0] as Command).words[1]!.text, command).toBe(text);
    }
  });

  it.skipIf(!posix)("refuses the probes", () => {
    const place = linkedPlace();
    for (const command of ['cat $"in/netrclink"', 'cat $"homelink/.netrc"', 'grep -r machine $"homelink"', 'tar -cf o.tar $"in/netrclink"']) expectRefused(command, place);
  });
});

describe.skipIf(!posix)("cd is logical, as bash's default -L (#226 round 8)", () => {
  it("counts the folder as unknown where the logical and physical folders differ", () => {
    const place = linkedPlace();
    // bash: in/sshlink/.. is in/ (textual), where netrclink is the link to ~/.netrc.
    for (const command of ["cd in/sshlink/.. && cat netrclink", "cd -L in/sshlink/.. && cat netrclink", "cd in/sshlink && cd .. && cat netrclink", "pushd in/sshlink/.. && cat netrclink", "cd homelink/.ssh/.. && cat .netrc"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectRefused(command, place);
    }
    // -P is physical: in/sshlink/.. is the home folder.
    expect(pathInCommand("cd -P in/sshlink/.. && cat .netrc", place, judge)).toBeDefined();
    expect(pathInCommand("cd -L -P in/sshlink/.. && cat .netrc", place, judge)).toBeDefined();
  });

  it("follows a cd whose logical and physical folders agree", () => {
    const place = linkedPlace();
    expect(pathInCommand("cd src/.. && cat a.md", place, judge)).toBeUndefined();
    expect(pathInCommand("cd src && cd .. && cat a.md", place, judge)).toBeUndefined();
    expectAllowed("cd src/.. && cat a.md", place);
  });
});

describe("globs match letters in either case, as with nocaseglob (#226 round 8)", () => {
  it("builds a case-insensitive regex on every platform", () => {
    expect(componentRegex("NETRCLIN?").test("netrclink")).toBe(true);
    expect(componentRegex(".SSH*").test(".ssh")).toBe(true);
  });

  it.skipIf(!posix)("refuses a glob whose match differs from a credential's name only in case", () => {
    const place = linkedPlace();
    for (const command of ["cat in/NETRCLIN?", "cat in/Netrc*", "cat in/SSHLIN?/id_rsa", "grep x [I]N/*"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectRefused(command, place, /credentials/);
    }
    expectAllowed("cat in/PLAIN.*", place);
  });
});

describe("a leading bracket never matches . or .. (#226 round 8)", () => {
  it.skipIf(!posix)("matches . and .. only for a component that starts with a dot, as bash", () => {
    const place = linkedPlace();
    const found = (p: string) => globMatches(path.join(place, p))!.map((m) => m.replace(/\u0001/g, ""));
    expect(found("in/[.]")).not.toContain(`${place}/in/.`);
    expect(found("in/[.][.]")).not.toContain(`${place}/in/..`);
    expect(found("in/.?")).toContain(`${place}/in/..`);
  });
});

describe("the programs a configured list may run are read by an allowlist of their options (#226 round 8)", () => {
  it("names the first option a program's allowlist lacks, and none for a command it understands", () => {
    for (const [program, args, option] of [
      ["tree", ["--info", "."], "--info"],
      ["tree", ["--gitignore", "."], "--gitignore"],
      ["tree", ["-R", "-L", "2", "."], "-R"],
      ["rsync", ["-r", "-F", "in/", "out/"], "-F"],
      ["rsync", ["-r", "-FF", "in/", "out/"], "-F"],
      ["rsync", ["-r", "-C", "in/", "out/"], "-C"],
      ["rsync", ["-r", "--cvs-exclude", "in/", "out/"], "--cvs-exclude"],
      ["rsync", ["-e", "sh -c x", "x:y", "out"], "-e"],
      ["rsync", ["--rsh=cat", "x:y", "out"], "--rsh"],
      ["rsync", ["--rsync-path=cat", "x:y", "out"], "--rsync-path"],
      // Round 14: rsync's long options are read as getopt (openrsync) reads them, so `--cop` may be --copy-dest.
      ["rsync", ["-av", "--cop", "in/", "out/"], "--copy-dest"],
      ["tar", ["-cf", "o.tar", "-I", "cat x", "a.md"], "-I"],
      ["tar", ["-cf", "o.tar", "--use-compress-program=cat", "a.md"], "--use-compress-program"],
      ["tar", ["-xf", "x.tar", "--to-command=cat"], "--to-command"],
      ["tar", ["-cf", "o.tar", "--checkpoint=1", "--checkpoint-action=exec=cat", "a.md"], "--checkpoint-action"],
      ["tar", ["-cf", "o.tar", "--info-script=cat", "-M", "a.md"], "--info-script"],
      ["tar", ["-cf", "o.tar", "--rsh-command=sh", "a.md"], "--rsh-command"],
      ["tar", ["-cf", "o.tar", "--exclude-vcs-ignores", "."], "--exclude-vcs-ignores"],
      ["tar", ["-cf", "o.tar", "--remove-files", "a.md"], "--remove-files"],
      ["tar", ["cPf", "o.tar", "a.md"], "-P"],
      ["bsdtar", ["-cf", "o.tar", "--use-compress-program=cat", "a.md"], "--use-compress-program"],
      ["bsdtar", ["-cf", "o.tar", "-W", "options=x", "a.md"], "--options"],
      ["zip", ["-T", "-TT", "cat x", "o.zip", "a.md"], "-T"],
      ["zip", ["-TT", "cat x", "o.zip", "a.md"], "-TT"],
      ["zip", ["-m", "o.zip", "a.md"], "-m"],
      ["zip", ["-f", "o.zip"], "-f"],
      ["zip", ["-FS", "o.zip", "src"], "-FS"],
      ["zip", ["-u", "o.zip"], "-u"],
      ["zip", ["-r", "-y-", "o.zip", "in"], "-y-"],
      ["cp", ["--copy-contents", "-r", "a", "b"], "--copy-contents"],
    ] as const) {
      expect(unallowedOption(program, args), `${program} ${args.join(" ")}`).toBe(option);
    }
    for (const [program, args] of [
      ["zip", ["-r", "-y", "-q", "o.zip", "src", "-x", "*.o"]],
      ["tar", ["-czf", "o.tgz", "--exclude=*.o", "-C", "src", "."]],
      ["tar", ["cvzf", "o.tgz", "src"]],
      ["gtar", ["--create", "--file=o.tar", "--mtime=2020-01-01", "src"]],
      ["bsdtar", ["-cf", "o.tar", "-s", "/a/b/", "src"]],
      ["cp", ["-a", "--parents", "src", "out"]],
      ["rsync", ["-avz", "--delete", "--exclude=*.o", "-f", "- *.tmp", "--filter=+ keep/", "src/", "out/"]],
      ["rsync", ["-a", "--no-perms", "src/", "out/"]],
      ["tree", ["-a", "-L", "2", "-I", "node_modules", "--dirsfirst", "src"]],
    ] as const) {
      // Each word as quoted (round 11): a plain string is read as unquoted, its `*` a glob.
      expect(unallowedOption(program, args.map((a) => ({ text: a, source: globEscape(a) }))), `${program} ${args.join(" ")}`).toBeUndefined();
    }
  });

  it("reads bsdtar's -W long options through the long-option reader", () => {
    expect(readOptions("bsdtar", ["-cf", "o.tar", "-W", "dereference", "in"])!.options.map((o) => o.could)).toContainEqual(["--dereference"]);
    expect(readOptions("bsdtar", ["-cf", "o.tar", "-Wdereference", "in"])!.options.map((o) => o.could)).toContainEqual(["--dereference"]);
    expect(readOptions("bsdtar", ["cWf", "deref", "o.tar", "in"])!.options.map((o) => o.could)).toContainEqual(["--dereference"]);
    expect(readOptions("bsdtar", ["-cf", "o.tar", "-W", "cd=x", "y"])!.options).toContainEqual(expect.objectContaining({ could: ["--cd"], value: "x", sure: true }));
    expect(readOptions("bsdtar", ["-cf", "o.tar", "-W", "cd", "x", "y"])!.options).toContainEqual(expect.objectContaining({ could: ["--cd"], value: "x", sure: true }));
  });

  it("reads tar's --mtime and --suffix as taking a value, and tree's --fromtabfile as a list of names", () => {
    expect(readOptions("tar", ["--mtime", "-h", "-cf", "o.tar", "in"])!.options[0]).toMatchObject({ could: ["--mtime"], value: "-h" });
    expect(readOptions("tar", ["--suffix", "-h", "-cf", "o.tar", "in"])!.options[0]).toMatchObject({ could: ["--suffix"], value: "-h" });
  });

  it.skipIf(!posix)("refuses an option outside the allowlist, and asks in restricted mode", () => {
    const place = linkedPlace();
    for (const command of [
      "tree --info .",
      "tree --info in",
      "rsync -r -F in/ out/",
      "rsync -r -FF in/ out/",
      "rsync -r --cvs-exclude in/ out/",
      "rsync -e 'sh -c x' x:y out",
      "rsync --rsync-path='cat x' localhost:x out",
      "gtar -cf o.tar -I 'cat x #' a.md",
      "gtar -xf x.tar --to-command='cat x'",
      "bsdtar -cf o.tar --use-compress-program='cat x' a.md",
      "zip -T -TT 'cat x #' o.zip a.md",
      "zip -TT='cat x;' -T o.zip a.md",
    ]) {
      expectRefused(command, place, /not one Orchid|options Orchid/);
      const asked = decidePermission("Bash", { command }, { root: place, cwd: place, restricted: true }, config);
      expect(asked, command).toMatchObject({ allow: false, ask: { kind: "restricted" } });
    }
    // `tar` may be bsdtar, whose -I is a list of names and -x reads an archive (#226 round 9): refused outright.
    for (const command of ["tar -cf o.tar -I 'cat x #' a.md", "tar -xf x.tar --to-command='cat x'"]) expectRefused(command, place);
  });

  it.skipIf(!posix)("refuses an rsync filter rule that merges a file, or reads one in every folder", () => {
    const place = linkedPlace();
    for (const command of [
      "rsync -r -f ': netrclink' in/ out/",
      "rsync -r --filter='dir-merge netrclink' in/ out/",
      "rsync -r --filter='merge in/netrclink' in/ out/",
      "rsync -r -f 'merge,- in/netrclink' in/ out/",
      "rsync -r -f'merge in/netrclink' . out/",
      "rsync -r -f '. ~/.netrc' . out/",
      "rsync -r -f '.- x' . out/",
      "rsync -r -f ':n- .rules' . out/",
      "rsync -r -f 'bogus x' . out/",
    ]) {
      expectRefused(command, place);
    }
    expectAllowed("rsync -r -f '- *.o' -f '+ keep/' -f 'exclude,s x' --filter='hide y' src/ out/", place);
  });

  it.skipIf(!posix)("reads bsdtar -W as the long option it names", () => {
    const place = linkedPlace();
    for (const command of ["bsdtar -cf o.tar -W dereference in", "bsdtar -cf o.tar -Wdereference in", "bsdtar -cf o.tar -W deref in", "bsdtar cWf dereference o.tar in"]) {
      expectRefused(command, place, /follows the links/);
    }
    for (const command of ["bsdtar -cf o.tar -W cd=in/sshlink id_rsa", "bsdtar -cf o.tar -W cd=homelink .netrc", "bsdtar -cf o.tar -W cd homelink .netrc"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectRefused(command, place, /credentials/);
    }
    expectAllowed("bsdtar -cf o.tar in", place);
  });

  it.skipIf(!posix)("counts zip -y only when no option that cancels it may be given (-k, --DOS-names)", () => {
    const place = linkedPlace();
    for (const command of ["zip -r -k -y o.zip in", "zip -rky o.zip in", "zip -ry -k o.zip in", "zip -r -y --DOS-names o.zip in", "zip -r -y --DOS o.zip in"]) {
      expectRefused(command, place, /follows the links/);
    }
    expectAllowed("zip -r -y o.zip in", place);
  });

  it.skipIf(!posix)("judges the file a zip -i/-x list reads its patterns from", () => {
    const place = linkedPlace();
    for (const command of ["zip -r -y o.zip src -x @in/netrclink", "zip -r -y o.zip src -x@in/netrclink", "zip -r -y o.zip src -i@in/netrclink"]) {
      expect(pathInCommand(command, place, judge), command).toBeDefined();
      expectRefused(command, place, /credentials/);
    }
  });

  it.skipIf(!posix)("refuses tree --fromtabfile as reading names from a list", () => {
    const place = linkedPlace();
    for (const command of ["tree --fromtabfile x", "tree --fromfile x"]) expectRefused(command, place, /list Orchid cannot see/);
  });

  it.skipIf(!posix)("lets the everyday commands through", () => {
    const place = linkedPlace();
    for (const command of ["zip -r -y o.zip src", "tar -czf o.tgz src", "tar cvzf o.tgz src", "rsync -a --delete src/ out/", "rsync -r --exclude='*.o' src/ out/", "tree -a -L 2 src", "cp -a src out", "bsdtar -cf o.tar src", "tar -cf o.tar --mtime=2020-01-01 src"]) {
      expectAllowed(command, place);
    }
  });
});

describe("a refusal shows the name readably (#226 round 8)", () => {
  it.skipIf(!posix)("prints a control character in a name visibly", () => {
    const place = linkedPlace();
    symlinkSync(netrc, path.join(place, "in", "x\u0001y"));
    const command = "cat 'in/x\u0001y'";
    expect(pathHitInCommand(command, place, judge)).toBeDefined();
    const d = decidePermission("Bash", { command }, { root: place, cwd: place }, config) as { reason: string };
    expect(d.reason).toContain("in/x\\u0001y");
    expect(d.reason).not.toContain("\u0001");
  });
});
