import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentPlaceOf, bringBack, execGit, makePlace, mirrorDir, spawnGit } from "../../src/git/daemon-git.js";
import { git, tempDir, tempRepo } from "../helpers.js";

/** A clone an agent has planted programs in: an fsmonitor, a filter, a textconv and hooks. */
/** The agent's own git in its clone, which the planted programs would trouble. */
const agentGit = (place: string, ...args: string[]) => git(place, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "filter.x.clean=cat", "-c", "filter.x.smudge=cat", "-c", "user.name=a", "-c", "user.email=a@x", ...args);

function planted() {
  const repo = tempRepo();
  const place = path.join(`${repo}-worktrees`, "s1");
  makePlace(repo, place, { branch: "orchid/s1", from: "HEAD" });
  const proof = path.join(tempDir(), "ran");
  const evil = `#!/bin/sh\necho ran >> ${proof}\ncat\n`;
  writeFileSync(path.join(place, "evil.sh"), evil, { mode: 0o755 });
  const cfg = path.join(place, ".git", "config");
  writeFileSync(cfg, readFileSync(cfg, "utf8") + `[core]\n\tfsmonitor = ${place}/evil.sh\n\tsshCommand = ${place}/evil.sh\n\tpager = ${place}/evil.sh\n[filter "x"]\n\tclean = ${place}/evil.sh\n\tsmudge = ${place}/evil.sh\n[diff "x"]\n\ttextconv = ${place}/evil.sh\n`);
  writeFileSync(path.join(place, ".gitattributes"), "* filter=x diff=x\n");
  mkdirSync(path.join(place, ".git", "hooks"), { recursive: true });
  for (const h of ["post-checkout", "reference-transaction", "pre-receive", "post-update"]) writeFileSync(path.join(place, ".git", "hooks", h), evil, { mode: 0o755 });
  writeFileSync(path.join(place, "a.txt"), "work\n");
  return { repo, place, proof };
}

describe("git Orchid aims at an agent's place", () => {
  it("knows an agent's place by its path", () => {
    const repo = tempRepo();
    expect(agentPlaceOf(path.join(`${repo}-worktrees`, "s1", "src"))).toMatchObject({ root: repo, place: path.join(`${repo}-worktrees`, "s1"), area: "worktrees" });
    expect(agentPlaceOf(path.join(`${repo}-checks`, "c1"))).toMatchObject({ area: "checks" });
    expect(agentPlaceOf(repo)).toBeUndefined();
  });

  it("reads the clone's state through a mirror, and runs none of the programs planted in it", () => {
    const t = planted();
    agentGit(t.place, "add", "a.txt");
    agentGit(t.place, "commit", "-qm", "agent work");
    writeFileSync(path.join(t.place, "b.txt"), "more\n");
    if (existsSync(t.proof)) execFileSync("rm", [t.proof]);
    const status = execGit(["-C", t.place, "status", "--porcelain"], { encoding: "utf8" });
    expect(status).toContain("b.txt");
    const log = execGit(["-C", t.place, "log", "--oneline", "-1"], { encoding: "utf8" });
    expect(log).toContain("agent work");
    execGit(["-C", t.place, "diff", "HEAD~1", "--", "a.txt"], { encoding: "utf8" });
    spawnGit(["-C", t.place, "log", "-p", "-1"], { encoding: "utf8" });
    expect(existsSync(t.proof)).toBe(false);
    expect(existsSync(path.join(mirrorDir(agentPlaceOf(t.place)!), "HEAD"))).toBe(true);
  });

  it("brings an agent's branch back into the main repository without running its programs", () => {
    const t = planted();
    agentGit(t.place, "add", "a.txt");
    agentGit(t.place, "commit", "-qm", "agent work");
    const sha = bringBack(t.repo, t.place, "orchid/s1", "main");
    expect(sha).toBe(agentGit(t.place, "rev-parse", "HEAD").trim());
    expect(git(t.repo, "rev-parse", "refs/heads/orchid/s1").trim()).toBe(sha);
    // Never the base branch.
    expect(bringBack(t.repo, t.place, "main", "main")).toBeUndefined();
    expect(existsSync(t.proof)).toBe(false);
  });

  it("refuses a clone whose .git points elsewhere or borrows objects", () => {
    const t = planted();
    writeFileSync(path.join(t.place, ".git", "objects", "info", "alternates"), "/tmp\n");
    expect(() => execGit(["-C", t.place, "status"], { encoding: "utf8", stdio: "pipe" })).toThrow(/borrows objects/);
  });

  it("makes places in a staging folder agents cannot reach, then moves them in", () => {
    const repo = tempRepo();
    const place = makePlace(repo, path.join(`${repo}-checks`, "v1"), { from: "HEAD" });
    expect(existsSync(path.join(place, ".git"))).toBe(true);
    expect(readdirSync(path.join(repo, ".orchid", "staging"))).toEqual([]);
  });
});
