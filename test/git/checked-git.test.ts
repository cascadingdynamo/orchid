import path from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runGit } from "../../src/git/daemon-git.js";
import { failureOf, setGitBudgets } from "../../src/git/process.js";
import { controllingTerminal, ownGroup, setTerminalForTests } from "../../src/shell/process-tree.js";
import { releaseConfig } from "../../src/release/config.js";
import { checkVersioning } from "../../src/release/release.js";
import { planUpdate, realShell, shellGit, type Shell, type ShellResult } from "../../src/update/update.js";
import Database from "../../src/db/sqlite.js";
import { spawnGit } from "../../src/git/daemon-git.js";
import { git, tempRepo } from "../helpers.js";

/**
 * The checked git runner (#364, #375): runGit and a Shell's shellGit say "ok" with git's output, or
 * fail with why and a kind; an exit besides 0 is an answer only where the caller names it and git
 * said nothing else. Release and update never read a failed run as "no tag" or "not an ancestor".
 */

/** A Shell whose git answers by subcommand; anything else fails as git would. */
function fakeShell(answers: Record<string, ShellResult>): Shell & { seen: string[][] } {
  const seen: string[][] = [];
  return {
    seen,
    run(cmd, args) {
      seen.push([cmd, ...args]);
      if (cmd !== "git") return { code: 127, stdout: "", stderr: `${cmd}: not here` };
      return answers[args[0]!] ?? { code: 128, stdout: "", stderr: `fatal: no fake answer for ${args[0]}` };
    },
  };
}

describe("runGit", () => {
  it("names answer exits, and takes one only when git said nothing else", () => {
    const r = tempRepo();
    const head = git(r, "rev-parse", "HEAD");
    git(r, "commit", "-q", "--allow-empty", "-m", "two");
    const two = git(r, "rev-parse", "HEAD");
    expect(runGit(["merge-base", "--is-ancestor", two, head], { cwd: r, answers: [1] })).toMatchObject({ ok: true, status: 1 });
    expect(runGit(["merge-base", "--is-ancestor", head, two], { cwd: r, answers: [1] })).toMatchObject({ ok: true, status: 0 });
    // A bad revision is 128 with git's words: a failure, never the "no".
    const bad = runGit(["merge-base", "--is-ancestor", "nope", two], { cwd: r, answers: [1, 128] });
    expect(bad).toMatchObject({ ok: false, kind: "error" });
    expect(!bad.ok && bad.why).toMatch(/^git merge-base failed: fatal: Not a valid object name nope/);
  });

  it("stops a git past its budget and says it timed out", () => {
    const r = tempRepo();
    const restore = setGitBudgets({ git: 300 });
    try {
      // `git -c alias...` running a shell that sleeps: a git that never answers in time.
      const slow = runGit(["-c", "alias.slow=!sleep 2", "slow"], { cwd: r });
      expect(slow).toMatchObject({ ok: false, kind: "timeout" });
      expect(!slow.ok && slow.why).toMatch(/took longer than 300 ms/);
    } finally {
      restore();
    }
  });

  it("stops the whole process tree of a git past its budget, and returns once it is gone (#382 Windows CI)", () => {
    const r = tempRepo();
    // Long enough for git's shell to start on a slow runner; the child outlives it by far.
    const restore = setGitBudgets({ git: 3000 });
    // As the daemon runs, with no terminal, even when this suite runs in one: git in its own group.
    const noTerminal = setTerminalForTests(false);
    try {
      // A git whose alias starts a long-lived child in the repository and waits on it: the child keeps the folder as its cwd.
      const slow = runGit(["-c", "alias.slow=!sleep 60 & echo $! > child.pid; wait", "slow"], { cwd: r });
      expect(slow).toMatchObject({ ok: false, kind: "timeout" });
      expect(existsSync(path.join(r, "child.pid"))).toBe(true);
      if (process.platform !== "win32") {
        // The child is gone by the time the runner answers (on Windows its pid is the shell's own, not the OS's).
        const pid = Number(readFileSync(path.join(r, "child.pid"), "utf8").trim());
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      }
      // Nothing holds the folder: it goes at once, with no retries (Windows refuses to remove a process's cwd).
      expect(() => rmSync(r, { recursive: true, force: true })).not.toThrow();
    } finally {
      noTerminal();
      restore();
    }
  });

  it.skipIf(process.platform === "win32")("stops what a git that printed too much started, too (ENOBUFS)", () => {
    const r = tempRepo();
    const noTerminal = setTerminalForTests(false);
    try {
      // A git that starts a long-lived child, then prints past the run's maxBuffer: node stops it for that, not its budget.
      const big = runGit(["-c", "alias.big=!sleep 60 & echo $! > child.pid; head -c 1000000 /dev/zero; wait", "big"], { cwd: r, maxBuffer: 1000 });
      expect(big).toMatchObject({ ok: false, kind: "too-big" });
      const pid = Number(readFileSync(path.join(r, "child.pid"), "utf8").trim());
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      noTerminal();
    }
  });
});

describe("what a stop may have left is said (#382 review)", () => {
  it.skipIf(process.platform === "win32")("in a terminal, a git stopped at its budget says what it started may still be running", () => {
    const r = tempRepo();
    const restore = setGitBudgets({ git: 3000 });
    const inTerminal = setTerminalForTests(true);
    let pid = 0;
    try {
      const slow = runGit(["-c", "alias.slow=!sleep 60 & echo $! > child.pid; wait", "slow"], { cwd: r });
      expect(slow).toMatchObject({ ok: false, kind: "timeout" });
      expect(!slow.ok && slow.why).toMatch(/and was stopped; what it started may still be running \(Orchid runs in a terminal, so it stops only the program itself\)/);
      // It is: in Orchid's own group, git's child is not stopped.
      pid = Number(readFileSync(path.join(r, "child.pid"), "utf8").trim());
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      inTerminal();
      restore();
    }
  });

  it("adds the stop's note to a timeout's and a too-big run's cause", () => {
    const note = "2 processes it started may still be running";
    expect(failureOf({ error: { code: "ETIMEDOUT" }, leftover: note }, 1000).cause).toBe(`git took longer than 1 s and was stopped; ${note}`);
    expect(failureOf({ error: { code: "ENOBUFS" }, leftover: "Orchid could not list what it started, which may still be running" }).cause).toMatch(/was stopped; Orchid could not list what it started/);
    expect(failureOf({ error: { code: "ETIMEDOUT" } }, 1000).cause).toBe("git took longer than 1 s and was stopped");
  });
});

describe("git's process group follows the terminal (#382 review)", () => {
  it("decides by whether /dev/tty opens: its own group with none, Orchid's with one; Windows never", () => {
    const tried: string[] = [];
    expect(controllingTerminal((f) => void tried.push(f))).toBe(true);
    expect(tried).toEqual(["/dev/tty"]);
    expect(
      controllingTerminal(() => {
        throw Object.assign(new Error("no tty"), { code: "ENXIO" });
      }),
    ).toBe(false);
    const inTerminal = setTerminalForTests(true);
    try {
      expect(ownGroup("linux")).toBe(false);
      expect(ownGroup("darwin")).toBe(false);
    } finally {
      inTerminal();
    }
    const noTerminal = setTerminalForTests(false);
    try {
      expect(ownGroup("linux")).toBe(true);
      expect(ownGroup("win32")).toBe(false);
    } finally {
      noTerminal();
    }
  });

  it("asks again at every git start: a daemon whose terminal closed gets its own group from then on (#382 review)", () => {
    // A terminal that is there, then gone (`orchid daemon & disown`, its terminal closed), then back.
    const answers = [true, false, true];
    const terminalNow = () => answers.shift()!;
    expect(ownGroup("linux", terminalNow)).toBe(false);
    expect(ownGroup("linux", terminalNow)).toBe(true);
    expect(ownGroup("linux", terminalNow)).toBe(false);
    expect(answers).toEqual([]);
  });

  /** The probe (test/git/terminal-probe.ts) under `prefix`: this process's group, git's shell's, and whether it had a terminal. */
  const probe = (prefix: (node: string[]) => string[]) => {
    const root = path.resolve(__dirname, "../..");
    const node = [process.execPath, path.join(root, "node_modules/tsx/dist/cli.mjs"), path.join(root, "test/git/terminal-probe.ts"), tempRepo()];
    const [cmd, ...args] = prefix(node);
    const r = spawnSync(cmd!, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGKILL" });
    const line = String(r.stdout).split(/\r?\n/).find((l) => l.startsWith("{"));
    expect(line, `the probe said:\n${r.stdout}\n${r.stderr}`).toBeDefined();
    return JSON.parse(line!) as { own: number; git: number; tty: boolean; ok: boolean };
  };
  const has = (cmd: string, ...args: string[]) => process.platform === "linux" && spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
  const quote = (a: string) => `'${a.replace(/'/g, "'\\''")}'`;

  it.skipIf(!has("script", "-qec", "true", "/dev/null"))("in a terminal, git stays in Orchid's process group and can open the terminal", () => {
    // util-linux `script` runs the probe on a new pseudo-terminal, its controlling terminal.
    const seen = probe((node) => ["script", "-qec", node.map(quote).join(" "), "/dev/null"]);
    expect(seen).toMatchObject({ ok: true, tty: true });
    expect(seen.git).toBe(seen.own);
  });

  it.skipIf(!has("setsid", "-w", "true"))("with no terminal, git runs in a process group of its own", () => {
    // setsid: a new session, with no controlling terminal, as the daemon runs.
    const seen = probe((node) => ["setsid", "-w", ...node]);
    expect(seen).toMatchObject({ ok: true, tty: false });
    expect(seen.git).toBeGreaterThan(0);
    expect(seen.git).not.toBe(seen.own);
  });
});

describe("no git under the ledger's write lock (#372, #375)", () => {
  it("refuses every git started while this process holds a write transaction, and runs it after", () => {
    const r = tempRepo();
    const db = new Database(":memory:", { busyTimeoutMs: 1000 });
    try {
      const inside = db.transaction(() => ({ run: runGit(["rev-parse", "HEAD"], { cwd: r }), spawned: spawnGit(["rev-parse", "HEAD"], { cwd: r, encoding: "utf8" }) }))();
      expect(inside.run).toMatchObject({ ok: false, kind: "refused" });
      expect(!inside.run.ok && inside.run.why).toMatch(/write lock/);
      expect(inside.spawned.status).not.toBe(0);
      expect(inside.spawned.stderr).toMatch(/write lock/);
      expect(runGit(["rev-parse", "HEAD"], { cwd: r })).toMatchObject({ ok: true });
    } finally {
      db.close();
    }
  });
});

describe("git through a Shell is checked (#364)", () => {
  it("gives ok, a named answer, or a failure with why", () => {
    const shell = fakeShell({ "rev-parse": { code: 0, stdout: "abc\n", stderr: "" }, describe: { code: 128, stdout: "", stderr: "fatal: No names found, cannot describe anything.\n" }, log: { code: 128, stdout: "", stderr: "fatal: bad object HEAD\n" } });
    expect(shellGit(shell, ["rev-parse", "HEAD"], "/r")).toEqual({ ok: true, out: "abc\n", status: 0 });
    expect(shellGit(shell, ["describe"], "/r", { answers: [128], quiet: /^fatal: No names found/ })).toMatchObject({ ok: true, status: 128 });
    expect(shellGit(shell, ["log"], "/r", { answers: [128], quiet: /^fatal: No names found/ })).toMatchObject({ ok: false, why: "git log failed: fatal: bad object HEAD" });
    // A failure the real shell typed (a timeout) keeps its kind.
    const typed: Shell = { run: () => ({ code: 1, stdout: "", stderr: "x", failure: { why: "git log failed: git took longer than 1 s and was stopped", fix: "f", kind: "timeout" } }) };
    expect(shellGit(typed, ["log"], "/r", { answers: [1] })).toMatchObject({ ok: false, kind: "timeout" });
  });

  it("the versioning check reports a describe that failed, and reads only git's 'No names found' as no tag", () => {
    const r = tempRepo();
    writeFileSync(path.join(r, "package.json"), JSON.stringify({ name: "x", version: "0.1.0" }));
    const config = releaseConfig({ push: false });
    expect(checkVersioning({ root: r, config, shell: realShell })).toEqual([]);
    const broken = fakeShell({ describe: { code: 128, stdout: "", stderr: "fatal: unable to read tree 1234\n" } });
    expect(checkVersioning({ root: r, config, shell: broken })).toEqual([expect.stringMatching(/^Orchid could not read the latest release tag, so the versions were not checked: git describe failed: fatal: unable to read tree/)]);
  });

  it("update's plan stops on a merge-base that failed, never reading it as local commits", () => {
    const shell = fakeShell({
      status: { code: 0, stdout: "", stderr: "" },
      fetch: { code: 0, stdout: "", stderr: "" },
      "rev-parse": { code: 0, stdout: "", stderr: "" },
      "merge-base": { code: 128, stdout: "", stderr: "fatal: bad object deadbeef\n" },
    });
    let n = 0;
    const real = shell.run.bind(shell);
    shell.run = (cmd, args, cwd, env) => (args[0] === "rev-parse" ? { code: 0, stdout: `${(++n).toString().repeat(40)}\n`, stderr: "" } : real(cmd, args, cwd, env));
    expect(() => planUpdate(shell, "/orchid", "origin/main")).toThrow(/git merge-base failed: fatal: bad object deadbeef/);
  });
});
