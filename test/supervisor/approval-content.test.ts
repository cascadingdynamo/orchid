import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ALLOW } from "../../src/authority/approval.js";
import { destructiveCommand } from "../../src/authority/index.js";
import { largeFiles } from "../../src/backup/index.js";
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
const writes = (name: string, padding = 0) => `require("node:fs").writeFileSync(${JSON.stringify(name)}, "");\n${"//\n".repeat(padding)}`;
type World = Awaited<ReturnType<typeof approvalWorld>>;
const has = (t: World, name: string) => existsSync(path.join(t.place, name));
const put = (t: World, name: string, text: string | Buffer) => (mkdirSync(path.dirname(path.join(t.place, name)), { recursive: true }), writeFileSync(path.join(t.place, name), text));
const commitAll = (t: World, message = "what I have") => (git(t.place, "add", "-A"), git(t.place, "commit", "-qm", message));
/** The worker ends by itself, as its prompt tells it to when nothing is left to do without the answer. */
async function end(t: World, id: string) {
  t.session(id).endTurn();
  await vi.waitFor(() => expect(t.ledger.eventsSince(0, "worker.ended").some((e) => e.payload.agent === id)).toBe(true), { timeout: 8000 });
}

describe("the same work, committed or not (#708)", () => {
  it("the worker follows its prompt: it asks, commits what it has and ends; the next one runs the allowed line once", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "build.js", writes("built"));
    await t.worker("w1");
    expect(t.session("w1").options.systemPromptAppend!.replace(/\s+/g, " ")).toContain("commit what you have and end");
    expect((await t.run("w1", "node build.js")).allow).toBe(false);
    commitAll(t);
    await end(t, "w1");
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
    await end(t, "w1");
    t.answer(q.id, ALLOW)();
    await t.worker("w2");
    expect((await t.run("w2", "git tag v1")).allow).toBe(!another);
    expect(git(t.place, "tag", "--list")).toBe(another ? "" : "v1");
    if (another) expect(t.open()[0]!.text).toMatch(new RegExp(`You allowed this before \\(#${q.id}\\) and it never ran\\. It is asked again because .*runs git.*another commit`));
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
  it.each(["a new file it would take", "an edit elsewhere", "nothing"])("after the yes: %s", async (change) => {
    const t = await approvalWorld(LISTS_RM);
    put(t, "a.tmp", "junk\n");
    await t.worker("w1");
    const first = said(await t.run("w1", "rm ./*.tmp"));
    const question = t.open()[0]!;
    t.answer(question.id, ALLOW)();
    if (change === "a new file it would take") put(t, "notes.tmp", "a day of notes\n");
    if (change === "an edit elsewhere") put(t, "notes.md", "a day of notes\n");
    expect((await t.run("w1", "rm ./*.tmp")).allow).toBe(change === "nothing");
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
