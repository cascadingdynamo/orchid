import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

/**
 * The one resolver for programs Orchid starts by name (#237; part of #317, class 2). Node looks up
 * a program named without a path itself, and on Windows libuv searches the child's working folder
 * before PATH: Orchid starts git, gh and claude with an agent's worktree as that folder, so a
 * `git.exe` an agent left there would run as the daemon. Every program Orchid starts is named by
 * an absolute path, from here or another absolute form (test/fs/program-guard.test.ts).
 *
 * - Only PATH's absolute folders are searched, read from Orchid's own environment (never a
 *   command's, which an agent can set). An empty or relative entry means the working folder, so it
 *   is skipped; the working folder itself is never searched.
 * - On Windows: the name as given when it has an extension, then `.com` and `.exe`, the forms
 *   libuv starts without a shell.
 * - An absolute name is kept. A name with a folder in it that is not absolute would be found from
 *   the working folder: refused.
 * - Not found: an `ENOENT` error, as spawning it would give.
 *
 * Lookups are kept per PATH and checked again before each use, so a program installed or removed
 * while the daemon runs is seen.
 */

const cache = new Map<string, string>();

/** PATH from `env`, whatever its key's case (Windows spells it Path). */
function pathOf(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  return (key && env[key]) || "";
}

function runnable(file: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function notFound(name: string, why: string): Error {
  return Object.assign(new Error(`spawn ${name} ENOENT: ${why}`), { code: "ENOENT", errno: -2, syscall: `spawn ${name}`, path: name });
}

/**
 * The absolute path Orchid starts `name` by. `env` and `platform` are for tests; Orchid's own
 * environment is the default and the only one callers pass.
 */
export function programPath(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  if (p.isAbsolute(name) && (platform !== "win32" || /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(name))) return name;
  if (!name || /[\\/]/.test(name) || (platform === "win32" && name.includes(":"))) {
    throw notFound(name, "Orchid starts a program by its name on PATH or by its full path, never one found from the working folder (#237)");
  }
  const search = pathOf(env);
  const key = `${platform}\0${search}\0${name}`;
  const hit = cache.get(key);
  if (hit !== undefined && runnable(hit, platform)) return hit;
  cache.delete(key);
  const names = platform === "win32" ? [...(p.extname(name) ? [name] : []), `${name}.com`, `${name}.exe`] : [name];
  const sep = platform === "win32" ? ";" : ":";
  for (const dir of search.split(sep)) {
    // An empty or relative entry is the working folder, or found from it.
    if (!dir || !p.isAbsolute(dir) || (platform === "win32" && !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(dir))) continue;
    for (const n of names) {
      const file = p.join(dir, n);
      if (runnable(file, platform)) {
        cache.set(key, file);
        return file;
      }
    }
  }
  throw notFound(name, `not found in any absolute folder on PATH`);
}

/** programPath, or undefined when the program is not there. */
export function tryProgramPath(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  try {
    return programPath(name, env, platform);
  } catch {
    return undefined;
  }
}
