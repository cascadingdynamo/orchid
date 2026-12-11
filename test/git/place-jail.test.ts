import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyGitFolder, forceJail, jailWords, placeJail } from "../../src/authority/place-jail.js";
import { gitProgram } from "../../src/git/process.js";
import { agentPlaceOf, agentRepoGit, HARDENED_FETCH, historyCopy, makePlace, mirrorDir, syncMirror } from "../../src/git/daemon-git.js";
import { git, tempDir, tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * #537 review: Orchid judges a clone's git folder, then git (outside the agent's sandbox) reads it.
 * The agent owns that folder and chooses when Orchid syncs, so it can plant a `commondir` or an
 * alternates file between the two. The daemon's reads of the clone now run confined to the place
 * (bubblewrap, Seatbelt) or, with no OS sandbox, from a checked copy git never reads past: what the
 * daemon can obtain is bounded by what the agent can read itself.
 */

afterEach(() => forceJail(undefined));

const ID = ["-c", "user.name=s", "-c", "user.email=s@example.com"];

/** A repository the agent can't read, whose main branch holds a SECRET file. */
function secretRepo(): { dir: string; commit: string; blob: string } {
  const dir = path.join(tempDir(), "secret");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "SECRET"), "the owner's secret\n");
  git(dir, "add", "SECRET");
  git(dir, ...ID, "commit", "-q", "-m", "secret");
  return { dir, commit: git(dir, "rev-parse", "HEAD"), blob: git(dir, "rev-parse", "HEAD:SECRET") };
}

/** Whether the repository `gitdir` holds `sha` (git's cat-file -e: 0 when it does). */
const holds = (gitdir: string, sha: string) => spawnSync("git", ["--git-dir", gitdir, "cat-file", "-e", sha], { stdio: "ignore" }).status === 0;

/**
 * The agent's loop (the reviewer's): plant a commondir pointing at the secret repository's git
 * folder, take it away, again and again. `alternates` plants an alternates file naming the secret
 * objects and a branch naming its commit instead.
 */
function toggler(place: string, secret: { dir: string; commit: string }, kind: "commondir" | "alternates") {
  const gitdir = path.join(place, ".git");
  const files =
    kind === "commondir"
      ? [[path.join(gitdir, "commondir"), `${path.join(secret.dir, ".git")}\n`]]
      : [
          [path.join(gitdir, "objects", "info", "alternates"), `${path.join(secret.dir, ".git", "objects")}\n`],
          [path.join(gitdir, "refs", "heads", "steal"), `${secret.commit}\n`],
        ];
  const stop = path.join(tempDir(), "stop");
  const script = `const fs = require("fs"); const [files, stop] = JSON.parse(process.argv[1]); let n = 0;
    while (!fs.existsSync(stop)) {
      for (const [f, text] of files) try { fs.writeFileSync(f, text); } catch {}
      for (const [f] of files) try { fs.rmSync(f, { force: true }); } catch {}
      n++;
    }
    fs.writeFileSync(stop + ".n", String(n));`;
  return {
    /** Plant the redirect and leave it: the deterministic control's state. */
    plant: () => {
      for (const [f, text] of files) writeFileSync(f!, text!);
    },
    unplant: () => {
      for (const [f] of files) rmSync(f!, { force: true });
    },
    start: () => {
      const child = spawn(process.execPath, ["-e", script, JSON.stringify([files, stop])], { stdio: "ignore" });
      return {
        /** Stop toggling; how many times it planted and took away the redirect. */
        stop: async (): Promise<number> => {
          writeFileSync(stop, "");
          await new Promise((resolve) => child.once("exit", resolve));
          for (const [f] of files) rmSync(f!, { force: true });
          return Number(readFileSync(`${stop}.n`, "utf8"));
        },
      };
    },
  };
}

/** Syncs per case: with the jail taken out, the commondir case leaked within the first rounds here (the reviewer's loop: 4 of 12). */
const ROUNDS = 80;

const MODES: { name: string; jail: () => ReturnType<typeof placeJail> | null }[] = [
  { name: "inside this machine's OS sandbox", jail: () => placeJail() },
  { name: "with no OS sandbox (native Windows: a checked copy)", jail: () => null },
];

describe("no redirect planted between Orchid's check and git's read reaches another repository (#537 review)", () => {
  for (const mode of MODES) for (const kind of ["commondir", "alternates"] as const) {
    it(`syncMirror, again and again while the agent toggles ${kind === "commondir" ? "a commondir" : "an alternates file and a branch"}: ${mode.name}`, async (ctx) => {
      const jail = mode.jail();
      if (jail === undefined) return ctx.skip(`No OS sandbox on ${process.platform}: the copy case below covers it.`);
      const secret = secretRepo();
      const repo = tempRepo();
      const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
      git(place, ...ID, "commit", "-q", "--allow-empty", "-m", "the agent's work");
      const p = agentPlaceOf(place)!;
      const mirror = mirrorDir(p);
      // The control, with no race: with the redirect planted and left, a plain unconfined fetch from
      // the clone takes the secret. So what the loop below asserts is the jail's (or the copy's) doing.
      const control = path.join(tempDir(), "control.git");
      git(tempDir(), "init", "-q", "--bare", control);
      const agent = toggler(place, secret, kind);
      agent.plant();
      spawnSync("git", ["--git-dir", control, "fetch", "-q", "--no-tags", path.join(place, ".git"), "+refs/heads/*:refs/heads/*"], { stdio: "ignore" });
      agent.unplant();
      expect(holds(control, secret.commit), "the control: an unconfined fetch through the planted redirect takes the secret").toBe(true);
      // Then the agent toggles it while Orchid syncs: bounded by rounds, and only checked to have toggled, never to have won.
      const toggling = agent.start();
      let toggles = 0;
      try {
        for (let round = 0; round < ROUNDS; round++) {
          if (jail === null) forceJail(null);
          try {
            syncMirror(p, true);
          } catch {
            // Refused or failed: either is fine, so long as nothing foreign came in.
          }
          forceJail(undefined);
          expect(holds(mirror, secret.commit), `round ${round}: the secret commit reached the mirror`).toBe(false);
          expect(holds(mirror, secret.blob), `round ${round}: the secret file reached the mirror`).toBe(false);
        }
      } finally {
        toggles = await toggling.stop();
      }
      expect(toggles, "the agent's side planted and took away the redirect while Orchid synced").toBeGreaterThan(0);
      // Once the agent stops, the place syncs, with the agent's own work.
      if (jail === null) forceJail(null);
      syncMirror(p, true);
      expect(git(repo, "--git-dir", mirror, "rev-parse", "refs/heads/orchid/s1")).toBe(git(place, "rev-parse", "HEAD"));
      expect(holds(mirror, secret.commit)).toBe(false);
    }, budget(60_000, "80 syncs of a place, each with a real git fetch, while a second process races them"));
  }

  it("the jail itself: a commondir, an alternates file and a link in the place lead nowhere outside it", (ctx) => {
    const jail = placeJail();
    if (!jail) return ctx.skip(`No OS sandbox on ${process.platform}.`);
    const secret = secretRepo();
    const place = path.join(tempDir(), "place");
    mkdirSync(place);
    git(place, "init", "-q", "-b", "main");
    git(place, ...ID, "commit", "-q", "--allow-empty", "-m", "own");
    writeFileSync(path.join(place, ".git", "commondir"), `${path.join(secret.dir, ".git")}\n`);
    symlinkSync(path.join(secret.dir, "SECRET"), path.join(place, "link"));
    const run = (...args: string[]) => spawnSync(jailWords(jail, { ro: [place] }, gitProgram())[0]!, [...jailWords(jail, { ro: [place] }, gitProgram()).slice(1), ...args], { encoding: "utf8" });
    // Outside the jail git follows the commondir to the secret repository's branches.
    expect(git(place, "for-each-ref", "--format=%(objectname)")).toContain(secret.commit);
    const inside = run(gitProgram(), "--git-dir", path.join(place, ".git"), "for-each-ref", "--format=%(objectname)");
    expect(`${inside.stdout}${inside.stderr}`).not.toContain(secret.commit);
    const cat = run("/bin/cat", path.join(place, "link"));
    expect(cat.status).not.toBe(0);
    expect(cat.stdout).not.toContain("secret");
  });
});

describe("with no OS sandbox (native Windows, Linux without bubblewrap)", () => {
  it("has no jail on Windows or an OS Orchid knows no sandbox for", () => {
    expect(placeJail("win32")).toBeUndefined();
    expect(placeJail("freebsd")).toBeUndefined();
  });

  it("never runs git's other side in a place's own folder: refused with the reason", () => {
    forceJail(null);
    const repo = tempRepo();
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    const into = path.join(tempDir(), "into.git");
    git(tempDir(), "init", "-q", "--bare", into);
    expect(() => agentRepoGit(["--git-dir", into, ...HARDENED_FETCH, "fetch", "-q", path.join(place, ".git"), "+refs/heads/*:refs/heads/*"], { cwd: repo, stdio: "pipe" })).toThrow(/no OS sandbox to read it in/);
  });

  it("syncs a place through a checked copy: the agent's commits, HEAD and index arrive", () => {
    forceJail(null);
    const repo = tempRepo();
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    writeFileSync(path.join(place, "work.txt"), "work\n");
    git(place, "add", "work.txt");
    git(place, ...ID, "commit", "-q", "-m", "work");
    const p = agentPlaceOf(place)!;
    const mirror = syncMirror(p, true);
    expect(git(repo, "--git-dir", mirror, "rev-parse", "HEAD")).toBe(git(place, "rev-parse", "HEAD"));
    // The index came across: the mirror reads the place as clean.
    expect(git(repo, "--git-dir", mirror, "--work-tree", place, "status", "--porcelain", "--untracked-files=no")).toBe("");
    // A second sync after another commit (objects already copied are kept, new ones added).
    git(place, ...ID, "commit", "-q", "--allow-empty", "-m", "more");
    syncMirror(p, true);
    expect(git(repo, "--git-dir", mirror, "rev-parse", "refs/heads/orchid/s1")).toBe(git(place, "rev-parse", "HEAD"));
  });

  // The mirror's index is a copy of the clone's: it keeps the clone's index time, or git's racy-clean
  // check is lost and a same-size edit made in the second the agent's git wrote its index reads as
  // unchanged (src/git/index-copy.ts).
  it("a mirror sees a same-size edit made in the second the clone's index was written (racy git)", () => {
    forceJail(null);
    const sec = (ms: number) => Math.floor(ms / 1000);
    const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const repo = tempRepo();
    for (let attempt = 0; ; attempt++) {
      const place = makePlace(repo, "worktrees", `r${attempt}`, { branch: `orchid/r${attempt}`, from: "HEAD" });
      const file = path.join(place, "work.txt");
      // Just past the top of a second (the file system's clock runs a tick behind Date.now()).
      pause(1050 - (Date.now() % 1000));
      writeFileSync(file, "one\n");
      const one = statSync(file);
      git(place, "add", "work.txt");
      writeFileSync(file, "two\n");
      const s = statSync(file);
      const stamps = [one.ctimeMs, one.mtimeMs, s.ctimeMs, s.mtimeMs, statSync(path.join(place, ".git", "index")).mtimeMs].map(sec);
      if (new Set(stamps).size !== 1) {
        if (attempt < 8) continue;
        throw new Error("could not make a write, an add and an edit in one second");
      }
      pause(1100 - (Date.now() % 1000));
      const mirror = syncMirror(agentPlaceOf(place)!, true);
      expect(git(repo, "--git-dir", mirror, "--work-tree", place, "ls-files", "-m")).toBe("work.txt");
      return;
    }
  });

  it("historyCopy reads a repository through a checked copy", () => {
    forceJail(null);
    const repo = tempRepo();
    const copy = historyCopy(repo, [["refs/heads/main", "refs/heads/x"]]);
    try {
      expect(git(copy.dir, "--git-dir", path.join(copy.dir, "repo.git"), "rev-parse", "refs/heads/x")).toBe(git(repo, "rev-parse", "HEAD"));
    } finally {
      copy.drop();
    }
  });

  it("the copy follows no link and copies no alternates, commondir or grafts", (ctx) => {
    if (process.platform === "win32") return ctx.skip("Links need privileges on Windows.");
    const repo = tempRepo();
    const to = path.join(tempDir(), "to.git");
    git(tempDir(), "init", "-q", "--bare", to);
    const gitdir = path.join(repo, ".git");
    const head = git(repo, "rev-parse", "HEAD");
    writeFileSync(path.join(gitdir, "objects", "info", "alternates"), "/elsewhere/objects\n");
    writeFileSync(path.join(gitdir, "commondir"), "/elsewhere\n");
    copyGitFolder(gitdir, to);
    expect(holds(to, head)).toBe(true);
    for (const f of ["objects/info/alternates", "commondir"]) expect(spawnSync("test", ["-e", path.join(to, f)]).status).toBe(1);
    symlinkSync(path.join(tempDir(), "elsewhere"), path.join(gitdir, "refs", "heads", "link"));
    expect(() => copyGitFolder(gitdir, to)).toThrow(/is a link, so Orchid copies nothing through it/);
  });
});

describe("the Seatbelt jail (macOS) names every folder by its real path and starts in one it may read (#537, macOS CI)", () => {
  // The profile is Seatbelt's, built from POSIX paths: on Windows there is no Seatbelt and no such path.
  it.skipIf(process.platform === "win32")("builds its profile from real paths, and moves into its folder before the program starts", () => {
    const real = path.join(tempDir(), "real-place");
    mkdirSync(real);
    const linked = path.join(tempDir(), "linked-place");
    symlinkSync(real, linked);
    const words = jailWords({ kind: "seatbelt", program: "/usr/bin/sandbox-exec" }, { ro: [linked] }, gitProgram(), [["PATH", "/usr/bin:/bin"]], linked);
    const profile = words[2]!;
    const realReal = realpathSync(real);
    expect(profile).toContain(`(subpath "${realReal}")`);
    expect(profile).not.toContain(`"${linked}"`);
    // Seatbelt has no --chdir: a shell moves into the folder (by its real path), then env -i starts the program.
    expect(words.slice(3, 7)).toEqual(["/bin/sh", "-c", 'cd -- "$0" && exec "$@"', realReal]);
    expect(words.slice(7, 9)).toEqual(["/usr/bin/env", "-i"]);
  });

  it.runIf(process.platform === "darwin")("runs git status in a place, and a snapshot of it, inside the real Seatbelt jail", async () => {
    const { backupNow, latestSnapshot, worktreeKey } = await import("../../src/backup/index.js");
    const { rootLedger } = await import("../helpers.js");
    const { execGit } = await import("../../src/git/daemon-git.js");
    expect(placeJail()?.kind).toBe("seatbelt");
    const repo = tempRepo();
    const place = makePlace(repo, "worktrees", "s1", { branch: "orchid/s1", from: "HEAD" });
    writeFileSync(path.join(place, "work.txt"), "work\n");
    expect(String(execGit(["status", "--porcelain"], { cwd: place, encoding: "utf8" }))).toContain("work.txt");
    backupNow(rootLedger(repo), repo, place);
    const snap = latestSnapshot(repo, worktreeKey(place));
    expect(snap).toBeDefined();
    expect(git(repo, "--git-dir", path.join(repo, ".orchid", "backup.git"), "ls-tree", "-r", "--name-only", snap!.commit)).toContain("work.txt");
  });
});
