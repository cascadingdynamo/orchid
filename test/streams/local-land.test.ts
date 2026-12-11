import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { idleState } from "../../src/actors/index.js";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { startDaemon, type Daemon } from "../../src/daemon.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { approveLanding, builtCommit, landApproved, LAND_APPROVED_PREFIX, landLocally } from "../../src/streams/local-land.js";
import { bringBackStreams } from "../../src/streams/bring-back.js";
import { awaitingVerification } from "../../src/streams/verify.js";
import { git, tempRepo, testEnv, testLedger } from "../helpers.js";

/**
 * Landing on local main with no remote (#609): the owner's yes to one commit, Orchid's merge of it,
 * and everything that must stop it. The whole journey is test/local-landing.journey.test.ts.
 */

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A project with no remote and stream `web`, whose task T1 a worker built in its own clone: `files` changed there. */
async function built(files: Record<string, string> = { "web.txt": "web\n" }) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "shared.txt"), "one\ntwo\nthree\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "shared");
  await orchid(repo, ["task", "add", "T1", "Build the page", "--status", "ready"]);
  const opened = await orchid(repo, ["stream", "open", "web", "--task", "T1", "--branch", "feat/web", "--worktree", "web"]);
  expect(opened.code, opened.err).toBe(0);
  const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
  const place = ledger.getStream("web")!.worktree!;
  const commit = (more: Record<string, string>, message: string) => {
    for (const [f, text] of Object.entries(more)) {
      mkdirSync(path.dirname(path.join(place, f)), { recursive: true });
      writeFileSync(path.join(place, f), text);
    }
    git(place, "add", "-A");
    git(place, "-c", "user.name=w", "-c", "user.email=w@x", "commit", "-q", "-m", message);
    return git(place, "rev-parse", "HEAD");
  };
  const done = async () => {
    for (const to of ["running", "verifying"]) await orchid(repo, ["task", "update", "T1", "--status", to]);
    const r = await orchid(repo, ["task", "done", "T1", "--force"]);
    expect(r.code, r.err).toBe(0);
    // As every agent's command does before it runs.
    bringBackStreams(ledger, repo, "main");
  };
  const sha = commit(files, "feat: page");
  await done();
  expect(builtCommit(ledger, repo, "web")).toBe(sha);
  return { repo, ledger, place, sha, commit, done, main: () => git(repo, "rev-parse", "main"), env: { ledger, root: repo, config: loadConfig(repo) } };
}

describe("the owner's yes merges a finished stream into local main (#609)", () => {
  it("from their terminal: the work is on main, the stream merged, its task waits for a verifier; run again it changes nothing", async () => {
    const t = await built();
    const r = await orchid(t.repo, ["stream", "merge", "web"]);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain("Merged web into main.");
    expect(t.main()).toBe(t.sha);
    expect(readFileSync(path.join(t.repo, "web.txt"), "utf8")).toBe("web\n");
    expect(git(t.repo, "status", "--short", "--untracked-files=no")).toBe("");
    expect(awaitingVerification(t.ledger).map((x) => x.id)).toEqual(["T1"]);
    expect((await orchid(t.repo, ["stream", "merge", "web"])).out).toBe("web: merged");
    expect(t.main()).toBe(t.sha);
  });

  it("refuses the orchestrator and a worker: only the owner merges into main", async () => {
    const t = await built();
    const before = t.main();
    const orch = await orchid(t.repo, ["stream", "merge", "web"], { ORCHID_ROLE: "orchestrator" });
    expect(orch.code).toBe(1);
    expect(orch.err).toMatch(/only the owner merges into main/);
    expect((await orchid(t.repo, ["stream", "merge", "web"], { ORCHID_ROLE: "worker", ORCHID_TASK_ID: "T1" })).code).toBe(1);
    expect(t.main()).toBe(before);
  });

  it("merges the commit the checks passed on, not what was added to the branch after, nor by calling a done task done again", async () => {
    const t = await built();
    t.commit({ "late.txt": "unchecked\n" }, "feat: late");
    await orchid(t.repo, ["task", "done", "T1"], { ORCHID_ROLE: "worker", ORCHID_TASK_ID: "T1" });
    expect((await orchid(t.repo, ["stream", "merge", "web"])).code).toBe(0);
    expect(t.main()).toBe(t.sha);
    expect(existsSync(path.join(t.repo, "late.txt"))).toBe(false);
    expect(git(t.repo, "log", "-1", "--format=%s", "feat/web"), "the later commit is kept on its branch").toBe("feat: late");
  });

  it("merges beside work that landed meanwhile, and gives a conflict back to the stream", async () => {
    const t = await built({ "shared.txt": "ONE\ntwo\nthree\n" });
    writeFileSync(path.join(t.repo, "other.txt"), "other\n");
    git(t.repo, "add", "other.txt");
    git(t.repo, "commit", "-q", "-m", "other");
    const between = t.main();
    expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: true });
    expect(git(t.repo, "log", "-1", "--format=%P")).toBe(`${between} ${t.sha}`);
    expect(readFileSync(path.join(t.repo, "shared.txt"), "utf8")).toBe("ONE\ntwo\nthree\n");
    expect(git(t.repo, "status", "--short", "--untracked-files=no")).toBe("");

    const c = await built({ "shared.txt": "ONE\ntwo\nthree\n" });
    writeFileSync(path.join(c.repo, "shared.txt"), "uno\ntwo\nthree\n");
    git(c.repo, "commit", "-q", "-am", "uno");
    const main = c.main();
    expect(landLocally(c.env, "web", c.sha)).toMatchObject({ merged: false, hold: { who: "stream", text: "It conflicts with main in shared.txt." } });
    expect(c.main()).toBe(main);
    expect(readFileSync(path.join(c.repo, "shared.txt"), "utf8")).toBe("uno\ntwo\nthree\n");
    expect(git(c.repo, "status", "--short", "--untracked-files=no")).toBe("");
  });

  it("never writes over the owner's uncommitted files, names them, and leaves other ones alone", async () => {
    for (const [name, dirty] of [
      ["shared.txt", (f: string) => writeFileSync(f, "mine\n")],
      ["new.txt", (f: string) => writeFileSync(f, "mine\n")],
      ["secret.env", (f: string) => writeFileSync(f, "mine\n")],
    ] as const) {
      const t = await built({ [name]: "theirs\n" });
      writeFileSync(path.join(t.repo, ".git", "info", "exclude"), "*.env\n");
      const before = t.main();
      dirty(path.join(t.repo, name));
      const r = landLocally(t.env, "web", t.sha);
      expect(r).toMatchObject({ merged: false, hold: { who: "owner" } });
      expect((r as { hold: { text: string } }).hold.text).toMatch(new RegExp(`uncommitted work in ${name}`));
      expect(readFileSync(path.join(t.repo, name), "utf8")).toBe("mine\n");
      expect(t.main()).toBe(before);
    }
    const t = await built();
    writeFileSync(path.join(t.repo, "shared.txt"), "mine\n");
    writeFileSync(path.join(t.repo, "notes.md"), "mine\n");
    expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: true });
    expect(readFileSync(path.join(t.repo, "shared.txt"), "utf8")).toBe("mine\n");
    expect(readFileSync(path.join(t.repo, "notes.md"), "utf8")).toBe("mine\n");
  });

  it("asks about protected files, and runs no hook, merge driver or filter the Git config names", async () => {
    const p = await built({ ".claude/settings.json": JSON.stringify({ permissions: { allow: ["Bash"] } }) });
    const before = p.main();
    expect(landLocally(p.env, "web", p.sha)).toMatchObject({ merged: false, hold: { text: expect.stringMatching(/protected files \(\.claude\/settings\.json\)/) } });
    expect(p.ledger.listQuestions("open").map((q) => q.kind)).toEqual(["confirm"]);
    expect(p.main()).toBe(before);

    const f = await built({ ".gitattributes": "*.txt filter=evil\n", "web.txt": "web\n" });
    git(f.repo, "config", "filter.evil.smudge", `sh -c 'touch ${f.repo}/pwned; cat'`);
    writeFileSync(path.join(f.repo, ".git", "hooks", "post-merge"), `#!/bin/sh\ntouch ${f.repo}/pwned\n`, { mode: 0o755 });
    expect(landLocally(f.env, "web", f.sha)).toMatchObject({ merged: false, hold: { who: "owner", text: expect.stringContaining("web.txt (evil)") } });
    git(f.repo, "config", "--unset", "filter.evil.smudge");
    expect(landLocally(f.env, "web", f.sha)).toMatchObject({ merged: true });
    expect(existsSync(path.join(f.repo, "pwned"))).toBe(false);
  });

  it("moves main without touching the files when another branch is checked out, and not under another worktree", async () => {
    const t = await built();
    git(t.repo, "checkout", "-q", "-b", "mine");
    expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: true });
    expect(t.main()).toBe(t.sha);
    expect(existsSync(path.join(t.repo, "web.txt"))).toBe(false);

    const u = await built();
    git(u.repo, "checkout", "-q", "-b", "mine");
    git(u.repo, "worktree", "add", "-q", `${u.repo}-main`, "main");
    expect(landLocally(u.env, "web", u.sha)).toMatchObject({ merged: false, hold: { who: "owner", text: expect.stringContaining("checked out in") } });
  });

  it("a yes is kept while its merge is held, told once, and spent once the work changes", async () => {
    const t = await built({ "shared.txt": "theirs\n" });
    writeFileSync(path.join(t.repo, "shared.txt"), "mine\n");
    approveLanding(t.ledger, "web", t.sha);
    expect(landApproved(t.env)).toHaveLength(1);
    expect(landApproved(t.env)).toHaveLength(0);
    git(t.repo, "checkout", "-q", "--", "shared.txt");
    expect(landApproved(t.env)).toMatchObject([{ stream: "web", landing: { merged: true } }]);

    const u = await built();
    approveLanding(u.ledger, "web", u.sha);
    const newer = u.commit({ "more.txt": "more\n" }, "feat: more");
    await orchid(u.repo, ["task", "update", "T1", "--status", "running"]);
    await u.done();
    expect(builtCommit(u.ledger, u.repo, "web")).toBe(newer);
    const before = u.main();
    expect(landApproved(u.env)).toEqual([]);
    expect(u.main()).toBe(before);
    expect(u.ledger.settingsWithPrefix(LAND_APPROVED_PREFIX)).toEqual([]);
  });
});

describe("a yes only the owner can give", () => {
  let daemon: Daemon | undefined;
  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
  });

  async function running(t: Awaited<ReturnType<typeof built>>) {
    const chat = new FakeChatClient({}, []);
    daemon = await startDaemon({ projects: [{ name: "proj", root: t.repo }], runner: new FakeSessionRunner(), chat: { client: chat, ownerId: "owner" }, pollMs: 0, watchMs: 0, log: () => {} });
    const bot = daemon.projects[0]!.bot!;
    await bot.sync();
    return { chat, bot, daemon, offers: () => chat.sent.filter((m) => m.content.includes("React ✅")) };
  }

  it("one the daemon did not write never lands, and is put back; the owner's ✅ does, with no alert", async () => {
    const t = await built();
    const { chat, daemon: d, offers } = await running(t);
    const before = t.main();
    // Another process (an agent past its sandbox) writes the owner's yes straight into the ledger.
    const outside = testLedger(path.join(t.repo, ".orchid", "orchid.db"));
    outside.db.exec(`INSERT INTO kv (key, value) VALUES ('${LAND_APPROVED_PREFIX}web', '${t.sha}')`);
    await d.land();
    expect(t.main()).toBe(before);
    expect(t.ledger.getSetting(`${LAND_APPROVED_PREFIX}web`)).toBeUndefined();
    expect(idleState(t.ledger)?.by).toMatch(/your yes to merging web was written outside/);

    // The real one, though Idle is on now.
    await chat.react(offers()[0]!.id, "✅", "someone");
    expect(t.main()).toBe(before);
    await chat.react(offers()[0]!.id, "✅", "owner");
    expect(t.main()).toBe(t.sha);
    d.checkOwners();
    expect(t.ledger.listEvents({ kind: "authority.forgery_detected", limit: 100 })).toHaveLength(1);
  });

  it("a ✅ on an older post does not approve newer work: that has a post of its own", async () => {
    const t = await built();
    const { chat, bot, offers } = await running(t);
    const newer = t.commit({ "more.txt": "more\n" }, "feat: more");
    await orchid(t.repo, ["task", "update", "T1", "--status", "running"], { ORCHID_ROLE: "orchestrator" });
    const l = t.ledger;
    l.updateTask("T1", { status: "done" });
    l.setSetting("stream.built:web", newer);
    const before = t.main();
    await chat.react(offers()[0]!.id, "✅", "owner");
    expect(t.main()).toBe(before);
    await bot.sync();
    expect(offers().at(-1)!.content).toContain(newer.slice(0, 7));
  });

  it("survives a restart between the ✅ and the merge", async () => {
    const t = await built({ "shared.txt": "theirs\n" });
    writeFileSync(path.join(t.repo, "shared.txt"), "mine\n");
    const { chat, bot, daemon: d, offers } = await running(t);
    await chat.react(offers()[0]!.id, "✅", "owner");
    await bot.sync();
    expect(chat.sent.some((m) => /not merged yet\. You have uncommitted work in shared\.txt/.test(m.content))).toBe(true);
    await d.stop();
    daemon = undefined;
    git(t.repo, "checkout", "-q", "--", "shared.txt");
    const again = await running(t);
    await again.daemon.land();
    expect(t.main()).toBe(t.sha);
  });

  it("without Discord the terminal says how, once", async () => {
    const t = await built();
    const said: string[] = [];
    daemon = await startDaemon({ projects: [{ name: "proj", root: t.repo }], runner: new FakeSessionRunner(), questionMs: 0, watchMs: 0, log: (l) => said.push(l) });
    daemon.tellOwner();
    daemon.tellOwner();
    const lines = said.filter((l) => l.includes("orchid stream merge web"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Stream web is finished\. To merge it into main: stop Orchid \(Ctrl\+C\), run `orchid stream merge web`, then start Orchid again/);
  });
});
