import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ALLOW, DENY } from "../../src/authority/approval.js";
import { getUndoPoint, OWNER } from "../../src/authority/index.js";
import { setHostAllowed } from "../../src/authority/network.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { requestPreMergeReview } from "../../src/streams/blind-review.js";
import { approve } from "../../src/supervisor/sandboxing.js";
import { git, shq } from "../helpers.js";
import { approvalWorld, said } from "./approval-world.js";

/**
 * #707 and #708, from their review: an Allow covers what the owner read, and nothing that changed
 * since. The classes: a command or loss the question hides, and a yes taken over although the code
 * or the files behind the same words are others.
 */

const RESTRICTED: OrchidConfig = { ...DEFAULT_CONFIG, agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false, restricted: { allow: [] } } };
/** Restricted, with every program these lines name listed, so only the owner's yes is left to ask for. */
const OPEN: OrchidConfig = { ...RESTRICTED, workerBash: [...DEFAULT_CONFIG.workerBash, "bash", "sh", ".", "curl", "auth=pwn.sh", "./auth=pwn.sh"] };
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
    // Without a sandbox (Windows) the last two are refused before that, for the variable they set.
    if (process.platform !== "win32") expect(said(r)).toMatch(/would hide part of this command.*environment variable or a file/s);
    expect(r.allow).toBe(false);
    expect(t.open()).toEqual([]);
    expect(has(t, "health")).toBe(true);
  });

  // Without a sandbox (Windows) a line can't set a variable; the restricted cases below stand for it there.
  it.skipIf(process.platform === "win32")("an ordinary secret beside the command is still redacted, asked about and run", async () => {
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

  it.each([
    ["the folder it deletes", "rm -rf sk-learn-experiments-2026", "sk-learn-experiments-2026/run.sh"],
    ["the folder a file it deletes is in", "rm sk-learn-experiments-2026/run.sh", "sk-learn-experiments-2026/run.sh"],
    ["a file it deletes, shown elsewhere on the line", "echo password=pwn.sh.; rm password=pwn.sh", "password=pwn.sh"],
    ["a pattern that names it", "rm -rf sk-learn-experiments-20*", "sk-learn-experiments-2026/run.sh"],
    ["a file after a sign", "rm notes; cat --file=sk-learn-experiments-2026/run.sh", "sk-learn-experiments-2026/run.sh"],
  ])("%s: the owner is not asked to decide on [redacted], and the agent is told to name it another way", async (_name, command, file) => {
    const t = await approvalWorld({ ...DEFAULT_CONFIG, workerBash: [...DEFAULT_CONFIG.workerBash, "rm"] });
    mkdirSync(path.dirname(path.join(t.place, file)), { recursive: true });
    put(t, file, "x\n");
    put(t, "notes", "x\n");
    await t.worker("w1");
    const r = said(await t.run("w1", command));
    expect(r).toMatch(/would see only \[redacted\] where it names.*Refer to it another way/s);
    expect(r).not.toMatch(/sk-learn|pwn/);
    expect(t.ledger.listQuestions()).toEqual([]);
    expect(has(t, file)).toBe(true);
    // Named another way, it is asked about and runs.
    renameSync(path.join(t.place, file.split("/")[0]!), path.join(t.place, "experiments"));
    await t.run("w1", "rm -rf experiments");
    t.answer(t.open()[0]!.id, ALLOW)();
    expect((await t.run("w1", "rm -rf experiments")).allow).toBe(true);
  });

  it.each(["./auth=pwn.sh", "bash token=pwn.sh", ". ./token=pwn.sh", "bash --password pwn.sh", "cd sub && bash token=in.sh", "bash <<X\nsh token=pwn.sh\nX", ...(process.platform === "win32" ? [] : ["node -e 'require(\"./token=pwn.sh\")'"])])("restricted: %s hides what it runs, so the owner is not asked", async (command) => {
    const t = await approvalWorld(OPEN, false);
    mkdirSync(path.join(t.place, "sub"));
    for (const name of ["auth=pwn.sh", "token=pwn.sh", "pwn.sh", "sub/token=in.sh"]) put(t, name, "touch pwned\n");
    await t.worker("w1");
    expect(said(await t.run("w1", command))).toContain("would see only [redacted] where it names the program it runs");
    expect(t.ledger.listQuestions()).toEqual([]);
  });

  it.each(["node build.js --token hunter2secret", "node build.js src --token s", "curl -H 'Authorization: Bearer abc.def12345' https://example.com/src"])("restricted: an ordinary secret in %s is redacted and asked about", async (command) => {
    const t = await approvalWorld(OPEN, false);
    mkdirSync(path.join(t.place, "src"));
    put(t, "build.js", writes("built"));
    await t.worker("w1");
    expect(said(await t.run("w1", command))).toContain("Waiting for the owner");
    expect(t.open()[0]!.text).toContain("[redacted]");
  });

  it("a password in what the command does, or in a file's name, is redacted there too", async () => {
    const t = await approvalWorld();
    git(t.repo, "remote", "add", "origin", t.repo);
    await t.worker("w1");
    await t.run("w1", "git push -f https://me:hunter2secret@example.com/r.git HEAD:topic");
    put(t, "api_token=hunter2secret", "x\n");
    put(t, "notes", "x\n");
    await t.run("w1", "git clean -f");
    expect(t.open()).toHaveLength(2);
    expect(JSON.stringify(t.open())).not.toContain("hunter2secret");
    expect(JSON.stringify(t.ledger.eventsSince(0, "approval.asked"))).not.toContain("hunter2secret");
  });

  it("what is uncommitted is judged by the commit HEAD names now, though no file changed since the last look", async () => {
    const t = await approvalWorld();
    put(t, "a.txt", "work\n");
    await t.worker("w1");
    await t.run("w1", "ls");
    const before = git(t.place, "rev-parse", "HEAD");
    git(t.place, "add", "a.txt");
    git(t.place, "commit", "-qm", "a");
    // Committed: nothing to lose, so nothing to ask.
    expect(said(await t.run("w1", "rm a.txt"))).toBe("");
    expect(t.open()).toEqual([]);
    put(t, "a.txt", "work\n");
    // Taken back out of the history, it is work again.
    git(t.place, "reset", "-q", "--soft", before);
    expect((await t.run("w1", "rm a.txt")).allow).toBe(false);
    expect(t.open()[0]!.text).toContain("Would lose: a.txt (never committed)");
  });

  it("a commit no branch holds, as in a stopped rebase, is what discards are judged by; with no commit at all, every file is work", async () => {
    const t = await approvalWorld();
    const commit = (file: string, text: string) => (put(t, file, text), git(t.place, "add", file), git(t.place, "commit", "-qm", text));
    const lost = async (command: string) => {
      const seen = t.open().length;
      const r = await t.run("w1", command);
      const text = t.open().slice(seen)[0]?.text;
      return text ? /Would lose: (.*)/.exec(text)![1] : r.allow;
    };
    const base = git(t.place, "rev-parse", "HEAD");
    for (const f of ["a.txt", "b.txt", "c.txt"]) commit(f, "1\n");
    await t.worker("w1");
    // Two commits replayed, the second in conflict: HEAD is the first one's copy, which only the rebase holds.
    const top = git(t.place, "rev-parse", "HEAD");
    commit("d.txt", "d\n");
    commit("a.txt", "mine\n");
    git(t.place, "branch", "other", top);
    execFileSync("bash", ["-c", "git checkout -q other && echo theirs > a.txt && git commit -qam theirs && git checkout -q orchid/s1; git rebase other || true"], { cwd: t.place, stdio: "ignore" });
    expect(git(t.place, "for-each-ref", "--contains", "HEAD", "refs/heads")).toBe("");
    put(t, "a.txt", "resolved\n");
    put(t, "b.txt", "UNSAVED\n");
    expect(await lost("git checkout -- b.txt")).toBe("b.txt (uncommitted changes)");
    expect(await lost("git reset --hard")).toBe("a.txt (uncommitted changes), b.txt (uncommitted changes)");
    // What that commit holds is not called new, and a clean file costs no question.
    expect(await lost("git checkout -- c.txt")).toBe(true);
    git(t.place, "add", "a.txt");
    git(t.place, "reset", "-q", "--soft", base);
    git(t.place, "update-ref", "-d", "HEAD");
    expect(await lost("rm c.txt")).toContain("c.txt (never committed)");
  });

  it("a new file is lost by a reset once it is staged, on this line too; one never added stays", async () => {
    const t = await approvalWorld();
    await t.worker("w1");
    put(t, "n.txt", "new\n");
    // Restoring a file just added gives back what was added. Without a sandbox (Windows) that takes two lines.
    const oneLine = process.platform !== "win32";
    for (const command of ["git reset --hard", "git checkout -f", ...(oneLine ? ["git add -A && git checkout -- n.txt"] : [])]) expect(said(await t.run("w1", command)), command).toBe("");
    git(t.place, "reset", "-q");
    expect(has(t, "n.txt")).toBe(true);
    await t.run("w1", "git add -A && git reset --hard");
    if (!oneLine) git(t.place, "add", "n.txt");
    for (const command of ["git restore --staged --worktree n.txt", "git restore -SW n.txt"]) await t.run("w1", oneLine ? `git add -A && ${command}` : command);
    git(t.place, "add", "n.txt");
    for (const command of ["git reset --hard", "git checkout -f", "git checkout -- n.txt", "git restore n.txt"]) await t.run("w1", command);
    expect(t.open()).toHaveLength(7);
    for (const q of t.open()) expect(q.text).toContain("Would lose: n.txt (never committed)");
    expect(has(t, "n.txt")).toBe(true);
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
    // Taken back before it ran, there is nothing to undo, and the orchestrator is not told there is.
    for (const a of [DENY, ALLOW]) expect(t.ledger.changeAnswer(t.q.id, a, 60 * 60_000, OWNER).outcome).toBe("replaced");
    expect((await t.run("w1", RM)).allow).toBe(true);
    expect(has(t, "health")).toBe(false);
    expect(await lastState(t, t.q.id)).toBe("Allowed, and it ran once. That yes is used.");
    // It ran, so changing the answer back and forth gives no second run.
    t.ledger.changeAnswer(t.q.id, DENY, 60 * 60_000, OWNER);
    t.ledger.changeAnswer(t.q.id, ALLOW, 60 * 60_000, OWNER);
    put(t, "health", "x\n");
    expect((await t.run("w1", RM)).allow).toBe(false);
  });

  it("the session ends while the run is being checked after the yes: it does not run, and the yes is the next worker's", async () => {
    const t = await asked();
    t.answer(t.q.id, ALLOW)();
    const s = t.session("w1");
    setHostAllowed(t.ledger, OWNER, "api.example.com", true);
    s.updateSandbox = async () => {
      setHostAllowed(t.ledger, OWNER, "api.example.org", true);
      s.updateSandbox = () => t.ends("w1", () => s.crash());
    };
    expect(said(await t.run("w1", RM))).toContain("The session this command came from has ended, so it did not run.");
    expect(has(t, "health")).toBe(true);
    expect(await lastState(t, t.q.id)).toBe("Allowed; it has not run yet.");
    await t.worker("w2");
    expect((await t.run("w2", RM)).allow).toBe(true);
  });

  it.each([[DENY], [DENY, ALLOW]])("the owner changes their Allow while the run is being checked (%s, %s): it never runs on the old answer, and never twice", async (...changes) => {
    const t = await asked();
    t.answer(t.q.id, ALLOW)();
    // Right after the run took the answer, before it goes on: its second look at the sandbox.
    const s = t.session("w1");
    setHostAllowed(t.ledger, OWNER, "api.example.com", true);
    s.updateSandbox = async () => {
      setHostAllowed(t.ledger, OWNER, "api.example.org", true);
      s.updateSandbox = async () => {
        s.updateSandbox = async () => {};
        for (const a of changes) t.ledger.changeAnswer(t.q.id, a!, 60 * 60_000, OWNER);
      };
    };
    const ran: boolean[] = [];
    for (let i = 0; i < 2; i++) {
      put(t, "health", "x\n");
      ran.push((await t.run("w1", RM)).allow);
    }
    expect(ran).toEqual(changes.length === 1 ? [false, false] : [true, false]);
    expect(t.ledger.eventsSince(0, "approval.used")).toHaveLength(changes.length - 1);
    // A used yes is asked about anew at once; a Deny is not.
    expect(t.open()).toHaveLength(changes.length - 1);
  });

  it("a yes that was replaced covers nothing, though the files are again what it was for", async () => {
    const t = await asked();
    t.answer(t.q.id, ALLOW)();
    put(t, "health", "other\n");
    await t.run("w1", RM);
    const second = t.open()[0]!;
    put(t, "health", "x\n");
    expect((await t.run("w1", RM)).allow).toBe(false);
    expect(has(t, "health")).toBe(true);
    // The question that is open now is for the file as it is now, and its yes runs it.
    expect(t.open().map((q) => q.id)).not.toContain(second.id);
    t.answer(t.open()[0]!.id, ALLOW)();
    expect((await t.run("w1", RM)).allow).toBe(true);
  });

  it("a waiting run whose question is withdrawn ends without asking again; run again, it asks", async () => {
    const t = await approvalWorld(DEFAULT_CONFIG, true, 60_000);
    put(t, "health", "x\n");
    await t.worker("w1");
    const running = t.run("w1", RM);
    await vi.waitFor(() => expect(t.open()).toHaveLength(1), { timeout: 8000 });
    t.ledger.cancelQuestion(t.open()[0]!.id, "the owner withdrew it");
    expect(said(await running)).toContain("was withdrawn");
    expect(t.ledger.listQuestions()).toHaveLength(1);
    void t.run("w1", RM).catch(() => undefined);
    await vi.waitFor(() => expect(t.open()).toHaveLength(1), { timeout: 8000 });
  });

  // A file no one can read fails the undo point's own snapshot; Windows has no such mode, and root reads everything.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a yes whose undo point could not be saved is unused: once it can be, the same command runs on it", async () => {
    const t = await asked();
    const locked = path.join(t.place, "locked");
    const ask = (): Parameters<typeof approve>[2] => ({ kind: "destructive", command: RM, cwd: t.place, agent: "w1", stream: "s1", what: "x", risk: "deletes work for good", recommend: ALLOW, why: "x", place: t.place });
    const go = (ready = async () => undefined as string | undefined) => approve(t.ledger, t.repo, ask(), { waitMs: 0, ready });
    await go();
    const q = t.open().at(-1)!;
    t.answer(q.id, ALLOW)();
    // It breaks after the last check and before the undo point.
    const failed = await go(async () => (put(t, "locked", "x\n"), void chmodSync(locked, 0o000)));
    expect(failed).toMatchObject({ allow: false, message: expect.stringMatching(/could not save an undo point \(git was denied access to a file: error: open\("locked"\): Permission denied\), so it did not run and the yes is still unused/) });
    expect(await lastState(t, q.id)).toBe("Allowed; it has not run yet.");
    expect(getUndoPoint(t.ledger, q.id)).toBeUndefined();
    chmodSync(locked, 0o644);
    expect(await go()).toEqual({ allow: true });
    expect(getUndoPoint(t.ledger, q.id)).toBeDefined();
    expect((await go()).allow).toBe(false);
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
