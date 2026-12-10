import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { OWNER } from "../../src/authority/index.js";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { landReady, protectedFilesChanged, protectedHold } from "../../src/streams/land.js";
import { REFETCH } from "../../src/streams/pre-merge.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { dropObject, git, tempRepo, testProject } from "../helpers.js";
import { world, finish, landEnv, onBranch } from "./merge-world.js";

/**
 * A branch that changes protected files (.claude/settings.json, the config's gates, ROADMAP.md's
 * purpose) is held for the owner (#308).
 * The fixtures are shared with the other merge test files through test/streams/merge-world.ts (#362).
 */

describe("protected files on a branch", () => {
  it("holds a PR that changes .claude/settings.json or the config's gates: one question, Decline recommended, lands on the owner's yes", async () => {
    const w = await world();
    onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
    const env = landEnv(w);
    finish(w);
    const opened = await w.orchid("stream", "pr", "parser");
    expect(opened.err).toMatch(/changes protected files.*\.claude\/settings\.json/);
    w.ci.set(w.head(), "success");
    const held = await landReady(env);
    expect(held[0]!.action).toBe("waiting");
    expect(held[0]!.lines.join(" ")).toMatch(/protected files/);
    await landReady(env);
    const qs = env.ledger.listQuestions("open");
    expect(qs).toHaveLength(1);
    expect(qs[0]!.text).toMatch(/\.claude\/settings\.json/);
    expect(qs[0]!.recommended).toBe("Rejected");
    expect(w.pulls.prs[0]!.merged).toBe(false);
    // The orchestrator's `orchid stream merge` waits too.
    const err: string[] = [];
    expect(await runCli(["stream", "merge", "parser"], { cwd: w.repo, env: { ORCHID_ROLE: "orchestrator" }, out: () => undefined, err: (t) => err.push(t), pulls: w.pulls, ci: w.ci })).toBe(1);
    expect(err.join("\n")).toMatch(/protected files/);
    env.ledger.answerQuestion(qs[0]!.id, "Approved", OWNER);
    expect((await landReady(env))[0]!.action).toBe("merged");
  });

  it("holds the PR, with no question, when git can't list what the branch changes (#293)", async () => {
    const w = await world();
    onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    dropObject(w.repo, `${w.head()}^{tree}`);
    const base = git(w.repo, "rev-parse", "main");
    const held = protectedHold(env.ledger, w.repo, env.config, "parser", { number: 100, headSha: w.head(), baseSha: base });
    expect(held.hold).toBe(`Orchid can't tell whether it changes protected files, because git could not list the files ${w.head().slice(0, 7)} changes since ${base.slice(0, 7)}, so it waits. ${REFETCH}`);
    expect(held.question).toBeUndefined();
    expect(env.ledger.listQuestions("open")).toEqual([]);
  });

  it("waits, with no digest, when git can't show a protected file's change, so one yes never covers another change (#308)", () => {
    const repo = tempRepo();
    const base = git(repo, "rev-parse", "HEAD");
    const empty = createHash("sha256").update("").digest("hex").slice(0, 16);
    const digests: string[] = [];
    for (const body of ['{"permissions":{"allow":["Bash(ls)"]}}', '{"permissions":{"allow":["Bash(*)"]}}']) {
      git(repo, "checkout", "-q", "-B", "b", base);
      mkdirSync(path.join(repo, ".claude"), { recursive: true });
      writeFileSync(path.join(repo, ".claude", "settings.json"), body);
      git(repo, "add", "-f", ".claude/settings.json");
      git(repo, "commit", "-q", "-m", "chore: settings");
      const head = git(repo, "rev-parse", "HEAD");
      const read = protectedFilesChanged(repo, DEFAULT_CONFIG, head, base);
      expect(read.problem).toBeUndefined();
      expect(read.files.map((f) => f.path)).toEqual([".claude/settings.json"]);
      expect(read.digest).not.toBe(empty);
      digests.push(read.digest);
      // The blob is gone (or too big to read): the change can't be shown, so there is nothing to digest.
      dropObject(repo, `${head}:.claude/settings.json`);
      expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).toEqual({ files: [], stat: "", digest: "", problem: `git could not show .claude/settings.json at ${head.slice(0, 7)}`, fix: REFETCH });
    }
    expect(digests[0]).not.toBe(digests[1]);
  });

  it("waits when git can't read a partly protected file, rather than reading it as empty (#308)", () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n<!-- orchid:purpose -->\nThe owner's purpose.\n<!-- /orchid:purpose -->\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "docs: roadmap");
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "-b", "b");
    writeFileSync(path.join(repo, "ROADMAP.md"), "# Roadmap\n\n<!-- orchid:purpose -->\nThe owner's purpose.\n<!-- /orchid:purpose -->\n\n## Phase 1\n");
    git(repo, "commit", "-q", "-am", "docs: phase 1");
    const head = git(repo, "rev-parse", "HEAD");
    expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base)).toEqual({ files: [], stat: "", digest: "" });
    dropObject(repo, `${base}:ROADMAP.md`);
    dropObject(repo, `${head}:ROADMAP.md`);
    expect(protectedFilesChanged(repo, DEFAULT_CONFIG, head, base).problem).toBe(`git could not show ROADMAP.md at ${base.slice(0, 7)}`);
  });

  it("says what to do, and names no critical area, when git can't list the branch in a project with no doc map (#308)", async () => {
    const w = await world();
    onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    dropObject(w.repo, `${w.head()}^{tree}`);
    const lines = (await landReady(env))[0]!.lines.join(" ");
    expect(lines).toContain(`PR #100 waits: Orchid can't tell what it changes, because git could not list the files ${w.head().slice(0, 7)} changes`);
    expect(lines).toContain(REFETCH);
    expect(REFETCH).toBe("Run `git fsck` to see what is missing, or fetch the branch again; Orchid tries again on its own.");
    expect(lines).not.toMatch(/critical area/);
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("reads the base from the forge: moving the local base refs onto the branch doesn't hide its protected files", async () => {
    const w = await world();
    onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    // While the checks are read, an agent points both base refs at the branch's head: an empty diff.
    w.ci.onCheck = () => {
      git(w.repo, "update-ref", "refs/remotes/origin/main", w.head());
      git(w.repo, "update-ref", "refs/heads/main", w.head());
    };
    const r = await landReady(env);
    expect(r[0]!.lines.join(" ")).toMatch(/protected files \(\.claude\/settings\.json\)/);
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("asks about protected files at stream pr against the forge's base, not the local refs (#308)", async () => {
    const w = await world();
    onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
    finish(w);
    // While the PR opens, an agent points both local base refs at the branch's head: against them the diff is empty.
    const create = w.pulls.create.bind(w.pulls);
    w.pulls.create = async (pr) => {
      git(w.repo, "update-ref", "refs/remotes/origin/main", w.head());
      git(w.repo, "update-ref", "refs/heads/main", w.head());
      return create(pr);
    };
    const opened = await w.orchid("stream", "pr", "parser");
    expect(opened.err).toMatch(/changes protected files \(\.claude\/settings\.json\)/);
  });

  for (const forge of ["unreadable", "absent"] as const) {
    it(`asks nothing at stream pr when the forge's base is ${forge}, and says the merge checks protected files (#308)`, async () => {
      const w = await world();
      onBranch(w, ".claude/settings.json", '{"permissions":{"allow":["Bash(*)"]}}');
      finish(w);
      w.pulls.branchHead = async () => {
        if (forge === "unreadable") throw new Error("HTTP 502");
        return undefined;
      };
      const opened = await w.orchid("stream", "pr", "parser");
      expect(opened.err).toContain("PR #100: protected files are checked when it merges.");
      expect(opened.err).not.toMatch(/changes protected files/);
      expect(testProject(w.repo).ledger.listQuestions("open")).toEqual([]);
    });
  }

  it("says nothing about protected files at stream pr, with no forge base, when the branch changes none (#308)", async () => {
    const w = await world();
    finish(w);
    w.pulls.branchHead = async () => undefined;
    const opened = await w.orchid("stream", "pr", "parser");
    expect(opened.err).not.toMatch(/protected files/);
  });

  it("holds a PR that changes which paths a merge rebuilds (generated, #339 P8)", async () => {
    const w = await world();
    const cfg = JSON.parse(execFileSync("git", ["-C", w.repo, "show", "main:orchid.config.json"], { encoding: "utf8" }));
    // Sources named as generated would have a merge drop main's side of a source conflict.
    onBranch(w, "orchid.config.json", JSON.stringify({ ...cfg, generated: [{ paths: ["src/**"], command: "true" }] }));
    const env = landEnv(w);
    finish(w);
    expect((await w.orchid("stream", "pr", "parser")).err).toMatch(/changes protected files.*orchid\.config\.json/);
    w.ci.set(w.head(), "success");
    const held = await landReady(env);
    expect(held[0]!.action).toBe("waiting");
    expect(held[0]!.lines.join(" ")).toMatch(/protected files.*orchid\.config\.json/);
    expect(w.pulls.prs[0]!.merged).toBe(false);
  });

  it("lets other keys of the config and the rest of ROADMAP.md through", async () => {
    const w = await world();
    const cfg = JSON.parse(execFileSync("git", ["-C", w.repo, "show", "main:orchid.config.json"], { encoding: "utf8" }));
    onBranch(w, "orchid.config.json", JSON.stringify({ ...cfg, stallMinutes: 30 }));
    const env = landEnv(w);
    finish(w);
    await landReady(env);
    w.ci.set(w.head(), "success");
    expect((await landReady(env))[0]!.action).toBe("merged");
    expect(env.ledger.listQuestions()).toEqual([]);
  });
});
