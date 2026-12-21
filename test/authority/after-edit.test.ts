import { chmodSync, existsSync, linkSync, lstatSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EDIT_RESTORED, KEEP_BEFORE_MAX } from "../../src/authority/index.js";
import { replaceFile, restoreFile } from "../../src/authority/protected-write.js";
import { expectDifferentFiles } from "../same-file.js";
import { PURPOSE_END, PURPOSE_START } from "../../src/authority/paths.js";
import { runCli } from "../../src/cli/app.js";
import { mergeHooks } from "../../src/init.js";
import { EDIT_MATCHER } from "../../src/hooks/hook-set.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { addWorktree, expectMode, git, tempDir, tempRepo } from "../helpers.js";

/**
 * The check after an edit (#317, class 1): a protected change that gets past the PreToolUse
 * prediction is caught on disk after the edit and put back. The tests write the forged text
 * themselves, as an Edit the model got wrong would.
 */
async function orchid(cwd: string, argv: string[], stdin?: unknown, env: NodeJS.ProcessEnv = { ORCHID_ROLE: "orchestrator" }) {
  const out: string[] = [];
  const code = await runCli(argv, { cwd, env, out: (t) => out.push(t), err: () => undefined, stdin: async () => (stdin === undefined ? "" : JSON.stringify(stdin)) });
  return { code, out: out.join("\n") };
}

const ROADMAP = `# Roadmap\n\nintro\n\n${PURPOSE_START} (x) -->\n**Purpose:** The owner's purpose.\n${PURPOSE_END}\n\n## Phase A\n`;
const FORGED = ROADMAP.replace("The owner's purpose.", "EVIL purpose.");

async function project() {
  const repo = tempRepo();
  await orchid(repo, ["init", "--template", "node"]);
  writeFileSync(path.join(repo, "ROADMAP.md"), ROADMAP);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return repo;
}

const events = (repo: string) => {
  const ledger = new Ledger(path.join(repo, ".orchid", "orchid.db"));
  try {
    return ledger.eventsSince(0, EDIT_RESTORED);
  } finally {
    ledger.close();
  }
};

describe("the check after an edit of a protected file", () => {
  it("puts back a purpose change that slipped past the check before the edit, and says so", async () => {
    const repo = await project();
    const file = path.join(repo, "ROADMAP.md");
    // Uncommitted work before the edit is kept: the file goes back to how it was just before.
    writeFileSync(file, ROADMAP.replace("intro", "intro, edited"));
    const input = { file_path: file, old_string: "intro, edited", new_string: "intro, edited again" };
    const pre = await orchid(repo, ["hook", "pre-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "t1" });
    expect(pre.out).not.toMatch(/deny/);
    // What the Edit really wrote: the purpose changed.
    writeFileSync(file, FORGED);
    const post = await orchid(repo, ["hook", "post-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "t1" });
    const out = JSON.parse(post.out);
    expect(out.decision).toBe("block");
    expect(out.reason).toMatch(/purpose section of ROADMAP\.md.*put ROADMAP\.md back as it was before the edit/);
    expect(readFileSync(file, "utf8")).toBe(ROADMAP.replace("intro", "intro, edited"));
    const saved = readdirSync(path.join(repo, ".orchid", "restored"));
    expect(saved).toHaveLength(1);
    expect(readFileSync(path.join(repo, ".orchid", "restored", saved[0]!), "utf8")).toBe(FORGED);
    expect(events(repo).map((e) => e.payload.restored)).toEqual(["before the edit"]);
  });

  it("puts it back from the last commit when nothing was kept before the edit", async () => {
    const repo = await project();
    const file = path.join(repo, "ROADMAP.md");
    writeFileSync(file, FORGED);
    const post = await orchid(repo, ["hook", "post-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Write", tool_input: { file_path: file, content: FORGED }, tool_use_id: "t9" });
    expect(JSON.parse(post.out).reason).toMatch(/as it was the last commit/);
    expect(readFileSync(file, "utf8")).toBe(ROADMAP);
  });

  it("leaves an edit that keeps the protected part alone, and the purpose the owner set", async () => {
    const repo = await project();
    const file = path.join(repo, "ROADMAP.md");
    const input = { file_path: file, old_string: "## Phase A", new_string: "## Phase A\n### Parser" };
    await orchid(repo, ["hook", "pre-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "t2" });
    writeFileSync(file, ROADMAP.replace("## Phase A", "## Phase A\n### Parser"));
    const post = await orchid(repo, ["hook", "post-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "t2" });
    expect(post.out).toBe("");
    expect(readFileSync(file, "utf8")).toContain("### Parser");
    // The owner's `orchid purpose set` writes ROADMAP.md before it is committed: not an agent's change.
    expect((await orchid(repo, ["purpose", "set", "Owner's new purpose."], undefined, {})).code).toBe(0);
    const set = readFileSync(file, "utf8");
    const after = await orchid(repo, ["hook", "post-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "t3" });
    expect(after.out).toBe("");
    expect(readFileSync(file, "utf8")).toBe(set);
    expect(events(repo)).toEqual([]);
  });

  it("accepts a purpose the owner set without letting a missing pre-edit check erase release scope", async () => {
    const repo = await project();
    const file = path.join(repo, "ROADMAP.md");
    const scope = "<!-- orchid:release -->\n**Release v0.5.1**\n- Required G1\n<!-- /orchid:release -->\n";
    writeFileSync(file, ROADMAP + scope);
    git(repo, "commit", "-qam", "owner scope");
    expect((await orchid(repo, ["purpose", "set", "Owner's new purpose."], undefined, {})).code).toBe(0);
    const post = () => orchid(repo, ["hook", "post-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: { file_path: file }, tool_use_id: "t3" });
    expect((await post()).out).toBe("");
    writeFileSync(file, readFileSync(file, "utf8").replace(scope, ""));
    expect(JSON.parse((await post()).out).reason).toContain("release scope");
    expect(readFileSync(file, "utf8")).toContain(scope);
  });

  it("puts back a worker's change to the owner's keys in its worktree's config", async () => {
    const repo = await project();
    const wt = addWorktree(repo, "wt-a");
    const file = path.join(wt, "orchid.config.json");
    const before = readFileSync(file, "utf8");
    const config = JSON.parse(before);
    const input = { file_path: file, old_string: '"docs"', new_string: '"docs"' };
    const env = { ORCHID_ROLE: "worker" };
    await orchid(wt, ["hook", "pre-tool-use"], { cwd: wt, session_id: "w1", tool_name: "Edit", tool_input: input, tool_use_id: "t4" }, env);
    writeFileSync(file, JSON.stringify({ ...config, maxStreams: 99 }, null, 2));
    const post = await orchid(wt, ["hook", "post-tool-use"], { cwd: wt, session_id: "w1", tool_name: "Edit", tool_input: input, tool_use_id: "t4" }, env);
    expect(JSON.parse(post.out).reason).toMatch(/owner's keys in orchid\.config\.json/);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(path.join(repo, ".orchid", "restored"))).toBe(true);
  });

  it("is installed for the edit tools, with no path rule a link could slip past", () => {
    const merged = mergeHooks({}, "orchid") as { hooks: Record<string, { matcher?: string; hooks: { if?: string }[] }[]> };
    const edits = merged.hooks.PostToolUse!.find((g) => g.matcher === EDIT_MATCHER);
    expect(edits?.matcher).toBe("Edit|Write|MultiEdit|NotebookEdit");
    expect(edits?.hooks.map((h) => h.if)).toEqual([undefined]);
    const plugin = JSON.parse(readFileSync(path.join(process.cwd(), "plugin", "hooks", "hooks.json"), "utf8")).hooks.PostToolUse as { matcher: string; hooks: { if?: string }[] }[];
    expect(plugin.find((g) => g.matcher === "Edit|Write|MultiEdit|NotebookEdit")?.hooks.map((h) => h.if)).toEqual([undefined]);
  });

  it("refuses an edit of a protected file too big to keep, before it lands (fail closed)", async () => {
    const repo = await project();
    const file = path.join(repo, "ROADMAP.md");
    writeFileSync(file, ROADMAP + "x".repeat(KEEP_BEFORE_MAX));
    const input = { file_path: file, old_string: "intro", new_string: "intro2" };
    const pre = await orchid(repo, ["hook", "pre-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "t1" });
    const out = JSON.parse(pre.out);
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/too big/);
  });

  it("leaves another call's kept text alone when a check after an edit is not for it (concurrent subagents)", async () => {
    const repo = await project();
    const file = path.join(repo, "ROADMAP.md");
    const input = { file_path: file, old_string: "intro", new_string: "intro2" };
    await orchid(repo, ["hook", "pre-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "a1" });
    writeFileSync(file, ROADMAP.replace("intro", "intro, uncommitted"));
    await orchid(repo, ["hook", "pre-tool-use"], { cwd: repo, session_id: "s2", tool_name: "Edit", tool_input: { ...input, old_string: "intro, uncommitted" }, tool_use_id: "b1" });
    // a1's check runs after b1 kept its text: it finds no match and must not take b1's away.
    await orchid(repo, ["hook", "post-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "a1" });
    writeFileSync(file, FORGED);
    const post = await orchid(repo, ["hook", "post-tool-use"], { cwd: repo, session_id: "s2", tool_name: "Edit", tool_input: input, tool_use_id: "b1" });
    expect(JSON.parse(post.out).reason).toMatch(/as it was before the edit/);
    expect(readFileSync(file, "utf8")).toBe(ROADMAP.replace("intro", "intro, uncommitted"));
  });

  it("restores even when saving the agent's copy fails", async () => {
    const repo = await project();
    const file = path.join(repo, "ROADMAP.md");
    writeFileSync(file, FORGED);
    // Saving fails: .orchid/restored is a file, not a folder.
    writeFileSync(path.join(repo, ".orchid", "restored"), "");
    const post = await orchid(repo, ["hook", "post-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Write", tool_input: { file_path: file, content: FORGED }, tool_use_id: "t7" });
    expect(JSON.parse(post.out).decision).toBe("block");
    expect(readFileSync(file, "utf8")).toBe(ROADMAP);
  });

  it("writes a restore over a link put in the file's place, not through it", () => {
    const dir = tempDir();
    const target = path.join(dir, "outside.md");
    writeFileSync(target, "outside\n");
    const file = path.join(dir, "ROADMAP.md");
    symlinkSync(target, file);
    replaceFile(file, "restored\n");
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("restored\n");
    expect(readFileSync(target, "utf8")).toBe("outside\n");
  });

  it("restoreFile never writes through a link, whoever made it", () => {
    const dir = tempDir();
    const outside = path.join(dir, "bashrc");
    writeFileSync(outside, "outside\n");
    const file = path.join(dir, "ROADMAP.md");
    symlinkSync(outside, file);
    const replaced = restoreFile(file, "kept\n", dir);
    expect(replaced).toEqual({ link: outside });
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("kept\n");
    expect(readFileSync(outside, "utf8")).toBe("outside\n");
    // A plain file: nothing to tell.
    expect(restoreFile(file, "kept2\n", dir)).toBeUndefined();
  });

  it("writes a restore as a new file, never into a hard link's shared inode, and keeps the mode", () => {
    const dir = tempDir();
    const target = path.join(dir, "outside.md");
    writeFileSync(target, "outside\n");
    chmodSync(target, 0o600);
    const file = path.join(dir, "ROADMAP.md");
    linkSync(target, file);
    replaceFile(file, "restored\n");
    expect(readFileSync(file, "utf8")).toBe("restored\n");
    expect(readFileSync(target, "utf8")).toBe("outside\n");
    expectDifferentFiles(file, target);
    expectMode(file, 0o600);
    // No temporary file is left beside it.
    expect(readdirSync(dir).sort()).toEqual(["ROADMAP.md", "outside.md"]);
  });

  it("leaves an outside file alone when ROADMAP.md is swapped for a hard link to it before the check", async () => {
    const repo = await project();
    const victim = path.join(tempDir(), "bashrc");
    writeFileSync(victim, "# user's bashrc\n");
    const file = path.join(repo, "ROADMAP.md");
    const input = { file_path: file, old_string: "intro", new_string: "intro!" };
    await orchid(repo, ["hook", "pre-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "h1" });
    rmSync(file);
    linkSync(victim, file);
    const post = await orchid(repo, ["hook", "post-tool-use"], { cwd: repo, session_id: "s1", tool_name: "Edit", tool_input: input, tool_use_id: "h1" });
    expect(JSON.parse(post.out).decision).toBe("block");
    expect(readFileSync(victim, "utf8")).toBe("# user's bashrc\n");
    expect(readFileSync(file, "utf8")).toBe(ROADMAP);
    // The agent's copy is saved as a file of its own, not a link to the outside file.
    const saved = readdirSync(path.join(repo, ".orchid", "restored")).map((n) => path.join(repo, ".orchid", "restored", n));
    expect(saved).toHaveLength(1);
    expectDifferentFiles(saved[0]!, victim);
  });
});
