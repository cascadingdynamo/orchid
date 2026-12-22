import { chmodSync, existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ALLOW, DENY } from "../../src/authority/approval.js";
import { OWNER } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { requestPreMergeReview } from "../../src/streams/blind-review.js";
import { git, shq } from "../helpers.js";
import { approvalWorld, said } from "./approval-world.js";

/**
 * #707 and #708, from their review: an Allow covers what the owner read, and nothing that changed
 * since. The classes: a command or loss the question hides, and a yes taken over although the code
 * or the files behind the same words are others.
 */

const RESTRICTED: OrchidConfig = { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false, restricted: { allow: [] } } };
const RM = "rm -rf health";
const writes = (name: string) => `require("node:fs").writeFileSync(${JSON.stringify(name)}, "");\n`;
type World = Awaited<ReturnType<typeof approvalWorld>>;
const has = (t: World, name: string) => existsSync(path.join(t.place, name));
const put = (t: World, name: string, text: string | Buffer) => writeFileSync(path.join(t.place, name), text);
const lastState = async (t: World, id: number) => (await t.cli("question", "show", String(id))).split("\n").at(-1)!.trim();

describe("nothing a redaction covers can run unread (#707)", () => {
  it.each([
    ["a key header with no end", `echo "-----BEGIN PRIVATE KEY-----"; ${RM}; echo done`],
    ["a command in a token's place", `API_TOKEN="$(${RM})" npm --version`],
    ["two words in a password's place", `${RM}; DB_PASSWORD="rm -rf src" sh -c 'echo $DB_PASSWORD'`],
  ])("%s: the owner is not asked, nothing runs, and the agent is told what to do", async (_name, command) => {
    const t = await approvalWorld();
    put(t, "health", "x\n");
    await t.worker("w1");
    const r = await t.run("w1", command);
    expect(said(r)).toMatch(/would hide part of this command.*environment variable or a file/s);
    expect(t.open()).toEqual([]);
    expect(has(t, "health")).toBe(true);
  });

  it("an ordinary secret beside the command is still redacted, asked about and run", async () => {
    const t = await approvalWorld();
    put(t, "health", "x\n");
    await t.worker("w1");
    const command = `API_TOKEN=abc123def456 true; ${RM}`;
    await t.run("w1", command);
    expect(t.open()[0]!.text).toContain(`API_TOKEN=[redacted] true; ${RM}`);
    t.answer(t.open()[0]!.id, ALLOW)();
    expect((await t.run("w1", command)).allow).toBe(true);
    expect(has(t, "health")).toBe(false);
  });

  it("a password in what the command does, or in a file's name, is redacted there too", async () => {
    const t = await approvalWorld();
    git(t.repo, "remote", "add", "origin", t.repo);
    await t.worker("w1");
    await t.run("w1", "git push -f https://me:hunter2secret@example.com/r.git HEAD:topic");
    put(t, "api_token=hunter2secret", "x\n");
    await t.run("w1", "rm api_token=hunter2secret");
    expect(t.open()).toHaveLength(2);
    expect(JSON.stringify(t.open())).not.toContain("hunter2secret");
    expect(JSON.stringify(t.ledger.eventsSince(0, "approval.asked"))).not.toContain("hunter2secret");
  });

  it("names a file too large for the undo point among what it loses, and says so", async () => {
    const t = await approvalWorld({ ...DEFAULT_CONFIG, backups: { ...DEFAULT_CONFIG.backups, maxFileMb: 1 } });
    put(t, "big.bin", Buffer.alloc(1024 * 1024 + 1));
    await t.worker("w1");
    expect((await t.run("w1", "rm big.bin")).allow).toBe(false);
    expect(t.open()[0]!.text).toContain("Would lose: big.bin (never committed; too large for the undo point)");
  });
});

describe("a yes that is taken over is for the same code and files (#708)", () => {
  it.each(["task worker", "blind reviewer"])("%s: a script changed since the yes is asked about again; unchanged, it runs once", async (who) => {
    for (const changed of [true, false]) {
      const t = await approvalWorld(RESTRICTED, false);
      put(t, "build.js", writes("built"));
      git(t.place, "add", "build.js");
      git(t.place, "commit", "-qm", "build");
      if (who === "blind reviewer") requestPreMergeReview(t.ledger, "s1", { head: git(t.place, "rev-parse", "HEAD"), areas: [] });
      const start = (id: string) => (who === "blind reviewer" ? t.reviewer(id) : t.worker(id));
      await start("w1");
      await t.run("w1", "node build.js");
      const q = t.open()[0]!;
      await t.restart(t.answer(q.id, ALLOW));
      await start("w2");
      const place = t.ledger.getAgent("w2")!.worktree_path!;
      if (changed) writeFileSync(path.join(place, "build.js"), writes("other"));
      const r = await t.run("w2", "node build.js");
      expect(r.allow).toBe(!changed);
      expect(existsSync(path.join(place, "other"))).toBe(false);
      expect(existsSync(path.join(place, "built"))).toBe(!changed);
      if (changed) expect(t.open()[0]!.text).toContain(`You allowed this before (#${q.id}) and it never ran. It is asked again because`);
      await t.supervisor().stop();
    }
  });

  it("a worker that goes on by itself is not asked again for its own edits elsewhere", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    put(t, "build.js", writes("built"));
    await t.worker("w1");
    await t.run("w1", "node build.js");
    t.answer(t.open()[0]!.id, ALLOW)();
    put(t, "notes.md", "meanwhile\n");
    expect((await t.run("w1", "node build.js")).allow).toBe(true);
  });

  it("the same agent started again for another task gets no yes of the first", async () => {
    const t = await approvalWorld();
    put(t, "health", "x\n");
    await t.worker("w1");
    await t.run("w1", RM);
    const q = t.open()[0]!;
    await t.restart(t.answer(q.id, ALLOW));
    t.ledger.db.prepare("UPDATE agents SET task_id = 'T2', status = 'queued' WHERE id = 'w1'").run();
    await t.supervisor().startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    expect((await t.run("w1", RM)).allow).toBe(false);
    expect(has(t, "health")).toBe(true);
  });

  it("files no snapshot keeps count too: an ignored key, a large file, and a newer stash", async () => {
    const t = await approvalWorld({ ...DEFAULT_CONFIG, backups: { ...DEFAULT_CONFIG.backups, maxFileMb: 1 } });
    put(t, ".gitignore", ".env\n");
    git(t.place, "add", ".gitignore");
    git(t.place, "commit", "-qm", "ignore");
    const stash = (text: string) => (put(t, "a.txt", text), git(t.place, "add", "a.txt"), git(t.place, "stash", "push", "-q", "-m", text));
    const cases: [string, () => void, () => void][] = [
      ["rm .env", () => put(t, ".env", "KEY=one\n"), () => (put(t, ".env", "KEY=two\n"), utimesSync(path.join(t.place, ".env"), 1, 1))],
      ["rm big.bin", () => put(t, "big.bin", Buffer.alloc(1024 * 1024 + 1)), () => put(t, "big.bin", Buffer.alloc(1024 * 1024 + 9))],
      ["git stash clear", () => stash("one"), () => stash("two")],
    ];
    await t.worker("w1");
    for (const [command, make, change] of cases) {
      make();
      expect((await t.run("w1", command)).allow, command).toBe(false);
      const q = t.open().at(-1)!;
      t.answer(q.id, ALLOW)();
      change();
      expect((await t.run("w1", command)).allow, command).toBe(false);
      expect(t.open().at(-1)!.text, command).toContain(`You allowed this before (#${q.id}) and it never ran.`);
    }
  });

  it("a file that changes while the command waits is not lost to the yes: held, then asked again as it is", async () => {
    const t = await approvalWorld(DEFAULT_CONFIG, true, 60_000);
    put(t, "health", "generated\n");
    await t.worker("w1");
    const running = t.run("w1", RM);
    await vi.waitFor(() => expect(t.open()).toHaveLength(1), { timeout: 8000 });
    put(t, "health", "a day of notes\n");
    const q = t.open()[0]!;
    t.answer(q.id, ALLOW)();
    expect(said(await running)).toContain("changed after the owner was asked");
    expect(readFileSync(path.join(t.place, "health"), "utf8")).toBe("a day of notes\n");
    expect(t.ledger.eventsSince(0, "approval.used")).toEqual([]);
    expect(await lastState(t, q.id)).toBe("Allowed; it has not run yet.");
    void t.run("w1", RM).catch(() => undefined);
    await vi.waitFor(() => expect(t.open()).toHaveLength(1), { timeout: 8000 });
    expect(t.open()[0]!.text).toContain(`You allowed this before (#${q.id}) and it never ran.`);
  });
});

describe("the owner can tell what ran (#708)", () => {
  async function asked() {
    const t = await approvalWorld();
    put(t, "health", "x\n");
    await t.worker("w1");
    await t.run("w1", RM);
    return { ...t, q: t.open()[0]! };
  }

  it("a Deny after it ran does not say it never ran", async () => {
    const t = await asked();
    t.answer(t.q.id, ALLOW)();
    expect((await t.run("w1", RM)).allow).toBe(true);
    t.ledger.changeAnswer(t.q.id, DENY, 60 * 60_000, OWNER);
    expect(await lastState(t, t.q.id)).toBe("It ran once, before you changed your answer to Deny.");
  });

  it("an Allow after a Deny the worker was told of lets it run once", async () => {
    const t = await asked();
    t.answer(t.q.id, DENY)();
    expect(said(await t.run("w1", RM))).toContain("The owner denied this command");
    expect(t.ledger.changeAnswer(t.q.id, ALLOW, 60 * 60_000, OWNER).outcome).toBe("relay");
    expect(await lastState(t, t.q.id)).toBe("Allowed; it has not run yet.");
    expect((await t.run("w1", RM)).allow).toBe(true);
    expect(has(t, "health")).toBe(false);
    expect(await lastState(t, t.q.id)).toBe("Allowed, and it ran once. That yes is used.");
    // It ran, so changing the answer back and forth gives no second run.
    t.ledger.changeAnswer(t.q.id, DENY, 60 * 60_000, OWNER);
    t.ledger.changeAnswer(t.q.id, ALLOW, 60 * 60_000, OWNER);
    put(t, "health", "x\n");
    expect((await t.run("w1", RM)).allow).toBe(false);
  });

  // A file no one can read fails the snapshot; Windows has no such mode.
  it.skipIf(process.platform === "win32")("a yes whose undo point could not be saved is unused, and nothing ran", async () => {
    const t = await approvalWorld();
    put(t, "health", "x\n");
    put(t, "locked", "x\n");
    chmodSync(path.join(t.place, "locked"), 0o000);
    await t.worker("w1");
    await t.run("w1", RM);
    const q = t.open()[0]!;
    t.answer(q.id, ALLOW)();
    expect(said(await t.run("w1", RM))).toContain("could not save an undo point");
    expect(has(t, "health")).toBe(true);
    expect(await lastState(t, q.id)).toBe("Allowed; it has not run yet.");
    chmodSync(path.join(t.place, "locked"), 0o644);
  });
});

describe("a request goes only when nothing can use it (#709)", () => {
  it("stays while another worker of the same work runs, though its task is done, and goes once that one ends", async () => {
    const t = await approvalWorld();
    put(t, "health", "x\n");
    await t.worker("w1");
    await t.run("w1", RM);
    const q = t.open()[0]!;
    await t.restart();
    await t.worker("w2");
    await t.run("w2", RM);
    t.ledger.updateTask("T1", { status: "done" });
    await new Promise((r) => setTimeout(r, 100));
    expect(t.open().map((x) => x.id)).toEqual([q.id]);
    await t.restart();
    await vi.waitFor(() => expect(t.open()).toEqual([]));
    rmSync(path.join(t.place, "health"));
  });

  it("goes when the next task reviewer recorded the review the first was cut off from", async () => {
    const t = await approvalWorld();
    put(t, "health", "x\n");
    const reviewer = async (id: string) => {
      t.ledger.registerAgent({ id, role: "worker", kind: "reviewer", task_id: "T1", stream_id: "s1", worktree_path: t.place, status: "queued" });
      await t.supervisor().startWorker({ agent: id, type: "orchid:reviewer", prompt: "Review it." });
    };
    await reviewer("r1");
    await t.run("r1", RM);
    await t.restart();
    await reviewer("r2");
    expect(t.open()).toHaveLength(1);
    await t.as("r2", "task", "review", "T1", "--verdict", "clean", "--summary", "reads well");
    t.session("r2").endTurn();
    await vi.waitFor(() => expect(t.open()).toEqual([]), { timeout: 5000 });
  });

  it("goes when the stream of a worker with no task was dropped", async () => {
    const t = await approvalWorld();
    put(t, "health", "x\n");
    t.ledger.registerAgent({ id: "w1", role: "worker", stream_id: "s1", worktree_path: t.place, status: "queued" });
    await t.supervisor().startWorker({ agent: "w1", type: "orchid:implementer", prompt: "Do it." });
    await t.run("w1", RM);
    await t.restart();
    expect(t.open()).toHaveLength(1);
    t.ledger.updateStream("s1", { status: "dropped" });
    await vi.waitFor(() => expect(t.open()).toEqual([]));
  });

  it("a reviewer whose orchid runs through node may still record its review, on its own line", async () => {
    const t = await approvalWorld(RESTRICTED, false);
    requestPreMergeReview(t.ledger, "s1", { head: git(t.place, "rev-parse", "HEAD"), areas: [] });
    await t.reviewer("r1");
    const command = `node ${shq(path.resolve("dist/cli/main.js"))} review done s1`;
    expect(said(await t.run("r1", command))).not.toContain("Record the result on its own first");
  });

  it("a review of a dropped stream cannot be recorded as one that may merge", async () => {
    const t = await approvalWorld();
    requestPreMergeReview(t.ledger, "s1", { head: git(t.place, "rev-parse", "HEAD"), areas: [] });
    t.ledger.updateStream("s1", { status: "dropped" });
    await expect(t.cli("review", "done", "s1")).rejects.toThrow("no blind review to finish");
    expect(t.ledger.eventsSince(0, "stream.reviewed")).toEqual([]);
  });
});
