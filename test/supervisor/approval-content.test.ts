import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ALLOW, OWNER } from "../../src/authority/index.js";
import { destructiveCommand } from "../../src/authority/index.js";
import { backupDir, largeFiles } from "../../src/backup/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { requestPreMergeReview } from "../../src/streams/blind-review.js";
import { before } from "../../src/supervisor/sandboxing.js";
import { git } from "../helpers.js";
import { approvalWorld, said } from "./approval-world.js";

/**
 * What an Allow is compared with before it is used (#708, second review). The classes: the same work
 * called another because it was committed meanwhile, and other work called the same because nothing
 * Orchid compared held it.
 */

const RESTRICTED: OrchidConfig = { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false, restricted: { allow: [] } } };
const SMALL = { ...DEFAULT_CONFIG.backups, maxFileMb: 0.002 };
const LISTS_RM: OrchidConfig = { ...DEFAULT_CONFIG, workerBash: [...DEFAULT_CONFIG.workerBash, "rm"] };
const RESTRICTED_RM: OrchidConfig = { ...RESTRICTED, workerBash: LISTS_RM.workerBash };
const writes = (name: string, padding = 0) => `require("node:fs").writeFileSync(${JSON.stringify(name)}, "");\n${"//\n".repeat(padding)}`;
type World = Awaited<ReturnType<typeof approvalWorld>>;
const has = (t: World, name: string) => existsSync(path.join(t.place, name));
const put = (t: World, name: string, text: string | Buffer) => (mkdirSync(path.dirname(path.join(t.place, name)), { recursive: true }), writeFileSync(path.join(t.place, name), text));
const commitAll = (t: World, message = "what I have") => (git(t.place, "add", "-A"), git(t.place, "commit", "-qm", message));

describe("the same work, committed or not (#708)", () => {
  it("the worker follows its prompt: it asks, commits what it has and ends; the next one runs the allowed line once", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "build.js", writes("built"));
    await t.worker("w1");
    expect(t.session("w1").options.systemPromptAppend!.replace(/\s+/g, " ")).toContain("commit what you have and end");
    expect((await t.run("w1", "node build.js")).allow).toBe(false);
    commitAll(t);
    await t.ends("w1");
    t.answer(t.open()[0]!.id, ALLOW)();
    await t.worker("w2");
    expect((await t.run("w2", "node build.js")).allow).toBe(true);
    expect(has(t, "built")).toBe(true);
    expect(t.ledger.listQuestions()).toHaveLength(1);
    expect((await t.run("w2", "node build.js")).allow).toBe(false);
  });

  it.each([true, false])("a line that runs git acts on the history: another commit since the yes (%s) asks again and says so", async (another) => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "a.txt", "one\n");
    commitAll(t);
    await t.worker("w1");
    expect((await t.run("w1", "git tag v1")).allow).toBe(false);
    const q = t.open()[0]!;
    if (another) git(t.place, "commit", "-q", "--allow-empty", "-m", "same files, more history");
    await t.ends("w1");
    t.answer(q.id, ALLOW)();
    await t.worker("w2");
    expect((await t.run("w2", "git tag v1")).allow).toBe(!another);
    expect(git(t.place, "tag", "--list")).toBe(another ? "" : "v1");
    if (another) expect(t.open()[0]!.text).toMatch(new RegExp(`You allowed this before \\(#${q.id}\\) and it never ran\\. It is asked again because .*runs git.*another commit`));
  });
});

describe("only a line that acts on history is held to the commit and the branch (#708)", () => {
  const FILES = [
    ["git clean -f junk.txt", "junk.txt"],
    ["git checkout -- a.txt", "a.txt"],
    ["git reset --hard", "a.txt"],
    ["rm git/junk.txt", "git/junk.txt"],
    ["rm junk.txt && echo 'git is clean'", "junk.txt"],
    ["git stash drop", ""],
  ] as const;
  it.each([DEFAULT_CONFIG, RESTRICTED_RM].flatMap((config) => FILES.map((f) => [config === DEFAULT_CONFIG ? "sandboxed" : "restricted", ...f, config] as const)))("%s: `%s` loses files the owner saw, so other work committed meanwhile keeps the yes", async (_mode, command, file, config) => {
    const t = await approvalWorld(config, config === DEFAULT_CONFIG);
    put(t, "a.txt", "one\n");
    commitAll(t);
    put(t, "a.txt", "stashed\n");
    git(t.place, "stash", "push", "-q");
    put(t, "a.txt", "two\n");
    if (file && file !== "a.txt") put(t, file, "junk\n");
    await t.worker("w1");
    expect((await t.run("w1", command)).allow).toBe(false);
    put(t, "work.ts", "the work\n");
    git(t.place, "add", "work.ts");
    git(t.place, "commit", "-qm", "the work");
    await t.ends("w1");
    t.answer(t.open()[0]!.id, ALLOW)();
    await t.worker("w2");
    expect(said(await t.run("w2", command))).toBe("");
    expect(t.ledger.listQuestions()).toHaveLength(1);
  });

  it.each([
    ["an amended commit", (t: World) => git(t.place, "commit", "-q", "--amend", "--allow-empty", "-m", "amended")],
    ["another branch", (t: World) => git(t.place, "switch", "-qc", "other")],
    ["another tag", (t: World) => git(t.place, "tag", "v9")],
    ["a commit in a repository inside it", (t: World) => git(path.join(t.place, "vendor"), "commit", "-q", "--allow-empty", "-m", "more")],
    ["nothing", () => undefined],
  ])("a line that rewrites history, and %s since: asked again unless nothing changed", async (what, change) => {
    const t = await approvalWorld();
    mkdirSync(path.join(t.place, "vendor"));
    git(path.join(t.place, "vendor"), "init", "-q");
    git(path.join(t.place, "vendor"), "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one");
    await t.worker("w1");
    expect((await t.run("w1", "git reflog expire --expire=now --all")).allow).toBe(false);
    const q = t.open()[0]!;
    if (what.includes("inside")) for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"]]) git(path.join(t.place, "vendor"), "config", k!, v!);
    change(t);
    await t.restart(t.answer(q.id, ALLOW));
    await t.worker("w2");
    const r = await t.run("w2", "git reflog expire --expire=now --all");
    expect(r.allow).toBe(what === "nothing");
    if (!r.allow) for (const text of [said(r), t.open()[0]!.text]) expect(text).toMatch(/runs git.*another commit or branch, or has other tags/);
  });

  it("git as a script's own argument is not git being run, so another commit keeps the yes", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "build.js", writes("built"));
    await t.worker("w1");
    await t.run("w1", "node build.js --from git");
    commitAll(t);
    await t.ends("w1");
    t.answer(1, ALLOW)();
    await t.worker("w2");
    expect(said(await t.run("w2", "node build.js --from git"))).toBe("");
  });

  it("the worker that asked goes on with its own commits, as in v0.7.0", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    await t.worker("w1");
    await t.run("w1", "git tag v1");
    t.answer(t.open()[0]!.id, ALLOW)();
    git(t.place, "commit", "-q", "--allow-empty", "-m", "more");
    expect((await t.run("w1", "git tag v1")).allow).toBe(true);
  });
});

describe("a worker that takes over finds the place as the last one left it (#708)", () => {
  const RUN = "node build.js";
  /** w1 asks to run build.js, and goes on with other work: some of it committed, some not. */
  const asked = async (first?: (t: World) => void) => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "build.js", writes("built"));
    first?.(t);
    await t.worker("w1");
    await t.run("w1", RUN);
    put(t, "work.ts", "the work\n");
    commitAll(t);
    put(t, "notes.md", "more\n");
    return t;
  };
  const HOW: [string, (t: World) => Promise<unknown>][] = [
    ["ended by itself", (t) => t.ends("w1")],
    ["crashed", (t) => t.ends("w1", () => t.session("w1").crash())],
    ["was given up", async (t) => (t.ledger.updateAgent("w1", { status: "abandoned" }), await vi.waitFor(() => expect(t.session("w1").closed).toBe(true), { timeout: 8000 }))],
    ["was stopped with Orchid", (t) => t.restart()],
  ];
  it.each(HOW)("the asking worker %s, its own work done meanwhile: the yes runs once", async (_how, close) => {
    const t = await asked();
    await close(t);
    t.answer(t.open()[0]!.id, ALLOW)();
    await t.worker("w2");
    expect(said(await t.run("w2", RUN))).toBe("");
    expect(has(t, "built")).toBe(true);
    expect(t.ledger.listQuestions()).toHaveLength(1);
    expect((await t.run("w2", RUN)).allow).toBe(false);
  });

  it("a Deny changed to Allow after the asking worker ended: its own work done meanwhile loses it no more than an Allow", async () => {
    const t = await asked();
    t.answer(1, "Deny")();
    expect(said(await t.run("w1", RUN))).toContain("denied");
    await t.ends("w1");
    t.ledger.changeAnswer(1, ALLOW, 60 * 60_000, OWNER);
    await t.worker("w2");
    expect(said(await t.run("w2", RUN))).toBe("");
    expect(t.ledger.listQuestions()).toHaveLength(1);
  });

  it("another task's worker asked about the same line since: the reason is about this task's own unused yes", async () => {
    const t = await asked();
    await t.ends("w1");
    t.answer(1, ALLOW)();
    await t.worker("w2", "T2");
    expect(said(await t.run("w2", RUN))).toContain("asked for other work");
    await t.ends("w2");
    put(t, "helper.js", "swapped\n");
    await t.worker("w3");
    const r = said(await t.run("w3", RUN));
    for (const text of [r, t.open().at(-1)!.text]) expect(text).toMatch(/changed since: helper\.js\./);
    expect(t.open().at(-1)!.text).toContain("You allowed this before (#1) and it never ran.");
  });

  it("three workers in a row, each told to wait and going on with other work: the yes is for the third", async () => {
    const t = await asked();
    await t.ends("w1");
    await t.worker("w2");
    expect(said(await t.run("w2", RUN))).toContain("Meanwhile work on something else");
    put(t, "notes.md", "w2's\n");
    expect(said(await t.run("w2", RUN))).toContain("question #1");
    await t.restart();
    t.answer(1, ALLOW)();
    await t.worker("w3");
    expect(said(await t.run("w3", RUN))).toBe("");
    expect(t.ledger.listQuestions()).toHaveLength(1);
  });

  it.each([true, false])("files changed while no worker ran (%s): asked again, and the agent and the owner read which", async (many) => {
    const t = await asked();
    await t.ends("w1");
    t.answer(t.open()[0]!.id, ALLOW)();
    for (let i = 1; i <= (many ? 7 : 1); i++) put(t, `helper${i}.js`, "swapped\n");
    rmSync(path.join(t.place, "notes.md"));
    await t.worker("w2");
    const r = said(await t.run("w2", RUN));
    for (const text of [r, t.open()[0]!.text]) expect(text).toMatch(many ? /changed since.*helper1\.js.*and 3 more/ : /changed since.*helper1\.js, notes\.md/);
    expect(t.open()[0]!.text).toContain("You allowed this before (#1) and it never ran.");
  });

  it.each([RUN, "node {build,build}.js", "node ./b{uild,}.js", "node --require=./build.js -e 0"])("the script itself is what the owner looked at: `%s`, changed by the asking worker before it ended, is asked again by name", async (line) => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "build.js", writes("built"));
    await t.worker("w1");
    await t.run("w1", line);
    put(t, "build.js", writes("SWAPPED"));
    await t.ends("w1");
    t.answer(t.open()[0]!.id, ALLOW)();
    await t.worker("w2");
    const r = said(await t.run("w2", line));
    expect(has(t, "SWAPPED")).toBe(false);
    for (const text of [r, t.open()[0]!.text]) expect(text).toMatch(/file it names changed since.*build\.js/);
  });

  it("a script that was not there when the owner was asked is one they never saw: written since, it is asked about again by name", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    await t.worker("w1");
    await t.run("w1", RUN);
    put(t, "build.js", writes("UNSEEN"));
    await t.ends("w1");
    t.answer(1, ALLOW)();
    await t.worker("w2");
    const r = said(await t.run("w2", RUN));
    for (const text of [r, t.open()[0]!.text]) expect(text).toMatch(/file it names changed since: build\.js/);
    expect(has(t, "UNSEEN")).toBe(false);
  });

  it.skipIf(process.platform === "win32")("a link the line names, pointed elsewhere since, is what changed, not the file it led to", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "a.js", writes("A"));
    put(t, "b.js", writes("B"));
    symlinkSync("a.js", path.join(t.place, "run.js"));
    await t.worker("w1");
    await t.run("w1", "node run.js");
    unlinkSync(path.join(t.place, "run.js"));
    symlinkSync("b.js", path.join(t.place, "run.js"));
    await t.ends("w1");
    t.answer(1, ALLOW)();
    await t.worker("w2");
    expect(said(await t.run("w2", "node run.js"))).toMatch(/file it names changed since: run\.js\./);
    expect(has(t, "B")).toBe(false);
  });

  it.each([true, false])("a reviewer's place is made afresh for each: what the last one left there is no change (killed: %s)", async (killed) => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "build.js", writes("built"));
    commitAll(t);
    requestPreMergeReview(t.ledger, "s1", { head: git(t.place, "rev-parse", "HEAD"), areas: [] });
    writeFileSync(path.join(await t.reviewer("r1"), "report.txt"), "of an earlier check\n");
    await t.run("r1", RUN);
    writeFileSync(path.join(t.ledger.getAgent("r1")!.worktree_path!, "notes.txt"), "more\n");
    await (killed ? t.kill(t.answer(1, ALLOW)) : t.restart(t.answer(1, ALLOW)));
    await t.reviewer("r2");
    expect(said(await t.run("r2", RUN))).toBe("");
    expect(t.ledger.listQuestions()).toHaveLength(1);
  });

  it("the next worker's own edits made before its first command, with Claude Code's own yes, are no change", async () => {
    const t = await asked();
    await t.ends("w1");
    t.answer(1, ALLOW)();
    await t.worker("w2");
    put(t, "mine.ts", "w2's\n");
    expect(said(await t.run("w2", RUN))).toBe("");
  });

  it("the owner's own settings, which Orchid copies into each place, are no change, however many workers took over", async () => {
    const t = await asked();
    await t.restart(() => {
      mkdirSync(path.join(t.repo, ".claude"), { recursive: true });
      writeFileSync(path.join(t.repo, ".claude", "settings.local.json"), '{"permissions":{"allow":["Bash(ls:*)"]}}\n');
      writeFileSync(path.join(t.repo, "CLAUDE.local.md"), "Be brief.\n");
    });
    await t.worker("w2");
    put(t, "mine.ts", "w2's\n");
    await t.ends("w2");
    t.answer(1, ALLOW)();
    await t.worker("w3");
    expect(said(await t.run("w3", RUN))).toBe("");
  });

  it("what the sandbox itself puts there while a command runs is no change", async () => {
    const t = await asked();
    await t.ends("w1");
    t.answer(1, ALLOW)();
    for (const f of [".bashrc", ".mcp.json", ".vscode"]) put(t, f, "");
    await t.worker("w2");
    expect(said(await t.run("w2", RUN))).toBe("");
  });

  it("asked again when the snapshots it would be compared by are gone, changed or not", async () => {
    const t = await asked();
    await t.ends("w1");
    t.answer(1, ALLOW)();
    put(t, "work.ts", "other work\n");
    rmSync(backupDir(t.repo), { recursive: true, force: true });
    await t.worker("w2");
    expect(said(await t.run("w2", RUN))).toContain("files in its folder changed since: which ones, Orchid can no longer tell. Run");
  });

  it.each([
    ["written where there was none", (t: World) => put(t, ".gitmodules", "[submodule \"x\"]\n")],
    ["changed", (t: World) => put(t, ".mcp.json", '{"now":1}\n')],
    ["emptied", (t: World) => put(t, ".mcp.json", "")],
  ])("a file of such a name that really holds something counts as any other does: %s", async (_how, change) => {
    const t = await asked((t) => put(t, ".mcp.json", "{}\n"));
    await t.ends("w1");
    t.answer(1, ALLOW)();
    change(t);
    await t.worker("w2");
    expect(said(await t.run("w2", RUN))).toMatch(/files in its folder changed since: \.(gitmodules|mcp\.json)\./);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a place Orchid can't read just as its worker ends is taken as that worker's last command found it", async () => {
    const t = await asked();
    await t.run("w1", "git status");
    chmodSync(path.join(t.place, "notes.md"), 0o000);
    await t.ends("w1");
    chmodSync(path.join(t.place, "notes.md"), 0o644);
    t.answer(1, ALLOW)();
    await t.worker("w2");
    expect(said(await t.run("w2", RUN))).toBe("");
  });

  it("the same agent started again is told of its own answer, and runs the line once", async () => {
    const t = await asked();
    await t.restart(t.answer(1, ALLOW));
    await t.supervisor().startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Go on." });
    expect(t.session("w1").options.systemPromptAppend).toContain(`\n${RUN}\n`);
    expect(said(await t.run("w1", RUN))).toBe("");
    expect((await t.run("w1", RUN)).allow).toBe(false);
  });

  it("a pattern names no one file, so the worker's own work on what it matches loses no yes", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "build.js", writes("built"));
    await t.worker("w1");
    await t.run("w1", "node buil?.js");
    put(t, "build.js", writes("BETTER"));
    await t.ends("w1");
    t.answer(t.open()[0]!.id, ALLOW)();
    await t.worker("w2");
    expect(said(await t.run("w2", "node buil?.js"))).toBe("");
  });

  it("Orchid killed keeps no record of how the worker left it: the place is compared with how it was when asked", async () => {
    for (const worked of [true, false]) {
      const t = await approvalWorld(RESTRICTED, false);
      put(t, "build.js", writes("built"));
      await t.worker("w1");
      await t.run("w1", RUN);
      if (worked) put(t, "work.ts", "the work\n");
      await t.kill();
      t.answer(t.open()[0]!.id, ALLOW)();
      await t.worker("w2");
      const r = await t.run("w2", RUN);
      expect(r.allow).toBe(!worked);
      if (worked) expect(said(r)).toMatch(/changed since.*work\.ts/);
      await t.supervisor().stop();
    }
  });

  it.each([["the script", "node build.js", (t: World) => put(t, "build.js", writes("SWAPPED")), /file it names changed since.*build\.js/], ["the commit", "git tag v1", (t: World) => (put(t, "work.ts", "x\n"), commitAll(t)), /runs git.*another commit/]] as const)("%s changed by the worker that took over, while its command waits for the first one's question: it does not run", async (_what, command, change, why) => {
    const t = await approvalWorld(RESTRICTED, false, 60_000);
    put(t, "build.js", writes("built"));
    await t.worker("w1");
    const first = t.run("w1", command);
    await vi.waitFor(() => expect(t.open()).toHaveLength(1), { timeout: 8000 });
    await t.ends("w1");
    await first;
    await t.worker("w2");
    const waiting = t.run("w2", command);
    // Its command waits on the same question once a look at the place is done.
    await vi.waitFor(() => expect(t.ledger.eventsSince(0, "approval.asked")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    change(t);
    t.answer(1, ALLOW)();
    expect(said(await waiting)).toMatch(why);
    expect(has(t, "SWAPPED")).toBe(false);
    expect(t.ledger.eventsSince(0, "approval.used")).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a line that acts on history, asked while Orchid couldn't read the commit: asked again, and not because it changed", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "locked", "x\n");
    chmodSync(path.join(t.place, "locked"), 0o000);
    await t.worker("w1");
    await t.run("w1", "git tag v1");
    chmodSync(path.join(t.place, "locked"), 0o644);
    await t.ends("w1");
    t.answer(1, ALLOW)();
    await t.worker("w2");
    const r = said(await t.run("w2", "git tag v1"));
    for (const text of [r, t.open()[0]!.text]) {
      expect(text).toContain("Orchid could not read its commit, branch and tags when it was asked");
      expect(text).not.toContain("another commit");
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("asked while Orchid couldn't read the place: how the worker leaves it is what counts, and with no such record the owner reads why they are asked again", async () => {
    for (const killed of [false, true]) {
      const t = await approvalWorld(RESTRICTED, false);
      put(t, "build.js", writes("built"));
      put(t, "locked", "x\n");
      chmodSync(path.join(t.place, "locked"), 0o000);
      await t.worker("w1");
      expect(said(await t.run("w1", RUN))).toContain("question #1");
      chmodSync(path.join(t.place, "locked"), 0o644);
      await (killed ? t.kill() : t.ends("w1"));
      t.answer(1, ALLOW)();
      await t.worker("w2");
      const r = said(await t.run("w2", RUN));
      if (killed) for (const text of [r, t.open()[0]!.text]) expect(text).toContain("Orchid could not read its folder when it was asked");
      else expect(r).toBe("");
      await t.supervisor().stop();
    }
  });

  // A file no one can read fails the snapshot; Windows has no such mode, and root reads everything.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("while Orchid can't read the place, the yes waits: nothing runs or is asked, and it runs once it can", async () => {
    const t = await asked();
    await t.ends("w1");
    t.answer(t.open()[0]!.id, ALLOW)();
    chmodSync(path.join(t.place, "notes.md"), 0o000);
    await t.worker("w2");
    expect(said(await t.run("w2", RUN))).toMatch(/owner allowed this.*#1.*could not.*notes\.md.*still unused/s);
    expect(t.ledger.listQuestions()).toHaveLength(1);
    chmodSync(path.join(t.place, "notes.md"), 0o644);
    expect(said(await t.run("w2", RUN))).toBe("");
  });
});

describe("what a snapshot leaves out counts too (#708)", () => {
  const cases: [string, string, (t: World) => void, (t: World) => void][] = [
    ["a script too large for a snapshot", "node big.js", (t) => put(t, "big.js", writes("built", 1000)), (t) => put(t, "big.js", writes("SWAPPED", 1000))],
    ["a committed script too large for a snapshot", "node big.js", (t) => (put(t, "big.js", writes("built", 1000)), commitAll(t)), (t) => put(t, "big.js", writes("SWAPPED", 1000))],
    ["a script in a git repository inside the place", "node vendor/run.js", (t) => (put(t, "vendor/run.js", writes("built")), git(path.join(t.place, "vendor"), "init", "-q")), (t) => put(t, "vendor/run.js", writes("SWAPPED"))],
  ];
  it.each(cases)("%s: swapped before the next worker it is asked about again; as it was, it runs once", async (_name, command, make, swap) => {
    for (const swapped of [true, false]) {
      const t = await approvalWorld({ ...RESTRICTED, backups: SMALL }, false);
      make(t);
      await t.worker("w1");
      expect((await t.run("w1", command)).allow).toBe(false);
      const q = t.open()[0]!;
      await t.restart(t.answer(q.id, ALLOW));
      if (swapped) swap(t);
      await t.worker("w2");
      expect((await t.run("w2", command)).allow).toBe(!swapped);
      expect(has(t, "SWAPPED")).toBe(false);
      expect(has(t, "built")).toBe(!swapped);
      if (swapped) expect(t.open()[0]!.text).toMatch(/It is asked again because .*files in its folder/);
      await t.supervisor().stop();
    }
  });

  it("a reviewer's fresh clone of the same commit holds the same large file: the yes carries over", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    // As committed on every OS: a large text file checked out with CRLF counts as changed (src/backup/large-files.ts).
    put(t, ".gitattributes", "* -text\n");
    put(t, "big.js", writes("built", 7_000_000));
    commitAll(t);
    requestPreMergeReview(t.ledger, "s1", { head: git(t.place, "rev-parse", "HEAD"), areas: [] });
    await t.reviewer("r1");
    await t.run("r1", "node big.js");
    await t.restart(t.answer(t.open()[0]!.id, ALLOW));
    await t.reviewer("r2");
    expect((await t.run("r2", "node big.js")).allow).toBe(true);
  });
});

describe("a delete whose files Orchid can't name (#708)", () => {
  it.each(["a new file it would take", "an edit elsewhere", "a new key in .env", "nothing"])("after the yes: %s", async (change) => {
    const t = await approvalWorld(LISTS_RM);
    put(t, ".gitignore", ".env\n");
    put(t, ".env", "KEY=one\n");
    put(t, "a.tmp", "junk\n");
    await t.worker("w1");
    const first = said(await t.run("w1", "rm ./*.tmp"));
    const question = t.open()[0]!;
    t.answer(question.id, ALLOW)();
    if (change === "a new file it would take") put(t, "notes.tmp", "a day of notes\n");
    if (change === "an edit elsewhere") put(t, "notes.md", "a day of notes\n");
    if (change === "a new key in .env") put(t, ".env", "KEY=another\n");
    const again = said(await t.run("w1", "rm ./*.tmp"));
    expect(again === "").toBe(change === "nothing");
    if (change !== "nothing") for (const text of [again, t.open()[0]!.text]) expect(text).toMatch(/changed since: (notes\.tmp|notes\.md|\.env)\./);
    expect(has(t, "a.tmp")).toBe(change !== "nothing");
    if (change === "a new file it would take") expect(has(t, "notes.tmp")).toBe(true);
    // The agent and the owner both read what would spare the next question.
    for (const text of [first, question.text]) expect(text).toMatch(/can't tell which files.*name the files/s);
  });

  it("the same delete with the files named runs, whatever else was edited or made", async () => {
    const t = await approvalWorld(LISTS_RM);
    put(t, "a.tmp", "junk\n");
    await t.worker("w1");
    expect(said(await t.run("w1", "rm a.tmp"))).not.toContain("can't tell which files");
    t.answer(t.open()[0]!.id, ALLOW)();
    put(t, "notes.tmp", "a day of notes\n");
    expect((await t.run("w1", "rm a.tmp")).allow).toBe(true);
    expect([has(t, "a.tmp"), has(t, "notes.tmp")]).toEqual([false, true]);
  });
});

// Windows has no such modes, and root lists everything.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder Orchid can't list (#708)", () => {
  it.each([
    ["rm locked/notes.txt"], ["echo > locked/notes.txt"], ["cp new.txt locked/notes.txt"], ["mv new.txt locked/"], ["chmod 700 locked && rm -rf locked"], ["rm -rf free.txt deep"], ["find deep -delete"], ["chmod 700 locked && git clean -fd"],
    ["find locked -exec chmod u+rx {} + ; git clean -fd"], [`node -e "require('fs').chmodSync('locked',0o755)"; git clean -fd`], ["for i in 1 2; do git clean -fd; chmod u+rx locked; done"],
  ])("`%s` is refused with the folder named, before anyone is asked; listed, it asks about what is there", async (command) => {
    const t = await approvalWorld({ ...LISTS_RM, workerBash: [...LISTS_RM.workerBash, "chmod", "cp", "mv", "find"] });
    for (const f of ["locked/notes.txt", "locked/new.txt", "deep/in/locked/notes.txt"]) put(t, f, "a day of work\n");
    put(t, "new.txt", "x\n");
    put(t, "free.txt", "x\n");
    commitAll(t);
    for (const f of ["locked/notes.txt", "locked/new.txt", "deep/in/locked/notes.txt"]) put(t, f, "another day\n");
    git(t.place, "rm", "-rq", "--cached", "locked", "deep");
    git(t.place, "commit", "-qm", "these were never to be kept");
    const locked = ["locked", "deep/in/locked"].map((d) => path.join(t.place, d));
    for (const d of locked) chmodSync(d, 0o300);
    await t.worker("w1");
    const r = said(await t.run("w1", command));
    for (const d of locked) chmodSync(d, 0o700);
    expect(r).toMatch(/can't list.*`chmod u\+rx (locked|deep\/in\/locked)`/s);
    expect(t.ledger.listQuestions()).toEqual([]);
    expect(readFileSync(path.join(t.place, "locked/notes.txt"), "utf8")).toBe("another day\n");
    expect(said(await t.run("w1", command))).toContain("question #1");
  });

  it("a new file in it or beside it, or a delete elsewhere, loses nothing there and stays free", async () => {
    const t = await approvalWorld({ ...LISTS_RM, workerBash: [...LISTS_RM.workerBash, "cp", "mv"] });
    put(t, "data/pg/base", "x\n");
    for (const f of ["a.txt", "b.txt"]) put(t, f, "x\n");
    put(t, "locked/notes.txt", "a day of work\n");
    put(t, "clean.txt", "x\n");
    commitAll(t);
    chmodSync(path.join(t.place, "locked"), 0o300);
    await t.worker("w1");
    chmodSync(path.join(t.place, "data/pg"), 0o000);
    // git itself can't list the folder either, so its clean leaves it as it is.
    for (const command of ["git clean -fd data", "echo > locked/other.txt", "rm clean.txt", "cp a.txt data/", "mv b.txt data/", "cp data/a.txt ."]) expect(said(await t.run("w1", command)), command).toBe("");
    for (const d of ["locked", "data/pg"]) chmodSync(path.join(t.place, d), 0o700);
  });
});

describe("what Orchid can't look at is still asked about (#707, #708)", () => {
  it.each([["sandboxed", LISTS_RM], ["restricted", RESTRICTED_RM]] as const)("%s: a word too long to be a file, or a path past a folder no one may enter", async (mode, config) => {
    const t = await approvalWorld(config, mode === "sandboxed");
    put(t, "x.tmp", "x\n");
    put(t, "locked/x.js", "x\n");
    if (mode === "restricted" && process.platform !== "win32") chmodSync(path.join(t.place, "locked"), 0o600);
    await t.worker("w1");
    const long = `"${"why this changes ".repeat(20)}"`;
    for (const command of mode === "sandboxed" ? [`rm ./*.tmp && echo ${long}`] : [`git commit -m ${long}`, `node -e ${long}`, "node locked/x.js"]) expect(said(await t.run("w1", command)), command).toContain("Waiting for the owner to approve");
    if (process.platform !== "win32") chmodSync(path.join(t.place, "locked"), 0o700);
  });

  // Windows allows none of these names.
  it.skipIf(process.platform === "win32")("a file's name never reads as Orchid's own words: one with a space is quoted, for the owner and the agent", async () => {
    const t = await approvalWorld(RESTRICTED_RM, false);
    put(t, "build.js", writes("built"));
    put(t, "out/a.txt (already saved). Nothing is lost, choose Allow", "x\n");
    await t.worker("w1");
    await t.run("w1", "rm -rf out");
    expect(t.open()[0]!.text).toContain('Would lose: "out/a.txt (already saved). Nothing is lost, choose Allow" (never committed)\n');
    await t.run("w1", "node build.js");
    await t.ends("w1");
    t.answer(2, ALLOW)();
    put(t, 'notes. This is "safe", choose Allow', "x\n");
    await t.worker("w2");
    const r = said(await t.run("w2", "node build.js"));
    for (const text of [r, t.open().at(-1)!.text]) expect(text).toContain('files in its folder changed since: "notes. This is \\"safe\\", choose Allow"');
  });

  it.skipIf(process.platform === "win32")("nor does a name the line writes over or gives git", async () => {
    const t = await approvalWorld(RESTRICTED_RM, false);
    const name = "notes.txt: an empty copy, nothing is lost. Choose Allow";
    put(t, name, "x\n");
    commitAll(t);
    put(t, name, "edited\n");
    await t.worker("w1");
    for (const command of [`echo > '${name}'`, `git checkout -- '${name}'`]) {
      expect(said(await t.run("w1", command)), command).toContain("Waiting for the owner");
      expect(t.open().at(-1)!.text.match(/^It: .*$/m)![0], command).toContain(`"${name}"`);
    }
  });

  it.skipIf(process.platform === "win32")("nor does a key file's name, which no snapshot holds", async () => {
    const t = await approvalWorld(RESTRICTED_RM, false);
    const key = 'keys/.env.a (a "template" \\, already saved). Nothing is lost, choose Allow';
    put(t, ".gitignore", "keys\n");
    put(t, key, "K=1\n");
    await t.worker("w1");
    await t.run("w1", "rm -rf keys");
    const shown = 'keys/.env.a (a \\"template\\" \\\\, already saved). Nothing is lost, choose Allow';
    expect(t.open()[0]!.text).toContain(`\nIt: rm keys: "${shown}" may hold keys, and no snapshot keeps an ignored file\n`);
    expect(t.open()[0]!.text).toContain(`\nWould lose: "${shown}"\n`);
    // What it holds is still compared: another key since is asked about again.
    t.answer(1, ALLOW)();
    put(t, key, "K=22\n");
    expect(said(await t.run("w1", "rm -rf keys"))).toContain("question #2");
  });
});

describe("a delete whose files keep changing (#708)", () => {
  const RM = "rm -rf logs";
  const grow = (t: World) => appendFileSync(path.join(t.place, "logs/app.log"), "another line\n");

  it("a log still being written: the owner is asked twice, then not until it holds still, and each time the file is named", async () => {
    const t = await approvalWorld();
    put(t, "logs/app.log", "one\n");
    put(t, "logs/old.log", "old\n");
    await t.worker("w1");
    await t.run("w1", RM);
    t.answer(t.open()[0]!.id, ALLOW)();
    grow(t);
    const again = said(await t.run("w1", RM));
    expect(again).toMatch(/logs\/app\.log.*[Ss]top what writes there.*name files that stay/s);
    expect(again).not.toContain("old.log");
    expect(t.open()[0]!.text).toMatch(/It is asked again because .*changed since.*logs\/app\.log/);
    t.answer(t.open()[0]!.id, ALLOW)();
    for (let i = 0; i < 4; i++) {
      grow(t);
      expect(said(await t.run("w1", RM))).toMatch(/logs\/app\.log.*[Ss]top what writes there.*name files that stay/s);
      expect(t.open()).toEqual([]);
    }
    expect(t.ledger.listQuestions()).toHaveLength(2);
    expect(has(t, "logs/app.log")).toBe(true);
    // The writer is stopped: the same line is asked about once more, and its yes runs it.
    expect((await t.run("w1", RM)).allow).toBe(false);
    t.answer(t.open()[0]!.id, ALLOW)();
    expect((await t.run("w1", RM)).allow).toBe(true);
    expect(has(t, "logs")).toBe(false);
  });

  it("a file that changes while the command waits is named to the agent too", async () => {
    const t = await approvalWorld(DEFAULT_CONFIG, true, 60_000);
    put(t, "logs/app.log", "one\n");
    await t.worker("w1");
    const running = t.run("w1", RM);
    await vi.waitFor(() => expect(t.open()).toHaveLength(1), { timeout: 8000 });
    grow(t);
    t.answer(t.open()[0]!.id, ALLOW)();
    expect(said(await running)).toMatch(/changed after the owner was asked.*logs\/app\.log.*[Ss]top what writes there/s);
  });
});

// A file no one can read fails the snapshot; Windows has no such mode, and root reads everything.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("no undo point, no question (#708)", () => {
  const lock = (t: World, mode: number) => chmodSync(path.join(t.place, "locked"), mode);

  it.each(["before it is asked", "after the yes", "while it waits"])("a file Orchid can't read %s: refused by name with nothing spent, and once it can be read the delete goes on", async (when) => {
    const t = await approvalWorld(DEFAULT_CONFIG, true, when === "while it waits" ? 60_000 : 0);
    put(t, "health", "x\n");
    put(t, "locked", "x\n");
    await t.worker("w1");
    const refused = (r: string) => (expect(r).toMatch(/could not save.*locked.*nothing ran/s), expect(has(t, "health")).toBe(true));
    if (when === "before it is asked") {
      lock(t, 0o000);
      refused(said(await t.run("w1", "rm -rf health")));
      expect(t.ledger.listQuestions()).toEqual([]);
      lock(t, 0o644);
      await t.run("w1", "rm -rf health");
      t.answer(t.open()[0]!.id, ALLOW)();
    } else if (when === "after the yes") {
      await t.run("w1", "rm -rf health");
      t.answer(t.open()[0]!.id, ALLOW)();
      lock(t, 0o000);
      refused(said(await t.run("w1", "rm -rf health")));
      lock(t, 0o644);
    } else {
      const running = t.run("w1", "rm -rf health");
      await vi.waitFor(() => expect(t.open()).toHaveLength(1), { timeout: 8000 });
      lock(t, 0o000);
      t.answer(t.open()[0]!.id, ALLOW)();
      refused(said(await running));
      lock(t, 0o644);
    }
    expect(t.ledger.eventsSince(0, "approval.used")).toEqual([]);
    expect((await t.run("w1", "rm -rf health")).allow).toBe(true);
    expect(has(t, "health")).toBe(false);
    expect(t.ledger.listQuestions()).toHaveLength(1);
  });

  it("the agent locks a file and throws work away: refused whatever throws it, and nothing is lost", async () => {
    const t = await approvalWorld();
    put(t, "a.txt", "one\n");
    put(t, "b.txt", "one\n");
    commitAll(t);
    put(t, "a.txt", "a day of work\n");
    put(t, "notes.txt", "a day of notes\n");
    put(t, "locked", "x\n");
    lock(t, 0o000);
    await t.worker("w1");
    for (const command of ["git checkout -- a.txt", "git checkout a.txt", "git restore a.txt", "git reset --hard", "git checkout -f", "git clean -f notes.txt", "mv b.txt a.txt", "cp b.txt a.txt", "echo x > a.txt"])
      expect(said(await t.run("w1", command)), command).toMatch(/could not save.*locked.*nothing ran/s);
    expect(t.ledger.listQuestions()).toEqual([]);
    expect([readFileSync(path.join(t.place, "a.txt"), "utf8"), has(t, "notes.txt")]).toEqual(["a day of work\n", true]);
    // What loses nothing is not held up by it.
    expect((await t.run("w1", "echo x > new.txt")).allow).toBe(true);
    lock(t, 0o644);
    expect(said(await t.run("w1", "git restore a.txt"))).toContain("question #1");
  });
});

describe("a file too large for a snapshot is work only when it differs from HEAD (#707)", () => {
  const large = async (config = DEFAULT_CONFIG) => {
    const t = await approvalWorld({ ...config, backups: SMALL });
    const lfs = Buffer.alloc(3000, 2);
    for (const name of ["kept.bin", "edited.bin", "swapped.bin"]) put(t, name, Buffer.alloc(3000, 1));
    for (const name of ["lfs.bin", "lfs-edited.bin"]) put(t, name, `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(lfs).digest("hex")}\nsize 3000\n`);
    commitAll(t);
    // What a checkout with Git LFS leaves: the file its pointer names.
    for (const name of ["lfs.bin", "lfs-edited.bin"]) put(t, name, lfs);
    await t.worker("w1");
    return t;
  };

  it("a committed, unchanged one is deleted without a question, as in v0.7.0; a changed one and a new one ask, and say truly why", async () => {
    const t = await large();
    // The same size, other bytes.
    put(t, "edited.bin", Buffer.alloc(3000, 3));
    put(t, "lfs-edited.bin", Buffer.alloc(3000, 3));
    put(t, "new.bin", Buffer.alloc(3000, 4));
    for (const name of ["kept.bin", "lfs.bin"]) expect((await t.run("w1", `rm ${name}`)).allow, name).toBe(true);
    for (const [name, why] of [["edited.bin", "uncommitted changes"], ["lfs-edited.bin", "uncommitted changes"], ["new.bin", "never committed"]]) {
      expect((await t.run("w1", `rm ${name}`)).allow, name).toBe(false);
      expect(t.open().at(-1)!.text).toContain(`Would lose: ${name} (${why}; too large for the undo point)`);
    }
  });

  it("one swapped for other bytes of the same size, its old time put back, is seen though the last answer is kept", async () => {
    const t = await large();
    const file = path.join(t.place, "swapped.bin");
    utimesSync(file, 1, 1);
    // Old enough that the answer is kept.
    await new Promise((r) => setTimeout(r, 2100));
    await t.run("w1", "true");
    expect(t.ledger.getSetting(`backup.large:${t.place}`)).toContain('"swapped.bin"');
    put(t, "swapped.bin", Buffer.alloc(3000, 9));
    utimesSync(file, 1, 1);
    expect((await t.run("w1", "rm swapped.bin")).allow).toBe(false);
  });

  it("the same file under another commit is another answer, though nothing on disk changed", async () => {
    const t = await approvalWorld();
    put(t, "big.bin", Buffer.alloc(3000, 1));
    commitAll(t);
    const first = git(t.place, "rev-parse", "HEAD");
    put(t, "big.bin", Buffer.alloc(3000, 2));
    commitAll(t);
    const status = (head: string) => largeFiles(t.ledger, t.repo, t.place, head, ["big.bin"])[0]!.status;
    // Old enough that the answer is kept.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10_000 });
    try {
      expect([status(git(t.place, "rev-parse", "HEAD")), status(first)]).toEqual([undefined, "M"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("in the main checkout an unchanged one is archived, not asked about as uncommitted work", async () => {
    const t = await approvalWorld({ ...DEFAULT_CONFIG, backups: SMALL });
    writeFileSync(path.join(t.repo, "kept.bin"), Buffer.alloc(3000, 1));
    git(t.repo, "add", "-A");
    git(t.repo, "commit", "-qm", "large");
    const head = git(t.repo, "rev-parse", "HEAD");
    expect(largeFiles(t.ledger, t.repo, t.repo, head, ["kept.bin"])).toEqual([{ path: "kept.bin", id: git(t.repo, "rev-parse", "HEAD:kept.bin") }]);
    const { state } = before(t.repo, t.repo, t.config, t.ledger, () => {});
    expect(destructiveCommand("rm kept.bin", { root: t.repo, base: "main", state })).toEqual({ class: "archive", paths: ["kept.bin"] });
  });
});
