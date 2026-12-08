import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { approvalQuestionText, type ApprovalAsk } from "../../src/authority/approval.js";
import { destructiveRisk, type DestructiveKind, type WorkState } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, type PermissionContext } from "../../src/supervisor/permissions.js";
import { restrictedTier } from "../../src/supervisor/restricted.js";
import { tempDir } from "../helpers.js";

/**
 * #226 round 11: the owner's question for a command that needs their yes must read as plain
 * sentences, whatever asked it. Round 10's `unseen` question read "asks to run a command that bsdtar
 * (the tar on macOS and Windows) reads an archive...", a sentence with two subjects and words the
 * owner need not know. This renders the question of every kind of ask Orchid makes, from the code
 * that makes it, and checks each.
 */

const PROGRAMS = ["zip", "tar", "gtar", "bsdtar", "cp", "rsync", "tree", "git", "make", "npm", "node"];
const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: PROGRAMS, workerBash: PROGRAMS };

/** Program names: "a command that tar reads" puts a second subject where the verb belongs. */
const PROGRAM_NAMES = ["tar", "bsdtar", "gtar", "git", "npm", "node", "zip", "cp", "rsync", "tree", "make", "it", "the", "a", "an", "this", "orchid"];
/** Words the owner should not have to know, outside the command itself. */
const JARGON = /\b(mtree|operands?|spec|allowlist|argv|stdin|glob|regex|bsdtar|dereference)\b/i;

type Ask = Omit<ApprovalAsk, "agent" | "cwd">;

function asks(): Ask[] {
  const place = tempDir();
  mkdirSync(path.join(place, "src"));
  writeFileSync(path.join(place, "a.md"), "a\n");
  const out: Ask[] = [];
  const ask = (command: string, ctx: PermissionContext, tool = "Bash", input: Record<string, unknown> = { command }) => {
    const d = decidePermission(tool, input, ctx, config);
    expect(d.allow, command).toBe(false);
    const a = (d as { ask?: Ask }).ask;
    expect(a, `${command} asks the owner`).toBeDefined();
    out.push(a!);
  };
  // unseen: tar reading an archive, in every mode.
  for (const command of ["tar -xf o.tar", "tar -tf o.tar", "tar -rf o.tar a.md", "bsdtar --extract -f o.tar"]) ask(command, { root: place, cwd: place });
  // restricted: an option Orchid has not checked, and each tier restricted mode asks about.
  const restricted: PermissionContext = { agentId: "w", worktree: place, root: place, cwd: place, restricted: true };
  ask("tar --checkpoint-action=exec=x -cf o.tgz src", restricted);
  ask("rsync -a -f 'merge x' src/ out/", restricted);
  for (const command of ["npm install left-pad", "node -e 1", "npm test", "git commit -m x", "git rebase main"]) ask(command, restricted);
  // Git in a repository whose config names a program.
  const repo = tempDir();
  mkdirSync(path.join(repo, ".git"));
  writeFileSync(path.join(repo, ".git", "config"), "[core]\n\tfsmonitor = ./x\n");
  const tier = restrictedTier("git status", { place: repo, cwd: repo, allow: [], hookCommand: "orchid" });
  expect(tier.tier).toBe("ask");
  if (tier.tier === "ask") out.push({ kind: "restricted", command: "git status", what: tier.what, risk: tier.risk, recommend: tier.recommend, why: tier.why });
  const unreadable = restrictedTier("cat 'x", { place, cwd: place, allow: [], hookCommand: "orchid" });
  if (unreadable.tier === "ask") out.push({ kind: "restricted", command: "cat 'x", what: unreadable.what, risk: unreadable.risk, recommend: unreadable.recommend, why: unreadable.why });
  // destructive: each kind, and writing nothing over a file.
  for (const kind of ["delete", "discard", "history"] as DestructiveKind[]) out.push({ kind: "destructive", command: "x", what: "does it", risk: destructiveRisk(kind), recommend: "Deny", why: "Because." });
  ask(`Write "" > a.md`, { root: place, cwd: place, state: {} as WorkState }, "Write", { file_path: path.join(place, "a.md"), content: "" });
  return out;
}

describe("the owner's approval question reads as plain sentences for every kind (#226 round 11)", () => {
  const all = asks();

  it("covers every kind of ask", () => {
    expect(new Set(all.map((a) => a.kind))).toEqual(new Set(["unseen", "restricted", "destructive"]));
  });

  for (const a of all) {
    it(`${a.kind}: ${a.command}`, () => {
      const text = approvalQuestionText({ ...a, agent: "w1", cwd: "/w" });
      const first = text.split("\n")[0]!;
      const m = /^Agent w1 asks to run a command that (\S+) .*[^.]\.$/.exec(first);
      expect(m, first).not.toBeNull();
      expect(PROGRAM_NAMES, `the word after "that" is a verb, not a subject: ${first}`).not.toContain(m![1]!.toLowerCase());
      // Outside the command itself, no word the owner need not know.
      const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
      expect(prose, prose).not.toMatch(JARGON);
      // Each other line is a whole statement: "In:", "It:", or a sentence that ends with a period.
      for (const line of text.replace(/```[\s\S]*?```/g, "").split("\n").slice(1)) {
        if (line === "" || /^(In|It|Would lose|Latest snapshot): /.test(line)) continue;
        expect(line, line).toMatch(/^[A-Z`].*\.$/);
      }
      expect(a.why, a.why).toMatch(/^[A-Z].*\.$/);
      expect(a.why, a.why).not.toMatch(JARGON);
    });
  }

  it("asks about a tar archive in the words the owner was promised", () => {
    const unseen = all.find((a) => a.kind === "unseen" && a.command === "tar -xf o.tar")!;
    expect(unseen.risk).toBe("may copy files from anywhere on this computer, such as your SSH keys, into the folder");
    expect(unseen.what).toBe("unpacks an archive; on macOS and Windows, tar can treat a crafted archive as a list of files to copy");
    expect(unseen.why).toBe("Orchid can't see what the archive contains. Allow it only if you know where the archive came from.");
    expect(all.find((a) => a.command === "tar -tf o.tar")!.what).toMatch(/^lists an archive;/);
    expect(all.find((a) => a.command === "tar -rf o.tar a.md")!.what).toMatch(/^adds files to an archive;/);
  });
});
