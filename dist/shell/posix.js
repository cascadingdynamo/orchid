import { existsSync } from "node:fs";
import path from "node:path";
import { StampCache, stampEntries } from "../fs/stamp-cache.js";
/**
 * The shell Orchid runs a project's command lines in (`orchid run`, health metric commands,
 * release checks). They are POSIX shell lines on every OS: `orchid run test -- npm test` joins
 * its words with sh quoting, and agents write them in Claude Code's Bash tool. On Linux and macOS
 * that is /bin/sh. On Windows it is Git for Windows' bash, the shell Claude Code's Bash tool uses
 * there; cmd.exe (what `shell: true` picks) reads quotes and `&&` chains differently.
 */
export function posixShell() {
    if (process.platform !== "win32")
        return "/bin/sh";
    const bash = findGitBash();
    if (!bash) {
        throw new Error("Orchid runs project commands in Git for Windows' bash and found none: no bash.exe beside a git.exe on Orchid's PATH or in Program Files\\Git. " +
            "Install Git for Windows, or set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe (as Claude Code needs too).");
    }
    return bash;
}
/** Arguments that run `command` in posixShell(). */
export function shellArgs(command) {
    return ["-c", command];
}
/**
 * The bash found per environment (#324; #317 class 3): kept only while every path the search
 * looked at (each folder's git.exe, the install's usr\bin and bin\bash.exe) is unchanged, so a Git
 * installed earlier on PATH, moved or removed is seen at the next command. A failed lookup is not
 * kept (#180).
 */
const bashes = new StampCache("Git for Windows' bash");
/**
 * Git for Windows' bash.exe: where Claude Code is told to look (CLAUDE_CODE_GIT_BASH_PATH), else in
 * the Git install whose git.exe is on PATH, else in Git's own install folders (Program Files\Git,
 * the per-user %LOCALAPPDATA%\Programs\Git). All are read from Orchid's own environment only: a
 * command's env, which an agent can set, is never looked in, so an agent cannot pick the bash
 * Orchid runs (#180). Never a bare `bash`: on PATH that can be WSL's
 * C:\Windows\System32\bash.exe (another machine), and Windows also looks in the current folder,
 * where anyone could put one. Only the install's own layouts count (<Git>\cmd\git.exe,
 * <Git>\bin\git.exe, <Git>\mingw64\bin\git.exe, bash in <Git>\bin), so a git.exe elsewhere (a
 * scoop shim in ~\scoop\shims) never leads to a bash.exe outside the install. Relative PATH
 * entries are skipped. A lookup that finds nothing is tried again on the next call, so Git
 * installed while the daemon runs is used without a restart; one found is kept while nothing the
 * search looked at changed (`bashes`). `own` is for tests: callers pass nothing.
 */
export function findGitBash(own = process.env) {
    const named = own.CLAUDE_CODE_GIT_BASH_PATH;
    if (named && path.isAbsolute(named) && existsSync(named))
        return named;
    const installs = [own.ProgramW6432, own.ProgramFiles, own["ProgramFiles(x86)"], own.LOCALAPPDATA && path.join(own.LOCALAPPDATA, "Programs")]
        .filter((d) => !!d)
        .map((d) => path.join(d, "Git", "cmd"));
    const dirs = [...(own.PATH ?? own.Path ?? "").split(path.delimiter), ...installs].filter((d) => d && path.isAbsolute(d));
    // What the search looks at in each folder, in order.
    const looks = dirs.map((dir) => {
        const root = installRoot(dir);
        return { git: path.join(dir, "git.exe"), usr: root && path.join(root, "usr", "bin"), bash: root && path.join(root, "bin", "bash.exe") };
    });
    const stamped = looks.flatMap((l) => [l.git, ...(l.usr && l.bash ? [l.usr, l.bash] : [])]);
    try {
        return bashes.get(dirs.join("\0"), () => stampEntries(stamped), () => {
            for (const l of looks) {
                if (!existsSync(l.git))
                    continue;
                // Git for Windows always has <Git>\usr\bin (its POSIX tools): a folder without it is not the install.
                if (l.usr && l.bash && existsSync(l.usr) && existsSync(l.bash))
                    return l.bash;
            }
            throw new Error("no Git for Windows bash");
        });
    }
    catch {
        return undefined;
    }
}
/** The Git install a folder holding git.exe belongs to, by Git for Windows' own layout; else undefined. */
function installRoot(dir) {
    const name = path.basename(dir).toLowerCase();
    const up = path.dirname(dir);
    if (name === "cmd" || name === "bin") {
        if (path.basename(up).toLowerCase() === "mingw64")
            return path.dirname(up);
        return up;
    }
    return undefined;
}
