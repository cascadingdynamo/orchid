import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { credentialPath } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, pathHitInCommand, pathInCommand, type PermissionContext } from "../../src/supervisor/permissions.js";
import { mayFollowLinks, namesFromList, unallowedOption } from "../../src/shell/options.js";
import { shq, tempDir } from "../helpers.js";

/**
 * #226 round 9: where a program's grammar is irregular or differs by platform, Orchid refuses the
 * risky forms wholesale (tree bundles, `tar` read as GNU tar and bsdtar both, bsdtar's archive
 * reads); no option that starts another program through a shell is allowed (zip -T); and a `cd`
 * that may fail, or that CDPATH may send elsewhere, leaves the folder unknown.
 */

const home = os.homedir();
const posix = process.platform !== "win32";
const judge = (p: string) => credentialPath(p, [], home);
const nothing = () => undefined;
const PROGRAMS = ["zip", "tar", "gtar", "bsdtar", "cp", "rsync", "tree", "git", "make", "cat"];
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

/** A worktree with src/, in/netrclink (to ~/.netrc) and in/sshlink (to ~/.ssh). */
function linkedPlace(): string {
  const place = tempDir();
  mkdirSync(path.join(place, "in"));
  mkdirSync(path.join(place, "src"));
  writeFileSync(path.join(place, "src", "x.ts"), "x\n");
  writeFileSync(path.join(place, "spec.txt"), "#mtree\n");
  if (posix) {
    symlinkSync(path.join(home, ".netrc"), path.join(place, "in", "netrclink"));
    symlinkSync(path.join(home, ".ssh"), path.join(place, "in", "sshlink"));
  }
  return place;
}

describe("the common forms of the configured programs still run (#226 round 9)", () => {
  it("allows the everyday tar, rsync, cp, tree and zip commands", () => {
    const place = linkedPlace();
    for (const command of [
      "tar czf out.tgz src",
      "tar -C src -czf o.tgz .",
      "tar --exclude=.git -czf o.tgz .",
      "tar -cvzf out.tgz src",
      "gtar -xzf a.tgz",
      "rsync -av src/ dst/",
      "rsync -a --delete src/ dst/",
      "cp -R src b",
      "cp -a src b",
      "tree -L 2",
      "tree -L2",
      "tree -a -I node_modules",
      "zip -r -y a.zip src",
      "cd src && cat x.ts",
    ]) {
      expectAllowed(command, place);
    }
  });
});

describe("tree's short bundles (#226 round 9)", () => {
  it("refuses a bundle with letters after a valued one, except -L<digits>", () => {
    for (const args of [["-Il", "x", "in"], ["-Pl", "x", "in"], ["-L2l", "in"], ["-Ll", "2", "in"], ["-IR", "x", "-L", "1", "-H", ".", "src"], ["-ol", "out.txt", "in"], ["-Inode_modules"]]) {
      expect(unallowedOption("tree", args), args.join(" ")).toBeDefined();
    }
    // Each letter in it counts as maybe given: a link-follow among them is seen.
    expect(mayFollowLinks("tree", ["-Il", "x", "in"])).toBe(true);
    for (const args of [["-L", "2"], ["-L2"], ["-aL", "2"], ["-a", "-I", "node_modules"]]) expect(unallowedOption("tree", args), args.join(" ")).toBeUndefined();
  });

  it("refuses the reviewer's bundles in every mode", () => {
    const place = linkedPlace();
    for (const command of ["tree -Il x in", "tree -Pl x in", "tree -L2l in", "tree -IR x -L 1 -H . src"]) expectRefused(command, place);
  });
});

describe("no option that starts another program (#226 round 9)", () => {
  it("refuses zip -T and --test, which run unzip through the shell with the archive's name in it", () => {
    const place = linkedPlace();
    expect(unallowedOption("zip", ["-T", "a.zip"])).toBe("-T");
    expect(unallowedOption("zip", ["--test", "a.zip", "f"])).toBe("--test");
    expect(unallowedOption("zip", ["--tes", "a.zip", "f"])).toBe("--test");
    expectRefused(`zip -T "b';touch PWNED;'/q.zip" f`, place);
    expectRefused("zip --test a.zip f", place);
  });

  it("refuses a remote tar archive and a remote rsync operand", () => {
    const place = linkedPlace();
    // `tar` may be bsdtar, which reads host:o.tar as a file here: the hook judges it as one (round 20). On
    // Windows a `:` in a file name is an alternate data stream, which the hook refuses before the callback's reason.
    const tarWhy = process.platform === "win32" ? /rsh|alternate data stream/ : /rsh/;
    expectRefused("tar -cf host:o.tar src", place, tarWhy);
    expectRefused("gtar --file=host:o.tar -c src", place, tarWhy);
    expectRefused("rsync -a host:.netrc .", place, /ssh/);
    expectRefused("rsync -a src/ host::mod/", place, /ssh/);
    expectAllowed("tar -cf ./o.tar src", place);
  });
});

describe("tar is read as GNU tar and as bsdtar (#226 round 9)", () => {
  it("allows an option only when both readings allow it", () => {
    expect(unallowedOption("tar", ["-W", "use-compress-program=sh", "-cf", "o.tar", "src"])).toBe("--use-compress-program");
    expect(unallowedOption("tar", ["-cf", "o.tar", "--owner-map=m", "src"])).toBeDefined();
    expect(unallowedOption("gtar", ["-cf", "o.tar", "--owner-map=m", "src"])).toBeUndefined();
    expect(unallowedOption("tar", ["czf", "o.tgz", "src"])).toBeUndefined();
  });

  it("counts a link-follow when either reading finds one", () => {
    expect(mayFollowLinks("tar", ["-cLf", "o.tar", "in"])).toBe(true);
    expect(mayFollowLinks("tar", ["cLf", "o.tar", "in"])).toBe(true);
    expect(mayFollowLinks("tar", ["-chf", "o.tar", "in"])).toBe(true);
    expect(mayFollowLinks("tar", ["-czf", "o.tgz", "src"])).toBe(false);
  });

  it.skipIf(!posix)("refuses tar -L on a folder with links, with the bsdtar reading's reason", () => {
    expectRefused("tar -cLf o.tar in", linkedPlace());
  });
});

describe("bsdtar's archive reads (#226 round 9)", () => {
  it("counts any archive bsdtar reads as a list of names", () => {
    for (const [program, args] of [
      ["bsdtar", ["-xf", "spec.txt"]],
      ["bsdtar", ["xf", "spec.txt"]],
      ["bsdtar", ["-tf", "spec.txt"]],
      ["bsdtar", ["-rf", "o.tar", "a.md"]],
      ["bsdtar", ["-cf", "o.tar", "@spec.txt"]],
      ["tar", ["-xzf", "a.tgz"]],
      ["tar", ["-tvf", "a.tgz"]],
      ["tar", ["-cf", "o.tar", "@spec.txt"]],
      ["tar", ["--extract", "--file=a.tar"]],
    ] as const) {
      expect(namesFromList(program, args), `${program} ${args.join(" ")}`).toMatchObject({ kind: args.some((a) => a.startsWith("@")) ? "at" : "archive" });
    }
    expect(namesFromList("gtar", ["-xzf", "a.tgz"])).toBeUndefined();
    expect(namesFromList("tar", ["-czf", "o.tgz", "src"])).toBeUndefined();
    expect(namesFromList("tar", ["-cf", "o.tar", "-T", "list"])).toMatchObject({ what: "-T", kind: "list" });
  });

  it("refuses an @archive in tar or bsdtar, and says it may reach credentials, not that it does", () => {
    const place = linkedPlace();
    for (const command of ["bsdtar -cf o.tar @spec.txt", "tar -cf o.tar @spec.txt"]) {
      expectRefused(command, place, /so it may reach anything, including the owner's credentials/);
    }
    // Extracting and listing ask the owner instead (round 10): test/authority/option-position.test.ts.
    expectRefused("tar -xzf a.tgz", place, /tar may read a list of names from the archive/);
  });

  it.skipIf(!posix)("judges @x as the path x", () => {
    const place = linkedPlace();
    expect(pathInCommand("bsdtar -cf o.tar @in/netrclink", place, judge)).toBe(path.join(place, "in", "netrclink"));
    expect(pathInCommand("tar -cf o.tar @in/netrclink", place, judge)).toBe(path.join(place, "in", "netrclink"));
  });
});

describe("refusals that may reach credentials say so, without claiming they found one (#226 round 9)", () => {
  it.skipIf(!posix)("words a link-follow and a list of names as reaching anything", () => {
    const place = linkedPlace();
    for (const [command, text] of [
      ["tree -l in", /tree follows the links in .*in, so it may reach anything, including the owner's credentials: drop -l/],
      ["cp -rL src b", /cp follows the links in .*src, so it may reach anything, including the owner's credentials/],
      ["tar -cf o.tar -T list", /`tar -T` reads the names of the files it reads from a list Orchid cannot see, so it may reach anything, including the owner's credentials/],
    ] as const) {
      for (const [who, ctx] of contexts(place)) {
        const d = decidePermission("Bash", { command }, ctx, config) as { allow: boolean; reason: string };
        expect(d.allow, `${who}: ${command}`).toBe(false);
        expect(d.reason, `${who}: ${command}`).toMatch(text);
        expect(d.reason, `${who}: ${command}`).not.toMatch(/holds or may reach/);
      }
    }
  });
});

describe("rsync's popt `=` after a short option (#226 round 9)", () => {
  it("judges a value both with and without the `=`", () => {
    const place = linkedPlace();
    expectRefused("rsync -av -f=merge\\ x src/ d/", place, /merge/);
    expectRefused("rsync -av -f=:\\ x src/ d/", place);
    expect(pathInCommand(`rsync -a -T=${shq(path.join(home, ".ssh"))} src/ d/`, place, judge)).toBeDefined();
  });
});

describe("a cd that may fail leaves the folder unknown (#226 round 9)", () => {
  it("reads what follows a cd after ; or || from a folder Orchid cannot follow, and keeps the folder after &&", () => {
    const place = linkedPlace();
    for (const command of ["cd nonexist; cat ../../.netrc", "cd src/f; cat ../../.netrc", "cd src; cat x.ts", "cd src || cd in; cat x", "cd src && cat x.ts; cat y", "cd src\ncat x"]) {
      expect(pathHitInCommand(command, place, nothing)?.what, command).toMatch(/from a folder Orchid cannot follow/);
    }
    for (const command of ["cd src && cat x.ts", "cd src && cd .. && cat a.md", "cat a.md; cd src && cat x.ts", "cd .; cat a.md"]) {
      expect(pathHitInCommand(command, place, nothing), command).toBeUndefined();
    }
  });

  it("reads cd's options up to --, and no operand or only -- as HOME", () => {
    const place = linkedPlace();
    expectRefused("cd --; cat .netrc", place);
    expectRefused("cd && cat .netrc", place);
    expectRefused("cd -L -- && cat .netrc", place);
    expect(pathInCommand("cd -- && cat .netrc", place, judge)).toBe(path.join(home, ".netrc"));
    expect(pathInCommand("cd -P -- src && cat .netrc", place, judge)).toBeUndefined();
    // An option bash's cd does not take, or two folders: unknown.
    expect(pathHitInCommand("cd -x src && cat a", place, nothing)?.what).toMatch(/cannot follow/);
    expect(pathHitInCommand("cd src in && cat a", place, nothing)?.what).toMatch(/cannot follow/);
  });

  it("reads a bare relative cd name as unknown where CDPATH may be set", () => {
    const place = linkedPlace();
    // Orchid starts every session without CDPATH, restricted ones too: a bare name is the folder here.
    expect(pathHitInCommand("cd src && cat x.ts", place, nothing)).toBeUndefined();
    // A caller that asks, or a command that names it.
    expect(pathHitInCommand("cd src && cat x.ts", place, nothing, { cdpath: true })?.what).toMatch(/cannot follow/);
    expect(pathHitInCommand(`CDPATH=${shq(home)} cd .ssh && cat id_rsa`, place, nothing)?.what).toMatch(/cannot follow/);
    // CDPATH is not searched for ./, ../, / or . and ..
    for (const command of ["cd ./src && cat x.ts", "cd ../ && cat x", `cd ${shq(place)} && cat a`, "cd . && cat a"]) {
      expect(pathHitInCommand(command, place, nothing, { cdpath: true }), command).toBeUndefined();
    }
    // Round 10: restricted mode reads it like any other mode.
    for (const [who, ctx] of contexts(place)) {
      const d = decidePermission("Bash", { command: "cd src && cat x.ts" }, ctx, config);
      expect(d.allow, who).toBe(true);
    }
  });
});
