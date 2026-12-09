import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { credentialPath, DEFAULT_AGENT_SANDBOX, sandboxPlan, writeDeniedPath } from "../../src/authority/index.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { noHooks, safeGitEnv, withoutSafeGitEnv } from "../../src/git/safe.js";
import { emptyDir, outsideProjects } from "../../src/setup/empty-dir.js";
import { orchidEmptyDir, orchidStateDir } from "../../src/setup/user-paths.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { bashPath, shq, tempDir, tempRepo } from "../helpers.js";

/**
 * #184: git's hooks folder, and the folder tools run in outside any project, are somewhere no
 * agent writes. These run on Linux, macOS and Windows CI alike; the Windows hooks folder (Orchid's
 * empty folder) is exercised on every OS through noHooks(env, "win32").
 */

const isWin = process.platform === "win32";
const posixOwner = !isWin && typeof process.getuid === "function";

/** A state folder of the test's own, as XDG_STATE_HOME and LOCALAPPDATA (Windows) see it. */
function stateEnv(): NodeJS.ProcessEnv {
  const root = tempDir();
  return { ...process.env, XDG_STATE_HOME: path.join(root, "state"), LOCALAPPDATA: path.join(root, "local") };
}

/** A hook in `dir` that leaves `marker` when it runs. */
function plantHook(dir: string, marker: string): void {
  mkdirSync(dir, { recursive: true });
  for (const name of ["pre-commit", "post-commit"]) {
    const hook = path.join(dir, name);
    writeFileSync(hook, `#!/bin/sh\necho ran > "${bashPath(marker)}"\n`);
    chmodSync(hook, 0o755);
  }
}

function commit(repo: string, env: NodeJS.ProcessEnv, extra: string[] = []): void {
  execFileSync("git", [...extra, "commit", "-q", "--allow-empty", "-m", "x"], { cwd: repo, env, stdio: "ignore" });
}

/** The env with core.hooksPath set to `hooks` through git's environment config, as safeGitEnv does. */
function hooksAt(env: NodeJS.ProcessEnv, hooks: string): NodeJS.ProcessEnv {
  return { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks };
}

const oldPlace = path.join(os.tmpdir(), "orchid-no-hooks");
afterEach(() => rmSync(oldPlace, { recursive: true, force: true }));

describe("git's hooks folder is nowhere an agent writes (#184)", () => {
  it("a hook planted in the old temp-folder location does not run", () => {
    const repo = tempRepo();
    const marker = path.join(tempDir(), "ran");
    plantHook(oldPlace, marker);
    // The planted hook is runnable here: pointed at it, git runs it.
    commit(repo, withoutSafeGitEnv(process.env), ["-c", `core.hooksPath=${oldPlace}`]);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const env = safeGitEnv(stateEnv());
    commit(repo, env);
    expect(existsSync(marker)).toBe(false);
    // The hooks folder Orchid names is not the temp folder's, on any OS.
    expect(Object.values(env)).not.toContain(oldPlace);
  });

  it("names /dev/null outside Windows and the empty folder in the state folder on Windows", () => {
    const env = stateEnv();
    expect(noHooks(env, "linux")).toBe("/dev/null");
    expect(noHooks(env, "darwin")).toBe("/dev/null");
    const folder = noHooks(env, "win32");
    expect(folder).toBe(orchidEmptyDir(env));
    expect(path.dirname(folder)).toBe(orchidStateDir(env));
    expect(readdirSync(folder)).toEqual([]);
    const safe = safeGitEnv(env);
    const i = Object.keys(safe).find((k) => k.startsWith("GIT_CONFIG_KEY_") && safe[k] === "core.hooksPath")!.replace("KEY", "VALUE");
    expect(safe[i]).toBe(isWin ? folder : "/dev/null");
  });

  it("a hook planted anywhere an agent writes does not run: the repository's hooks, a hooks folder its config names, the temp folder", () => {
    const repo = tempRepo();
    const marker = path.join(tempDir(), "ran");
    plantHook(path.join(repo, ".git", "hooks"), marker);
    plantHook(path.join(repo, ".hooks"), marker);
    plantHook(oldPlace, marker);
    const env = stateEnv();
    // The repository's own hooks folder runs without the override (the hook is live)...
    commit(repo, withoutSafeGitEnv(process.env));
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    execFileSync("git", ["config", "core.hooksPath", ".hooks"], { cwd: repo });
    commit(repo, withoutSafeGitEnv(process.env));
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    // ...and not with it, whichever hooks folder Orchid names on this OS or Windows'.
    commit(repo, safeGitEnv(env));
    expect(existsSync(marker)).toBe(false);
    commit(repo, hooksAt(env, noHooks(env, "win32")));
    expect(existsSync(marker)).toBe(false);
  });
});

/** `run` as on Windows, where the hooks folder is the empty folder (git itself runs as this OS's). */
function asWindows<T>(run: () => T): T {
  const real = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", { value: real });
  }
}

describe("the daemon checks the hooks folder before every git, not only at start (#184)", () => {
  it("a hook put in the empty folder after the daemon's first check does not run on its next git", () => {
    const env = stateEnv();
    // The daemon at start (makeProcessGitSafe): the overrides go into its environment once.
    const daemon = asWindows(() => safeGitEnv(env));
    const dir = asWindows(() => orchidEmptyDir(env));
    expect(Object.values(daemon)).toContain(dir);
    const repo = tempRepo();
    const marker = path.join(tempDir(), "ran");
    plantHook(dir, marker);
    // Used as it was set at start, git would run the hook: the check must happen per call.
    commit(repo, daemon);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    // Every daemon git goes through safeGitEnv (baseEnv in src/git/daemon-git.ts), which checks again.
    const next = asWindows(() => safeGitEnv(daemon));
    expect(readdirSync(dir)).toEqual([]);
    commit(repo, next);
    expect(existsSync(marker)).toBe(false);
    // Same entries, not appended a second time.
    expect(next.GIT_CONFIG_COUNT).toBe(daemon.GIT_CONFIG_COUNT);
    expect(withoutSafeGitEnv(next)).toEqual(withoutSafeGitEnv(daemon));
  });
});

describe("Orchid's empty folder is never trusted as found (#184)", () => {
  it("is made owner-only and empty", () => {
    const env = stateEnv();
    const dir = emptyDir(env);
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    if (posixOwner) expect(statSync(dir).mode & 0o777).toBe(0o700);
    // Checked again on the next use, and left as it is when it passes.
    expect(emptyDir(env)).toBe(dir);
  });

  it("a folder already there with a hook in it is emptied before git uses it, and the hook does not run", () => {
    const env = stateEnv();
    const dir = orchidEmptyDir(env);
    const marker = path.join(tempDir(), "ran");
    plantHook(dir, marker);
    mkdirSync(path.join(dir, "nested"));
    const repo = tempRepo();
    commit(repo, hooksAt(env, noHooks(env, "win32")));
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a file in its place is replaced by a folder", () => {
    const env = stateEnv();
    const dir = orchidEmptyDir(env);
    mkdirSync(path.dirname(dir), { recursive: true });
    writeFileSync(dir, "x");
    expect(emptyDir(env)).toBe(dir);
    expect(lstatSync(dir).isDirectory()).toBe(true);
  });

  it("a link (a junction on Windows) to a folder of hooks is replaced, and what it pointed at is left alone", () => {
    const env = stateEnv();
    const dir = orchidEmptyDir(env);
    const elsewhere = path.join(tempDir(), "planted");
    const marker = path.join(tempDir(), "ran");
    plantHook(elsewhere, marker);
    mkdirSync(path.dirname(dir), { recursive: true });
    symlinkSync(elsewhere, dir, "junction");
    expect(emptyDir(env)).toBe(dir);
    expect(lstatSync(dir).isSymbolicLink()).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    expect(readdirSync(elsewhere).sort()).toEqual(["post-commit", "pre-commit"]);
    commit(tempRepo(), hooksAt(env, noHooks(env, "win32")));
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(!posixOwner)("an empty folder open to other users is made again owner-only", () => {
    const env = stateEnv();
    const dir = orchidEmptyDir(env);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o777);
    emptyDir(env);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("a state folder that is a link is refused: nothing runs there", () => {
    const env = stateEnv();
    const state = orchidStateDir(env);
    const elsewhere = tempDir();
    mkdirSync(path.dirname(state), { recursive: true });
    symlinkSync(elsewhere, state, "junction");
    expect(() => emptyDir(env)).toThrow(/is a link/);
    expect(() => noHooks(env, "win32")).toThrow(/is a link/);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});

describe("tools Orchid runs outside any project find no repository above them (#184)", () => {
  it("a .git planted above the empty folder is not found", () => {
    const env = stateEnv();
    const at = outsideProjects({ ...env, GIT_DIR: path.join(tempDir(), "named") });
    expect(at.env.GIT_DIR).toBeUndefined();
    // A repository in the state folder, right above the empty folder: found without the ceiling...
    execFileSync("git", ["init", "-q", path.dirname(at.cwd)]);
    expect(execFileSync("git", ["rev-parse", "--git-dir"], { cwd: at.cwd, env: withoutSafeGitEnv(env), encoding: "utf8" }).trim()).not.toBe("");
    // ...and not with it.
    expect(() => execFileSync("git", ["rev-parse", "--git-dir"], { cwd: at.cwd, env: at.env, stdio: "ignore" })).toThrow();
  });
});

describe("the empty folder is closed to agents, both roles (#184)", () => {
  it("is in the sandbox's read and write deny lists, and refused to Read, Write, Edit and Bash", () => {
    const env = stateEnv();
    const dir = emptyDir(env);
    const hook = path.join(dir, "pre-commit");
    const state = orchidStateDir(env);
    const root = path.join(tempDir(), "proj");
    mkdirSync(root, { recursive: true });
    const plan = sandboxPlan({ root, config: DEFAULT_AGENT_SANDBOX, base: "main", remote: "origin", home: os.homedir(), tmp: os.tmpdir(), platform: "linux", support: { supported: true, missing: [] }, env });
    expect(plan.settings!.filesystem.denyRead).toContain(state);
    expect(plan.settings!.filesystem.denyWrite).toContain(state);
    expect(credentialPath(hook, [], os.homedir(), [], env)).toBe(state);
    expect(writeDeniedPath(hook, env)).toBe(state);
    const place = tempDir();
    const roles = { orchestrator: { root: place, cwd: place, env }, worker: { agentId: "w", worktree: place, root: place, cwd: place, env } };
    for (const [role, ctx] of Object.entries(roles)) {
      expect(decidePermission("Read", { file_path: hook }, ctx, DEFAULT_CONFIG), `${role} Read`).toMatchObject({ allow: false });
      for (const tool of ["Write", "Edit"]) {
        const d = decidePermission(tool, { file_path: hook, content: "#!/bin/sh\n", old_string: "a", new_string: "b" }, ctx, DEFAULT_CONFIG);
        expect(d, `${role} ${tool}`).toMatchObject({ allow: false });
        expect((d as { reason?: string }).reason, `${role} ${tool}`).toContain("machine state");
      }
      for (const restricted of [false, true]) {
        for (const command of [`cat ${hook}`, `echo x > ${hook}`, `cp ${shq(path.join(place, "h"))} ${shq(hook)}`]) {
          expect(decidePermission("Bash", { command }, { ...ctx, restricted }, DEFAULT_CONFIG), `${role} ${command} (restricted: ${restricted})`).toMatchObject({ allow: false });
        }
      }
    }
  });
});
