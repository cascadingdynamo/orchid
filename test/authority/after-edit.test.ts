import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EDIT_RESTORED } from "../../src/authority/index.js";
import { PURPOSE_END, PURPOSE_START } from "../../src/authority/paths.js";
import { runCli } from "../../src/cli/app.js";
import { MORE_GROUPS, mergeHooks } from "../../src/init.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { addWorktree, git, tempRepo } from "../helpers.js";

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
    const edits = merged.hooks.PostToolUse!.find((g) => g.matcher === MORE_GROUPS["post-tool-use"]![0]);
    expect(edits?.matcher).toBe("Edit|Write|MultiEdit|NotebookEdit");
    expect(edits?.hooks.map((h) => h.if)).toEqual([undefined]);
    const plugin = JSON.parse(readFileSync(path.join(process.cwd(), "plugin", "hooks", "hooks.json"), "utf8")).hooks.PostToolUse as { matcher: string; hooks: { if?: string }[] }[];
    expect(plugin.find((g) => g.matcher === "Edit|Write|MultiEdit|NotebookEdit")?.hooks.map((h) => h.if)).toEqual([undefined]);
  });
});
