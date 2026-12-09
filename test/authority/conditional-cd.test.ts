import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, judgeBash, pathHitInCommand, type PermissionContext } from "../../src/supervisor/permissions.js";
import { shq, tempDir } from "../helpers.js";

/**
 * #226 round 10, class 1 of #317: where a command runs after a `cd`. The rule, written once
 * (src/shell/walk.ts PlaceRule): the place is known only when every path to the command ran the same
 * cds. A cd that `||` may skip, that `!` negates, that an if/while/until condition runs, or that a
 * loop may run again leaves the place unknown from there on.
 */

const nothing = () => undefined;
const PROGRAMS = ["git", "npm", "cat", "ls", "true", "echo", "tar"];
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

function place(): string {
  const p = tempDir();
  mkdirSync(path.join(p, "src", "sub"), { recursive: true });
  writeFileSync(path.join(p, "src", "x.ts"), "x\n");
  writeFileSync(path.join(p, "a.md"), "a\n");
  return p;
}

const unknownPlace = (command: string, at: string) => pathHitInCommand(command, at, nothing)?.what;

describe("a cd whose run is conditional leaves the place unknown (#226 round 10)", () => {
  it("after a cd that || may skip, or that a later || may follow", () => {
    const at = place();
    for (const command of [
      "true || cd src && cat x.ts",
      "ls || cd src && cat x.ts",
      "git status || cd src && cat x.ts",
      "ls && ls || cd src && cat x.ts",
      "ls || cd src && cd sub && cat x.ts",
      "true && cd src || cat x.ts",
      "cd src && true || cat x.ts",
      "cd src || cat x.ts",
    ]) {
      expect(unknownPlace(command, at), command).toMatch(/from a folder Orchid cannot follow/);
    }
  });

  it("after a cd that ! negates, or that if, while, until or a loop runs", () => {
    const at = place();
    for (const command of [
      "! cd src && cat x.ts",
      "! cd src || cat x.ts",
      "if cd src; then cat x.ts; fi",
      "if ! cd src; then cat x.ts; fi",
      "if true; then :; else cd src && cat x.ts; fi",
      "while ! cd src; do cat x.ts; done",
      "until cd src; do cat x.ts; done",
      "while true; do cd src && cat x.ts; done",
      "for d in a b; do cd src && cat x.ts; done",
      "while true; do { cd src && cat x.ts; }; done",
      "case a in a) cd src || true;; esac && cat x.ts",
      "case a in a) cd src;; esac && cat x.ts",
      "eval cd src && cat x.ts",
      "eval 'cd src'; cat x.ts",
    ]) {
      expect(unknownPlace(command, at), command).toMatch(/from a folder Orchid cannot follow/);
    }
  });

  it("keeps the place where every path ran the same cds", () => {
    const at = place();
    for (const command of [
      "cd src && cat x.ts",
      "true && cd src && cat x.ts",
      // (ls || true) && cd src: the cd runs on every path that reaches cat.
      "ls || true && cd src && cat x.ts",
      "cd src && cd sub && cat ../x.ts",
      "cat a.md; cd src && cat x.ts",
      "case a in a) ls;; esac && cat a.md",
    ]) {
      expect(pathHitInCommand(command, at, nothing), command).toBeUndefined();
    }
  });

  it("judges a redirect after a skipped cd from the place it may run in", () => {
    const at = place();
    const scope = { prefixes: ["echo", "true"], worktree: at, cwd: at };
    expect(judgeBash("cd src/sub && echo x > ../../f", scope).ok).toBe(true);
    expect(judgeBash("true || cd src/sub && echo x > ../../f", scope).ok).toBe(false);
    expect(judgeBash("cd src/sub || echo x > ../../f", scope).ok).toBe(false);
  });
});

describe("judging never throws (#226 round 10)", () => {
  it("refuses a case ... esac in judgeBash without throwing", () => {
    const at = place();
    for (const command of ["case a in a) ls;; esac", "case a in a) cd src;; esac", "ls && case a in a) ls;; esac"]) {
      expect(() => judgeBash(command, { prefixes: ["ls"], cwd: at }), command).not.toThrow();
      expect(judgeBash(command, { prefixes: ["ls"], cwd: at }).ok, command).toBe(false);
      for (const [who, ctx] of contexts(at)) expect(() => decide(command, ctx), `${who}: ${command}`).not.toThrow();
    }
  });
});

describe("restricted mode reads a bare cd like any other mode (#226 round 10)", () => {
  it("judges cd src && ... normally: Orchid starts every session without CDPATH", () => {
    const at = place();
    for (const [who, ctx] of contexts(at)) {
      expect(decide("cd src && cat x.ts", ctx), who).toEqual({ allow: true });
      const npm = decide("cd src && npm test", ctx);
      if (ctx.restricted) {
        expect(npm.ask, who).toBeDefined();
        expect(npm.reason, who).not.toMatch(/credential|cannot follow|cannot tell/);
      } else expect(npm, who).toEqual({ allow: true });
    }
    // A command that names CDPATH may still set it.
    expect(pathHitInCommand(`CDPATH=${shq(at)} cd src && cat x.ts`, at, nothing)?.what).toMatch(/cannot follow/);
  });
});

describe("a refusal never calls a word a path when it is not one (#226 round 10)", () => {
  const forms = ["cd src; git status", "cd src; cat x.ts", "cd src; npm test", "cd src; ls -la", "cd src || true; git status", "true || cd src && git status", "cd src\ngit status"];

  it("says the folder is unknown and suggests &&, for the everyday cd forms", () => {
    const at = place();
    for (const command of forms) {
      const tail = command.split(/;\s*|\n|&& /).pop()!.trim();
      for (const [who, ctx] of contexts(at)) {
        const d = decide(command, ctx);
        expect(d.allow, `${who}: ${command}`).toBe(false);
        expect(d.reason, `${who}: ${command}`).toMatch(/cannot tell which folder/);
        expect(d.reason, `${who}: ${command}`).toContain(`cd <folder> && ${tail}`);
        expect(d.reason, `${who}: ${command}`).not.toMatch(/credential/);
      }
    }
  });

  it("names only real paths after `it names` in any refusal of these forms", () => {
    const at = place();
    for (const command of [...forms, "cd src && git status", "cd src && npm test", "cd src && tar czf ../o.tgz .", "cd src && ls -la", "cd src && cat package.json"]) {
      for (const [who, ctx] of contexts(at)) {
        const named = /it names (\S+)/.exec(decide(command, ctx).reason ?? "")?.[1];
        if (named !== undefined) expect(named.includes(path.sep) || existsSync(path.join(at, named)), `${who}: ${command} names ${named}`).toBe(true);
      }
    }
  });
});
