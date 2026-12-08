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
  return gitBash(env) ?? "bash";
}

/** Arguments that run `command` in posixShell(). */
export function shellArgs(command: string): string[] {
  return ["-c", command];
}

let found: string | null | undefined;

/**
 * Git for Windows' bash.exe: where Claude Code is told to look (CLAUDE_CODE_GIT_BASH_PATH), else
 * beside the git.exe on PATH (<Git>\cmd\git.exe or <Git>\bin\git.exe, bash in <Git>\bin). Never a
 * bare `bash` found first on PATH: C:\Windows\System32\bash.exe is WSL's, another machine.
 */
function gitBash(env: NodeJS.ProcessEnv): string | undefined {
  const named = env.CLAUDE_CODE_GIT_BASH_PATH;
  if (named && existsSync(named)) return named;
  if (found !== undefined) return found ?? undefined;
  found = null;
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (!existsSync(path.join(dir, "git.exe"))) continue;
    for (const root of [path.dirname(dir), path.dirname(path.dirname(dir))]) {
      const bash = path.join(root, "bin", "bash.exe");
      if (existsSync(bash)) return (found = bash);
    }
  }
  return undefined;
}
