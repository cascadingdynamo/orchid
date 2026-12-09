import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync, type Stats } from "node:fs";
import path from "node:path";
import { orchidEmptyDir } from "./user-paths.js";

/**
 * Orchid's empty folder (#184): somewhere git and other tools can be pointed at that holds
 * nothing an agent put there. It is git's hooks folder on Windows (src/git/safe.ts) and the
 * working folder of tools Orchid runs outside any project (doctor's checks, the release-tag
 * lookup, the system-config read). The temp folder served for both before, and agents write
 * there: a hook or a `git.exe` planted in it ran as the daemon.
 *
 * It lives in the machine-state folder (src/setup/user-paths.ts), which the sandbox and Orchid's
 * own refusals keep from agents (credentialPaths, writeDeniedPaths). It is checked on every use
 * (for hooks: before every git the daemon starts, through safeGitEnv) and never trusted as found: a real folder (no link or junction), owned by this user and open to
 * no one else (POSIX), with nothing in it. Anything else is removed and made again; if that does
 * not give a folder that passes, the call throws rather than run a tool there.
 */

/** Why `st` is not a folder this process can trust, or undefined. `ownerOnly`: no group or other bits at all. */
export function untrusted(st: Stats, ownerOnly: boolean): string | undefined {
  if (st.isSymbolicLink()) return "a link";
  if (!st.isDirectory()) return "not a folder";
  if (process.platform === "win32" || typeof process.getuid !== "function") return undefined;
  if (st.uid !== process.getuid()) return "owned by another user";
  // The state folder itself may be group-readable (umask 002); nobody else may change what is in it.
  if (st.mode & (ownerOnly ? 0o077 : 0o022)) return ownerOnly ? "open to other users" : "writable by other users";
  return undefined;
}

/** Why `dir` is not Orchid's empty folder as it should be, or undefined. */
function problem(dir: string): string | undefined {
  let st: Stats;
  try {
    st = lstatSync(dir);
  } catch {
    return "missing";
  }
  return untrusted(st, true) ?? (readdirSync(dir).length ? "not empty" : undefined);
}

/**
 * The empty folder for `env`, made (owner-only) or made again as needed, and checked. Throws when
 * the machine-state folder is not one this user alone controls, or the folder cannot be made empty.
 */
export function emptyDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = orchidEmptyDir(env);
  const parent = path.dirname(dir);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentProblem = untrusted(lstatSync(parent), false);
  if (parentProblem) throw new Error(`Orchid's state folder ${parent} is ${parentProblem}, so its empty folder cannot be trusted. Make it a folder of your own that only you can write.`);
  if (!problem(dir)) return dir;
  // Found but not as Orchid leaves it: whatever is there goes (a link is removed, not followed).
  rmSync(dir, { recursive: true, force: true });
  // Not recursive: if something appeared in between, this fails rather than adopt it.
  mkdirSync(dir, { mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  const still = problem(dir);
  if (still) throw new Error(`Orchid's empty folder ${dir} is ${still} after being made again; nothing is run there.`);
  return dir;
}

/**
 * Where to run a tool that must not see any project: the empty folder as working folder, and git
 * told not to look for a repository above it (GIT_CEILING_DIRECTORIES) nor take one from the
 * environment, so a `.git` planted in a folder above it is never found. On Windows a program is
 * looked for in the working folder before PATH, so the working folder must hold nothing either.
 */
export function outsideProjects(env: NodeJS.ProcessEnv = process.env): { cwd: string; env: NodeJS.ProcessEnv } {
  const cwd = emptyDir(env);
  const out: NodeJS.ProcessEnv = { ...env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) };
  // A repository named by the environment is found without looking: none is.
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete out[k];
  return { cwd, env: out };
}
