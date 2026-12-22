import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { idleState } from "../../src/actors/index.js";
import { runCli } from "../../src/cli/app.js";
import { loadConfig } from "../../src/config.js";
import { startDaemon, type Daemon } from "../../src/daemon.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { streamState } from "../../src/discord/forum-tags.js";
import { waitingOnOwner } from "../../src/owner/waiting.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { blindReview } from "../../src/streams/blind-review.js";
import { approveLanding, builtCommit, landApproved, LAND_APPROVED_PREFIX, landLocally } from "../../src/streams/local-land.js";
import { bringBackStreams } from "../../src/streams/bring-back.js";
import { landsLocally } from "../../src/streams/merge.js";
import { waitLabel } from "../../src/streams/pressure.js";
import { awaitingVerification } from "../../src/streams/verify.js";
import { recordedLanding } from "../../src/streams/work-state.js";
import { readText } from "../../src/text/lines.js";
import { git, tempRepo, testEnv, testLedger } from "../helpers.js";
import { budget } from "../time-budget.js";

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
    ledger.updateTask("T1", { status: "verifying" });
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

/** The owner's own command, with the commit it named. */
const yes = (t: { repo: string; sha: string }) => orchid(t.repo, ["stream", "merge", "web", "--commit", t.sha.slice(0, 10)]);

it("local landing still checks dependencies when the owner forced done", async () => {
  const t = await built({ "requirements.txt": "requests\n" });
  const before = t.main();
  expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: false, hold: { who: "stream", text: expect.stringContaining("dependency:pypi:requests") } });
  expect(t.main()).toBe(before);
  await orchid(t.repo, ["question", "ask", "Add the dependency pypi:requests? ^2, Apache, maintained. Saves a day.", "--about", "dependency:pypi:requests", "--recommend", "approve", "--why", "Standard client."]);
  const q = t.ledger.listQuestions().find((x) => x.subject === "dependency:pypi:requests")!;
  await orchid(t.repo, ["question", "answer", String(q.id), "Approve"]);
  expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: true });
  expect(t.main()).toBe(t.sha);
});

describe("the owner's yes merges a finished stream into local main (#609)", () => {
  it("from their terminal: the work is on main, the stream merged, its task waits for a verifier; run again it changes nothing", async () => {
    const t = await built();
    // The command names the commit first: the yes is to that one.
    const asked = await orchid(t.repo, ["stream", "merge", "web"]);
    expect(asked.err).toContain(`orchid stream merge web --commit ${t.sha.slice(0, 10)}`);
    expect((await orchid(t.repo, ["stream", "merge", "web", "--commit", "1234567"])).err).toMatch(/web is now at commit/);
    expect(t.main()).not.toBe(t.sha);
    const r = await yes(t);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain("Merged web into main.");
    expect(t.main()).toBe(t.sha);
    expect(recordedLanding(t.ledger, "T1")?.commit).toBe(t.sha);
    expect(readText(path.join(t.repo, "web.txt"))).toBe("web\n");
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
    expect((await yes(t)).code).toBe(0);
    expect(t.main()).toBe(t.sha);
    expect(existsSync(path.join(t.repo, "late.txt"))).toBe(false);
    expect(git(t.repo, "log", "-1", "--format=%s", "feat/web"), "the later commit is kept on its branch").toBe("feat: late");
  });

  it("never merges where main moved meanwhile, clean or conflicting: main goes into the stream and its checks run again first (#622)", async () => {
    for (const mainText of ["one\ntwo\nthree\nfour\n", "uno\ntwo\nthree\n"]) {
      const t = await built({ "shared.txt": "ONE\ntwo\nthree\n" });
      writeFileSync(path.join(t.repo, "shared.txt"), mainText);
      git(t.repo, "commit", "-q", "-am", "main moved");
      const main = t.main();
      // Moved by the owner's own commit, no stream merged: Orchid queues the merge of main itself.
      expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: false, hold: { who: "orchid", text: expect.stringContaining("Main has moved on since its checks ran") } });
      expect(t.ledger.getTask(`web-sync-${main.slice(0, 12)}`)).toMatchObject({ stream_id: "web", status: "ready" });
      expect(t.main()).toBe(main);
      expect(readText(path.join(t.repo, "shared.txt"))).toBe(mainText);
      expect(git(t.repo, "status", "--short", "--untracked-files=no")).toBe("");
    }
  });

  it("never writes over the owner's uncommitted files, names them, and leaves other ones alone", async () => {
    // One project for every case: each clash is undone before the next.
    const t = await built({ "shared.txt": "theirs\n", "new.txt": "theirs\n", "secret.env": "theirs\n", "data/x": "theirs\n", cache: "theirs\n" });
    const at = (f: string) => path.join(t.repo, f);
    const before = t.main();
    writeFileSync(at(".git/info/exclude"), "*.env\ndata\ncache\n");
    const mine = (f: string) => writeFileSync(at(f), "mine\n");
    const restore = () => git(t.repo, "checkout", "-q", "HEAD", "--", "shared.txt");
    for (const [what, name, put, undo] of [
      ["changed", "shared.txt", () => mine("shared.txt"), restore],
      ["untracked", "new.txt", () => mine("new.txt"), () => rmSync(at("new.txt"))],
      ["ignored", "secret.env", () => mine("secret.env"), () => rmSync(at("secret.env"))],
      ["ignored, where a folder goes", "data", () => mine("data"), () => rmSync(at("data"))],
      ["an ignored folder where a file goes", "cache", () => (mkdirSync(at("cache")), mine("cache/m")), () => rmSync(at("cache"), { recursive: true })],
      ["staged only", "shared.txt", () => (mine("shared.txt"), git(t.repo, "add", "shared.txt"), writeFileSync(at("shared.txt"), "one\ntwo\nthree\n")), restore],
      ["hidden from git", "shared.txt", () => (git(t.repo, "update-index", "--skip-worktree", "shared.txt"), mine("shared.txt")), () => (git(t.repo, "update-index", "--no-skip-worktree", "shared.txt"), restore())],
    ] as [string, string, () => unknown, () => unknown][]) {
      put();
      const r = landLocally(t.env, "web", t.sha);
      expect(r, what).toMatchObject({ merged: false, hold: { who: "owner", text: expect.stringMatching(new RegExp(`uncommitted work in ${name}\\b`)) } });
      const kept = what === "staged only" ? git(t.repo, "show", ":shared.txt") : readText(at(name === "cache" ? "cache/m" : name)).trim();
      expect(kept, what).toBe("mine");
      expect(t.main(), what).toBe(before);
      undo();
    }
    // What a merge cut short left is what this one writes; notes.md is nobody's business.
    mine("notes.md");
    writeFileSync(at("new.txt"), "theirs\n");
    writeFileSync(at("shared.txt"), "theirs\n");
    expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: true });
    expect(readText(at("notes.md"))).toBe("mine\n");
    expect(git(t.repo, "status", "--short", "--untracked-files=no")).toBe("");
  });

  it("a tracked folder the stream made a file is no uncommitted work", async () => {
    const t = await built();
    mkdirSync(path.join(t.repo, "lib"));
    writeFileSync(path.join(t.repo, "lib", "a.txt"), "a\n");
    git(t.repo, "add", "lib");
    git(t.repo, "commit", "-q", "-m", "lib");
    git(t.place, "fetch", "-q", "origin", "main");
    git(t.place, "-c", "user.name=w", "-c", "user.email=w@x", "merge", "-q", "FETCH_HEAD", "-m", "main");
    rmSync(path.join(t.place, "lib"), { recursive: true });
    const sha = t.commit({ lib: "file\n" }, "feat: lib is a file");
    bringBackStreams(t.ledger, t.repo, "main");
    expect(landLocally(t.env, "web", sha)).toMatchObject({ merged: true });
    expect(readText(path.join(t.repo, "lib"))).toBe("file\n");
  });

  it("waits while the owner is in the middle of a rebase, and lets it finish", async () => {
    const t = await built();
    git(t.repo, "branch", "up");
    writeFileSync(path.join(t.repo, "shared.txt"), "mine\n");
    git(t.repo, "commit", "-q", "-am", "mine");
    git(t.repo, "checkout", "-q", "up");
    writeFileSync(path.join(t.repo, "shared.txt"), "up\n");
    git(t.repo, "commit", "-q", "-am", "up");
    git(t.repo, "checkout", "-q", "main");
    const before = t.main();
    expect(() => git(t.repo, "rebase", "-q", "up")).toThrow();
    expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: false, hold: { who: "owner", text: expect.stringContaining("middle of a Git rebase") } });
    expect(t.main()).toBe(before);
    writeFileSync(path.join(t.repo, "shared.txt"), "both\n");
    git(t.repo, "add", "shared.txt");
    git(t.repo, "-c", "core.editor=true", "rebase", "--continue");
    // The rebase moved main: now it waits for main to go into the stream (#622), not for the owner.
    expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: false, hold: { text: expect.stringContaining("Main has moved on") } });
    expect(readText(path.join(t.repo, "shared.txt"))).toBe("both\n");
  });

  it("holds a commit the stream's branch no longer has", async () => {
    const t = await built();
    const before = t.main();
    git(t.repo, "update-ref", "refs/heads/feat/web", before);
    expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: false, hold: { who: "stream", text: expect.stringMatching(/no longer holds/) } });
    expect(t.main()).toBe(before);
  });

  it("never in a project with a forge, whatever the checked-out branch holds, unless merge.requirePr is false", () => {
    const repo = tempRepo();
    git(repo, "remote", "add", "origin", "https://github.com/me/app.git");
    const config = { ...loadConfig(repo), github: { repo: "me/app" } } as ReturnType<typeof loadConfig>;
    expect(landsLocally(repo, config)).toBe(false);
    expect(landsLocally(repo, { ...config, merge: { ...config.merge, requirePr: false } })).toBe(true);
    expect(landsLocally(repo, loadConfig(repo))).toBe(true);
  });

  it("a check that fails on main plans the task again, told to the orchestrator, with no question", async () => {
    const t = await built();
    await yes(t);
    const report = path.join(t.repo, ".git", "report.md");
    writeFileSync(report, "## Proof\n- npm test => 1 failed\n## Checklist\n- [ ] Build the page => it is blank\n");
    expect((await orchid(t.repo, ["task", "verify", "T1", "--file", report])).out).toMatch(/planned again/);
    expect(t.ledger.getTask("T1")).toMatchObject({ status: "planned", stream_id: null });
    expect(awaitingVerification(t.ledger)).toEqual([]);
    expect(t.ledger.listQuestions("open")).toEqual([]);
    expect((await orchid(t.repo, ["next"])).out).toMatch(/T1/);
    expect(t.ledger.listEvents({ kind: "task.verify_failed" }).map((e) => e.payload.wrong)).toEqual([["Build the page: it is blank"]]);
  });

  it("asks about protected files", async () => {
    const p = await built({ ".claude/settings.json": JSON.stringify({ permissions: { allow: ["Bash"] } }) });
    const before = p.main();
    expect(landLocally(p.env, "web", p.sha)).toMatchObject({ merged: false, hold: { text: expect.stringMatching(/protected files \(\.claude\/settings\.json\)/) } });
    expect(p.ledger.listQuestions("open").map((q) => q.kind)).toEqual(["confirm"]);
    expect(p.main()).toBe(before);
  });

  it("runs no hook, merge driver or filter the Git config names", async () => {
    const f = await built({ ".gitattributes": "*.txt filter=evil\n", "web.txt": "web\n" });
    git(f.repo, "config", "filter.evil.smudge", `sh -c 'touch ${f.repo}/pwned; cat'`);
    writeFileSync(path.join(f.repo, ".git", "hooks", "post-merge"), `#!/bin/sh\ntouch ${f.repo}/pwned\n`, { mode: 0o755 });
    expect(landLocally(f.env, "web", f.sha)).toMatchObject({ merged: false, hold: { who: "owner", text: expect.stringContaining("web.txt (evil)") } });
    git(f.repo, "config", "--unset", "filter.evil.smudge");
    expect(landLocally(f.env, "web", f.sha)).toMatchObject({ merged: true });
    expect(existsSync(path.join(f.repo, "pwned"))).toBe(false);
  });

  it("moves main without touching the files when another branch is checked out", async () => {
    const t = await built();
    git(t.repo, "checkout", "-q", "-b", "mine");
    expect(landLocally(t.env, "web", t.sha)).toMatchObject({ merged: true });
    expect(t.main()).toBe(t.sha);
    expect(existsSync(path.join(t.repo, "web.txt"))).toBe(false);
  });

  it("does not move main under another worktree that has it", async () => {
    const u = await built();
    git(u.repo, "checkout", "-q", "-b", "mine");
    git(u.repo, "worktree", "add", "-q", `${u.repo}-main`, "main");
    expect(landLocally(u.env, "web", u.sha)).toMatchObject({ merged: false, hold: { who: "owner", text: expect.stringContaining("checked out in") } });
  });

  it("a yes is kept while its merge is held, and told once", async () => {
    const t = await built({ "shared.txt": "theirs\n" });
    writeFileSync(path.join(t.repo, "shared.txt"), "mine\n");
    approveLanding(t.ledger, "web", t.sha);
    expect(landApproved(t.env)).toHaveLength(1);
    expect(landApproved(t.env)).toHaveLength(0);
    git(t.repo, "checkout", "-q", "--", "shared.txt");
    expect(landApproved(t.env)).toMatchObject([{ stream: "web", landing: { merged: true } }]);
  });

  it("a yes is spent once the work changes", async () => {
    const u = await built();
    approveLanding(u.ledger, "web", u.sha);
    const newer = u.commit({ "more.txt": "more\n" }, "feat: more");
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

  it("a yes that names no commit is never asked for: not as an agent's button, nor to confirm a terminal", async () => {
    const t = await built();
    const button = await orchid(t.repo, ["question", "ask", "Merge it?", "--type", "action", "--run", "orchid stream merge web", "--recommend", "run", "--why", "done"], { ORCHID_ROLE: "orchestrator" });
    expect(button.code).toBe(1);
    expect(button.err).toMatch(/names no commit.*Orchid then asks the owner itself/);
    await running(t);
    // Where Orchid runs, a terminal's command is confirmed in Discord.
    const terminal = await orchid(t.repo, ["stream", "merge", "web"]);
    expect(terminal.err).toContain(`orchid stream merge web --commit ${t.sha.slice(0, 10)}`);
    expect(t.ledger.listQuestions("open")).toEqual([]);
    const run = await (await import("../../src/daemon.js")).runAsOwner(t.repo, ["stream", "merge", "web"]);
    expect(run.output).toContain("--commit");
    expect(t.main()).not.toBe(t.sha);
  });

  it("an approved orchid.config.json is no forgery, checked out with CRLF too", async () => {
    const t = await built({ "orchid.config.json": `${JSON.stringify({ maxStreams: 7 }, null, 2)}\n` });
    git(t.repo, "config", "core.autocrlf", "true");
    const { chat, bot, daemon: d, offers } = await running(t);
    await chat.react(offers()[0]!.id, "✅", "owner");
    const q = t.ledger.listQuestions("open").find((x) => x.kind === "confirm")!;
    await bot.sync();
    await chat.press(t.ledger.getQuestion(q.id)!.discord_message_id!, `q:${q.id}:approve`, "owner");
    await d.land();
    expect(t.main()).toBe(t.sha);
    expect(readFileSync(path.join(t.repo, "orchid.config.json"), "utf8")).toContain("\r\n");
    d.checkOwners();
    expect(t.ledger.listEvents({ kind: "authority.forgery_detected" })).toEqual([]);
    expect(git(t.repo, "status", "--short", "--untracked-files=no")).toBe("");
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

  it("a yes given before a restart merges after it, once what held it is gone", async () => {
    const t = await built({ "shared.txt": "theirs\n" });
    writeFileSync(path.join(t.repo, "shared.txt"), "mine\n");
    approveLanding(t.ledger, "web", t.sha);
    const { chat, bot, daemon: d } = await running(t);
    await d.land();
    await bot.sync();
    expect(chat.sent.some((m) => /not merged yet\. You have uncommitted work in shared\.txt/.test(m.content))).toBe(true);
    git(t.repo, "checkout", "-q", "--", "shared.txt");
    await d.land();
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
    expect(lines[0]).toMatch(/Stream web is finished\. To merge it into main: stop Orchid \(Ctrl\+C\), run `orchid stream merge web --commit [0-9a-f]{10}`, then start Orchid again/);
  });
});

/**
 * The review of a task (orchid:reviewer, before landing) holds back the offer to merge its stream
 * (#710). The blind review of the stream comes after landing and holds nothing here.
 */
describe("a merge is offered only once the review of its tasks is over (#710)", () => {
  let daemon: Daemon | undefined;
  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
  });
  type Built = Awaited<ReturnType<typeof built>>;
  const settle = () => new Promise((r) => setTimeout(r, 60));

  /** What the surfaces built from the ledger say about merging stream web now. */
  const surfaces = (t: Built) => {
    const web = t.ledger.getStream("web")!;
    return { waiting: waitingOnOwner({ ledger: t.ledger, root: t.repo, config: t.env.config }).filter((e) => e.kind === "merge").map((e) => e.title), tag: streamState(t.ledger, web), label: waitLabel(t.ledger, web) };
  };
  const withheld = (t: Built, why: RegExp) => expect(surfaces(t)).toEqual({ waiting: [], tag: "in review", label: expect.stringMatching(why) });
  const offered = (t: Built) => expect(surfaces(t)).toEqual({ waiting: ["Merge web?"], tag: "ready to merge", label: "waiting to merge" });
  /** What the commands say, and with what the owner's own command refuses to go on without a commit. */
  const commands = async (t: Built) => ({
    next: (await orchid(t.repo, ["next"], { ORCHID_ROLE: "orchestrator" })).out,
    list: (await orchid(t.repo, ["stream", "list"])).out,
    status: (await orchid(t.repo, ["status", "--no-reconcile"])).out,
    merge: (await orchid(t.repo, ["stream", "merge", "web"])).err,
  });
  /** The orchestrator registers a reviewer of T1, whose session runs. */
  async function reviewer(t: Built, id: string) {
    const r = await orchid(t.repo, ["agent", "register", "--role", "worker", "--kind", "reviewer", "--task", "T1", "--id", id, "--status", "running", "--session", `s-${id}`], { ORCHID_ROLE: "orchestrator" });
    expect(r.code, r.err).toBe(0);
  }
  async function verdict(t: Built, id: string, said: "clean" | "issues") {
    // As its command arrives on the socket Orchid bound to its session.
    const err: string[] = [];
    const code = await runCli(["task", "review", "T1", "--verdict", said], { cwd: t.place, env: testEnv({ ORCHID_ROLE: "worker" }), bound: { role: "worker", agent: id, session: t.ledger.getAgent(id)!.session_id! }, out: () => {}, err: (e) => err.push(e) });
    expect(code, err.join("\n")).toBe(0);
    expect(t.ledger.listEvents({ kind: "task.reviewed" }).at(-1)!.actor).toBe(id);
  }

  it("a reviewer held open across the move to built: no notice before its verdict, one after, and the reviewed commit lands with its later checks still due", async () => {
    const t = await built();
    t.ledger.updateTask("T1", { status: "running" });
    const register = (id: string, kind: "implementer" | "reviewer") => t.ledger.registerAgent({ id, role: "worker", kind, task_id: "T1", stream_id: "web", worktree_path: t.place, branch: "feat/web" });
    register("w-impl", "implementer");
    const said: string[] = [];
    const gate = () => {
      let open!: () => void;
      return { wait: new Promise<void>((r) => (open = r)), open: () => open() };
    };
    const [reports, reads, reviews] = [gate(), gate(), gate()];
    // The commands a worker's brief ends with, on the socket Orchid bound to its session.
    writeFileSync(path.join(t.repo, "orchid.config.json"), JSON.stringify({ enforcement: "off" }));
    const as = async (id: string, ...argv: string[]) => {
      const err: string[] = [];
      const code = await runCli(argv, { cwd: t.place, env: testEnv({ ORCHID_ROLE: "worker" }), bound: { role: "worker", agent: id, session: t.ledger.getAgent(id)!.session_id! }, out: () => {}, err: (e) => err.push(e) });
      if (code) said.push(`FAILED ${argv.join(" ")}: ${err.join("\n")}`);
    };
    let sha = "";
    const runner = new FakeSessionRunner(async (m, s) => {
      const who = s.options.env.ORCHID_AGENT_ID;
      if (who === "w-impl") {
        sha = t.commit({ "web.txt": "page two\n" }, "feat: page two");
        await as("w-impl", "task", "done", "T1");
        await as("w-impl", "agent", "update", "w-impl", "--status", "done", "--summary", "Built.");
        bringBackStreams(t.ledger, t.repo, "main");
        await reports.wait;
      } else if (who === "w-rev") {
        await reviews.wait;
        await verdict(t, "w-rev", "clean");
      } else if (m.includes("worker w-impl")) await reads.wait;
    });
    daemon = await startDaemon({ projects: [{ name: "proj", root: t.repo }], runner, questionMs: 0, watchMs: 0, log: (l) => said.push(l) });
    const d = daemon;
    const supervisor = d.projects[0]!.supervisor!;
    const notices = () => (d.tellOwner(), said.filter((l) => l.includes("To merge it into main")));
    await settle();
    await supervisor.startWorker({ agent: "w-impl", type: "orchid:implementer", prompt: "Do T1." });
    await vi.waitFor(() => expect([t.ledger.getAgent("w-impl")!.status, ...said.filter((l) => l.startsWith("FAILED"))]).toEqual(["done"]), { timeout: 8_000 });

    // Built by its own word, its last message still to come: no one has read it.
    expect(t.ledger.getTask("T1")!.status).toBe("done");
    expect(builtCommit(t.ledger, t.repo, "web")).toBe(sha);
    expect(notices()).toEqual([]);
    withheld(t, /orchestrator has not read the result of T1 yet/);
    // The orchestrator reads the result: it decides in this turn whether to start a review.
    reports.open();
    await settle();
    expect(notices()).toEqual([]);
    withheld(t, /orchestrator has not read the result of T1 yet/);

    register("w-rev", "reviewer");
    await supervisor.startWorker({ agent: "w-rev", type: "orchid:reviewer", prompt: "Review T1." });
    reads.open();
    await settle();
    expect(notices()).toEqual([]);
    withheld(t, new RegExp(`w-rev is reviewing T1 at commit ${sha.slice(0, 10)}`));
    notices();
    expect(said.filter((l) => l.includes("w-rev is reviewing T1")), "the terminal says once what is still running").toHaveLength(1);

    reviews.open();
    await settle();
    notices();
    expect(notices()).toEqual([expect.stringContaining(`run \`orchid stream merge web --commit ${sha.slice(0, 10)}\``)]);
    await d.stop();
    daemon = undefined;
    offered(t);

    expect((await yes({ repo: t.repo, sha })).code).toBe(0);
    expect(t.main()).toBe(sha);
    expect(awaitingVerification(t.ledger).map((x) => x.id)).toEqual(["T1"]);
    expect(blindReview(t.ledger, "web")).toMatchObject({ status: "pending", head: sha });
  }, budget(30_000, "a daemon with two worker sessions, a worker's real task done and agent update in a stream clone, and a local landing"));

  it("work no one reviews (documentation, say) is offered as before", async () => {
    const t = await built({ "README.md": "# Page\n" });
    offered(t);
    expect((await yes(t)).code).toBe(0);
    expect(t.main()).toBe(t.sha);
  });

  it("GUARD: every command that offers a merge says what the review waits for instead, then offers the commit", async () => {
    const t = await built();
    await reviewer(t, "w-one");
    withheld(t, /w-one is reviewing T1/);
    for (const [name, said] of Object.entries(await commands(t))) {
      expect(said, name).toContain(`w-one is reviewing T1 at commit ${t.sha.slice(0, 10)}`);
      expect(said, name).not.toMatch(/waits to be merged|waiting to merge|is ready to merge|waits for your merge|waits on you/);
    }
    await verdict(t, "w-one", "clean");
    t.ledger.updateAgent("w-one", { status: "done" });
    offered(t);
    const after = await commands(t);
    expect(after.next).toContain("stream web is finished and waits to be merged");
    expect(after.list).toContain("built, waiting to merge");
    expect(after.status).toContain("stream web waits for your merge");
    expect(after.merge).toContain(`web is ready to merge at commit ${t.sha.slice(0, 10)}. To merge it: orchid stream merge web --commit ${t.sha.slice(0, 10)}`);
  });

  it("a replacement reviewer holds it until its own verdict, and the one it replaced never frees it", async () => {
    const t = await built();
    await reviewer(t, "w-one");
    withheld(t, /w-one is reviewing T1/);
    t.ledger.updateAgent("w-one", { status: "abandoned" });
    withheld(t, /w-one ended without a verdict on T1/);
    await reviewer(t, "w-two");
    withheld(t, /w-two is reviewing T1/);
    await verdict(t, "w-one", "clean");
    withheld(t, /w-two is reviewing T1/);
    await verdict(t, "w-two", "clean");
    // Its session closes a moment after its verdict: that holds nothing.
    expect(t.ledger.getAgent("w-two")!.status).toBe("running");
    offered(t);
    // One registered and never started waits for the orchestrator, until another's verdict takes its place.
    t.ledger.registerAgent({ id: "w-three", role: "worker", kind: "reviewer", task_id: "T1", stream_id: "web" });
    withheld(t, /w-three \(queued\) has yet to review T1/);
    expect((await orchid(t.repo, ["next"], { ORCHID_ROLE: "orchestrator" })).out).toMatch(/Also: 1 finished stream\(s\) wait for a task review .*--kind reviewer --task <id>/);
    await verdict(t, "w-two", "clean");
    offered(t);
  });

  it("a diagnoser of an earlier attempt is no review of the finished work", async () => {
    const t = await built();
    t.ledger.registerAgent({ id: "w-diag", role: "worker", kind: "reviewer", task_id: "T1", stream_id: "web", status: "stalled", session_id: "s-diag" });
    withheld(t, /w-diag \(stalled\) has yet to review T1/);
    await new Promise((r) => setTimeout(r, 5));
    t.ledger.updateTask("T1", { status: "running" });
    t.ledger.updateTask("T1", { status: "done" });
    offered(t);
    t.ledger.updateAgent("w-diag", { status: "abandoned" });
    offered(t);
  });

  it("a review that asks for changes holds it, over the fix too, until a review passes the new commit", async () => {
    const t = await built();
    await reviewer(t, "w-one");
    await verdict(t, "w-one", "issues");
    t.ledger.updateAgent("w-one", { status: "done" });
    withheld(t, new RegExp(`the last review of T1 \\(commit ${t.sha.slice(0, 10)}\\) asked for changes`));
    const fixed = t.commit({ "web.txt": "fixed\n" }, "fix: page");
    await t.done();
    withheld(t, /asked for changes/);
    await reviewer(t, "w-two");
    await verdict(t, "w-two", "clean");
    offered(t);
  });

  it("a clean review of an earlier commit does not speak for a new one", async () => {
    const t = await built();
    await reviewer(t, "w-one");
    await verdict(t, "w-one", "clean");
    t.ledger.updateAgent("w-one", { status: "done" });
    offered(t);
    const newer = t.commit({ "more.txt": "more\n" }, "feat: more");
    await t.done();
    withheld(t, new RegExp(`T1 was last reviewed at commit ${t.sha.slice(0, 10)}, not at ${newer.slice(0, 10)}`));
    // The owner can still take it unreviewed, by the commit the refusal names.
    expect((await orchid(t.repo, ["stream", "merge", "web"])).err).toContain(`orchid stream merge web --commit ${newer.slice(0, 10)}`);
    const over = await yes({ repo: t.repo, sha: newer });
    expect(over.out).toMatch(/Merged without waiting for its task review: T1 was last reviewed at commit/);
    expect(t.main()).toBe(newer);
  });

  it("each task answers for its own commit: later work in the stream leaves a clean review standing", async () => {
    const t = await built();
    await reviewer(t, "w-one");
    // Another task's commit is already on the branch when the verdict is recorded.
    t.commit({ "two.txt": "half\n" }, "feat: two, begun");
    await verdict(t, "w-one", "clean");
    t.ledger.addTask({ id: "T2", title: "Second page", status: "verifying", stream_id: "web" });
    const second = t.commit({ "two.txt": "whole\n" }, "feat: two");
    expect((await orchid(t.repo, ["task", "done", "T2", "--force"])).code).toBe(0);
    bringBackStreams(t.ledger, t.repo, "main");
    offered(t);
  });

  it("a yes given before the review started waits for it, told once, and stands when it passes", async () => {
    const t = await built();
    approveLanding(t.ledger, "web", t.sha);
    await reviewer(t, "w-one");
    const before = t.main();
    expect(landApproved(t.env)).toMatchObject([{ landing: { merged: false, hold: { who: "orchid", text: expect.stringContaining("w-one is reviewing T1") } } }]);
    expect(landApproved(t.env)).toEqual([]);
    expect(t.main()).toBe(before);
    await verdict(t, "w-one", "clean");
    expect(landApproved(t.env)).toMatchObject([{ landing: { merged: true } }]);
    expect(t.main()).toBe(t.sha);
  });

  it("Discord posts no ✅ to press while a review runs, and one for the reviewed commit after", async () => {
    const t = await built();
    await reviewer(t, "w-one");
    const chat = new FakeChatClient({}, []);
    daemon = await startDaemon({ projects: [{ name: "proj", root: t.repo }], runner: new FakeSessionRunner(), chat: { client: chat, ownerId: "owner" }, pollMs: 0, watchMs: 0, log: () => {} });
    const bot = daemon.projects[0]!.bot!;
    const posts = () => chat.sent.filter((m) => m.content.includes("React ✅ and Orchid merges"));
    await bot.sync();
    expect(posts()).toEqual([]);
    expect(bot.streamsText()).toContain("built, w-one is reviewing T1");
    await verdict(t, "w-one", "clean");
    await bot.sync();
    await bot.sync();
    expect(posts()).toEqual([expect.objectContaining({ content: expect.stringContaining(t.sha.slice(0, 7)) })]);
  });
});
