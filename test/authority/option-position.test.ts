import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, type PermissionContext } from "../../src/supervisor/permissions.js";
import { mayFollowLinks, namesFromList, readings, unallowedOption } from "../../src/shell/options.js";
import { tempDir } from "../helpers.js";

/**
 * #226 round 10, class 1 of #317: a configured reader's grammar differs by platform in where its
 * options may stand, and in what its letters mean. bsdtar stops reading options at the first operand
 * (so `-X @a.md` after one is the archive `@a.md`, which may be an mtree spec naming ~/.netrc);
 * GNU cp and rsync stop there too under POSIXLY_CORRECT, as BSD cp and openrsync always do; and
 * Apple's `cp -r` is `-RL`, which follows links. Each is read every way it may be, and refused
 * where any reading is risky.
 */

const home = os.homedir();
const posix = process.platform !== "win32";
const PROGRAMS = ["zip", "tar", "gtar", "bsdtar", "cp", "rsync", "tree", "git", "make", "cat", "npm"];
const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: PROGRAMS, workerBash: PROGRAMS };

function contexts(place: string): [string, PermissionContext][] {
  const roles: [string, PermissionContext][] = [
    ["orchestrator", { root: place, cwd: place }],
    ["worker", { agentId: "w", worktree: place, root: place, cwd: place }],
  ];
  return roles.flatMap(([role, ctx]) => [false, true].map((restricted): [string, PermissionContext] => [`${role}${restricted ? " (restricted)" : ""}`, { ...ctx, restricted }]));
}

type Decision = { allow: boolean; reason?: string; ask?: unknown };
const decide = (command: string, ctx: PermissionContext) => decidePermission("Bash", { command }, ctx, config) as Decision;

/** Refused outright; `unjudged`: an option Orchid has not judged, which restricted mode asks the owner about instead (round 8). */
function expectDenied(command: string, place: string, text?: RegExp, unjudged = false) {
  for (const [who, ctx] of contexts(place)) {
    const d = decide(command, ctx);
    expect(d.allow, `${who}: ${command}`).toBe(false);
    if (!(unjudged && ctx.restricted)) expect(d.ask, `${who}: ${command} is refused, not asked`).toBeUndefined();
    if (text) expect(d.reason, `${who}: ${command}`).toMatch(text);
  }
}

function expectAllowed(command: string, place: string) {
  for (const [who, ctx] of contexts(place)) {
    if (ctx.restricted) continue;
    expect(decide(command, ctx), `${who}: ${command}`).toEqual({ allow: true });
  }
}

/** A worktree with src/, in/netrclink (to ~/.netrc) and in/sshlink (to ~/.ssh). */
function linkedPlace(): string {
  const place = tempDir();
  mkdirSync(path.join(place, "in"));
  mkdirSync(path.join(place, "src"));
  writeFileSync(path.join(place, "src", "x.ts"), "x\n");
  writeFileSync(path.join(place, "a.md"), "#mtree\n");
  if (posix) {
    symlinkSync(path.join(home, ".netrc"), path.join(place, "in", "netrclink"));
    symlinkSync(path.join(home, ".ssh"), path.join(place, "in", "sshlink"));
  }
  return place;
}

describe("options after the first operand (#226 round 10)", () => {
  it("reads bsdtar as stopping at the first operand: a later word is an operand", () => {
    for (const args of [
      ["-cf", "o.tar", "src", "-s", "@spec.txt"],
      ["-cf", "o.tar", "src", "-X", "@a.md"],
      ["-cf", "o.tar", "src", "--exclude", "@a.md"],
      ["cf", "o.tar", "src", "-X", "@a.md"],
    ]) {
      const bsd = readings("bsdtar", args);
      expect(bsd.some((r) => r.operands.includes("@a.md") || r.operands.includes("@spec.txt")), args.join(" ")).toBe(true);
    }
    // `-L` after an operand is the file `-L` to bsdtar; read on as well, it is still a link-follow (over-refused).
    expect(readings("bsdtar", ["-cf", "o.tar", "src", "-L"]).some((r) => r.operands.includes("-L"))).toBe(true);
    expect(mayFollowLinks("bsdtar", ["-cf", "o.tar", "src", "-L"])).toBe(true);
  });

  it("reads cp and rsync both ways: GNU's permuting, and stopping at the first operand (BSD cp, openrsync, POSIXLY_CORRECT)", () => {
    const cp = readings("cp", ["-R", "a", "-S", "x", "b"]);
    expect(cp.some((r) => r.operands.includes("x"))).toBe(true);
    expect(cp.some((r) => r.options.some((o) => o.could.includes("-S")))).toBe(true);
    const rsync = readings("rsync", ["-a", "src/", "dst/", "--include=h:x"]);
    expect(rsync.some((r) => r.operands.includes("--include=h:x"))).toBe(true);
    // zip and tree read every option wherever it stands, on every platform: one reading.
    expect(readings("zip", ["-r", "o.zip", "src", "-x", "*.git*"])).toHaveLength(1);
    expect(readings("tree", ["src", "-L", "1"])).toHaveLength(1);
  });

  it("refuses any word that starts with @ in a tar or bsdtar command, wherever it stands", () => {
    const place = linkedPlace();
    for (const command of [
      "bsdtar -cf o.tar src -s @a.md",
      "bsdtar -cf o.tar src -X @a.md",
      "bsdtar -cf o.tar src -b @a.md",
      "bsdtar -cf o.tar src --exclude @a.md",
      "bsdtar -cf o.tar src --format @a.md",
      "bsdtar -cf o.tar src -s x @a.md",
      "tar -cf o.tar src -s @a.md",
      "tar -cf o.tar src -X @a.md",
      "tar -cf o.tar src --exclude @a.md",
      "tar -cf o.tar src --exclude=x @a.md",
      "tar cf o.tar src -X @a.md",
      "tar -cf o.tar @a.md",
    ]) {
      expect(namesFromList(command.split(" ")[0]!, command.split(" ").slice(1)), command).toMatchObject({ kind: "at" });
      expectDenied(command, place, /may reach anything, including the owner's credentials/);
    }
  });

  it("refuses an rsync word after an operand that would be a remote operand where rsync stops there", () => {
    // Windows reads the option's value h:x as a drive-relative path, refused outright (#317 review).
    expectDenied("rsync -a src/ dst/ --include=h:x", linkedPlace(), process.platform === "win32" ? /drive-relative/ : /ssh/, process.platform !== "win32");
  });
});

describe("tar's old-style first word (#226 round 10)", () => {
  it("refuses a bundle that is not only letters", () => {
    const place = linkedPlace();
    expect(unallowedOption("tar", ["czfh:o.tgz", "src"])).toBeDefined();
    expect(unallowedOption("bsdtar", ["czfh:o.tgz", "src"])).toBeDefined();
    expectDenied("tar czfh:o.tgz src", place, undefined, true);
    // `h:o.tgz` is a drive-relative path on Windows, where the write check refuses it first (round 14), and rsh elsewhere.
    expectDenied("tar -czfh:o.tgz src", place, /rsh|drive-relative/, true);
    expectAllowed("tar czf o.tgz src", place);
  });
});

describe("macOS cp -r follows links (#226 round 10)", () => {
  it("counts -r as following links, and not -R, -a or -RP", () => {
    for (const args of [["-r", "in", "b"], ["-rP", "in", "b"], ["-Rr", "in", "b"], ["-rp", "in", "b"]]) expect(mayFollowLinks("cp", args), args.join(" ")).toBe(true);
    for (const args of [["-R", "in", "b"], ["-a", "in", "b"], ["-RP", "in", "b"], ["--recursive", "in", "b"]]) expect(mayFollowLinks("cp", args), args.join(" ")).toBe(false);
  });

  it("refuses cp -r on a folder and says to use -R", () => {
    const place = linkedPlace();
    for (const command of ["cp -r src dst", "cp -rp src dst", "cp -rv src/. dst/", "cp -Rr src dst"]) expectDenied(command, place, /cp -R/);
    for (const command of ["cp -R src dst", "cp -a src dst", "cp -RP src dst", "cp src/x.ts dst"]) expectAllowed(command, place);
  });
});

describe("tar extracting or listing asks the owner (#226 round 10, the owner's decision)", () => {
  it("asks, with a plain reason, in every mode", () => {
    const place = linkedPlace();
    for (const command of ["tar -tzf o.tgz", "tar -tvf o.tar", "tar -xzf o.tgz", "tar xzf o.tgz", "tar -xzf o.tgz -C src", "tar -xf o.tar", "bsdtar -xzf o.tgz"]) {
      expect(namesFromList(command.split(" ")[0]!, command.split(" ").slice(1)), command).toMatchObject({ kind: "archive" });
      for (const [who, ctx] of contexts(place)) {
        const d = decide(command, ctx);
        expect(d.allow, `${who}: ${command}`).toBe(false);
        expect(d.ask, `${who}: ${command}`).toBeDefined();
        expect(d.reason, `${who}: ${command}`).toMatch(/tar may read a list of names from the archive/);
        expect(d.reason, `${who}: ${command}`).not.toMatch(/credential|gtar/);
      }
    }
    expectAllowed("gtar -xzf o.tgz", place);
    expectAllowed("gtar -tzf o.tgz", place);
  });
});
