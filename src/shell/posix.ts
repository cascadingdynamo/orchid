import { existsSync } from "node:fs";
import path from "node:path";

/**
 * The shell Orchid runs a project's command lines in (`orchid run`, health metric commands,
 * release checks). They are POSIX shell lines on every OS: `orchid run test -- npm test` joins
 * its words with sh quoting, and agents write them in Claude Code's Bash tool. On Linux and macOS
 * that is /bin/sh. On Windows it is Git for Windows' bash, the shell Claude Code's Bash tool uses
 * there; cmd.exe (what `shell: true` picks) reads quotes and `&&` chains differently.
 */
export function posixShell(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform !== "win32") return "/bin/sh";
  const bash = gitBash(env);
  if (!bash) {
    throw new Error(
      "Orchid runs project commands in Git for Windows' bash and found none: no bash.exe beside a git.exe on PATH. " +
        "Install Git for Windows, or set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe (as Claude Code needs too).",
    );
  }
  return bash;
}

/** Arguments that run `command` in posixShell(). */
export function shellArgs(command: string): string[] {
  return ["-c", command];
}

/** The last bash found: kept while it still exists. A failed lookup is not kept (#180). */
let found: string | undefined;

/**
 * Git for Windows' bash.exe: where Claude Code is told to look (CLAUDE_CODE_GIT_BASH_PATH), else in
 * the Git install whose git.exe is on PATH. Both are read from Orchid's own environment first: the
 * command's env (which an agent can set) never names the bash, and its PATH is looked in only after
 * Orchid's, so an agent cannot pick the bash Orchid runs while Orchid can find one itself. Never a bare `bash`: on PATH that can be WSL's
 * C:\Windows\System32\bash.exe (another machine), and Windows also looks in the current folder,
 * where anyone could put one. Only the install's own layouts count (<Git>\cmd\git.exe,
 * <Git>\bin\git.exe, <Git>\mingw64\bin\git.exe, bash in <Git>\bin), so a git.exe elsewhere (a
 * scoop shim in ~\scoop\shims) never leads to a bash.exe outside the install. Relative PATH
 * entries are skipped. A lookup that finds nothing is tried again on the next call, so Git
 * installed while the daemon runs is used without a restart; one found is kept while it exists.
 */
function gitBash(env: NodeJS.ProcessEnv): string | undefined {
  const named = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (named && path.isAbsolute(named) && existsSync(named)) return named;
  if (found !== undefined && existsSync(found)) return found;
  found = undefined;
  // Orchid's own PATH first, then the command's.
  const dirs = [process.env.PATH ?? process.env.Path, env.PATH ?? env.Path]
    .flatMap((p) => (p ?? "").split(path.delimiter))
    .filter((d) => d && path.isAbsolute(d));
  for (const dir of dirs) {
    if (!existsSync(path.join(dir, "git.exe"))) continue;
    const root = installRoot(dir);
    // Git for Windows always has <Git>\usr\bin (its POSIX tools): a folder without it is not the install.
    const bash = root && existsSync(path.join(root, "usr", "bin")) ? path.join(root, "bin", "bash.exe") : undefined;
    if (bash && existsSync(bash)) return (found = bash);
  }
  return undefined;
}

/** The Git install a folder holding git.exe belongs to, by Git for Windows' own layout; else undefined. */
function installRoot(dir: string): string | undefined {
  const name = path.basename(dir).toLowerCase();
  const up = path.dirname(dir);
  if (name === "cmd" || name === "bin") {
    if (path.basename(up).toLowerCase() === "mingw64") return path.dirname(up);
    return up;
  }
  return undefined;
}
