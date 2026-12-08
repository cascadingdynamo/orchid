import { existsSync } from "node:fs";
import path from "node:path";
import { tryReal } from "../authority/real-path.js";

/**
 * The one reading of a command's name, for every guard that asks "is this rm / git / orchid?"
 * (#180). The OS finds a program more loosely than the word is written: Git for Windows' bash runs
 * `rm.exe` and `RM` as rm (Windows adds .exe, .cmd, .bat or .com and ignores case), WSL runs
 * Windows' .exe programs from Linux, and macOS ignores case too. So the name is the basename (`/`
 * or `\`), with a Windows program extension dropped and the case folded, on every OS: on Linux a
 * program called `RM.EXE` is not a real command, and reading it as rm only checks more. A guard
 * that compared the word as written would let `rm.exe -rf x` through.
 *
 * Shell builtins are the exception: bash finds `cd` only by its exact name, never by a path or in
 * another case (`/usr/bin/cd` and `CD` are programs that leave the shell where it is), so the
 * walker matches those on the word itself (see walk.ts).
 */
export function commandName(word: string): string {
  const base = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
}

/**
 * Orchid by its name: `orchid` under any of its Windows names, or its source entry or built CLI run
 * with node. For finding what a command does (does it merge a stream, what does `orchid run --`
 * run) only: any program can bear the name, so a guard that lets Orchid through unasked uses
 * isOwnOrchid().
 */
export function isOrchid(word: string): boolean {
  return commandName(word) === "orchid" || /main\.[jt]s$|(^|[\\/])cli\.js$/i.test(word);
}

/**
 * Whether `word`, a command's program run from `dir`, is Orchid itself, for a guard that lets it
 * through without asking (#183). Either the bare name (`orchid`, `orchid.cmd`, `ORCHID`), which the
 * shell finds on the PATH Orchid gave the session, unless the command sets PATH itself (`env` holds
 * the variables it set); or a path that really leads to one of Orchid's own entries (see
 * ownEntries). Any other program named orchid (`./evil/orchid`, `sub\orchid.exe`, `C:\x\orchid.cmd`)
 * is one the agent may have written, so it is asked about like any project code.
 */
export function isOwnOrchid(word: string, dir: string, env: Record<string, string | undefined> = {}, entries: () => string[] = ownEntries): boolean {
  // The bare name trusts the PATH Orchid gave the session (sessionPath): Orchid's own, with its
  // relative and empty entries (`.`, `bin`, `::`, where the shell looks in the agent's folder) dropped.
  if (!/[\\/]|^[A-Za-z]:/.test(word)) return commandName(word) === "orchid" && env.PATH === undefined && env.Path === undefined;
  const at = tryReal(path.isAbsolute(word) ? word : dir + path.sep + word);
  return at !== undefined && entries().includes(at);
}

/**
 * The PATH an agent's session gets (#183): Orchid's shim folder, if any, then Orchid's own PATH
 * without its relative and empty entries. An owner's PATH can hold `.` or an empty entry (a
 * Windows PATH often ends in `;`), which the shell reads as the current folder: there the agent
 * could plant an `orchid` that isOwnOrchid lets through by its bare name.
 */
export function sessionPath(binDir?: string, raw: string = process.env.PATH ?? process.env.Path ?? ""): string {
  return [...(binDir ? [binDir] : []), ...raw.split(path.delimiter).filter((d) => d !== "" && path.isAbsolute(d))].join(path.delimiter);
}

/**
 * Orchid's own entries, where they really lead: the script this process runs (process.argv[1], the
 * built CLI or its source entry) and the `orchid` that Orchid's own PATH finds (the npm bin link or
 * its Windows .cmd shim). Read from Orchid's environment only, never the agent's.
 */
export function ownEntries(): string[] {
  const names = process.platform === "win32" ? ["orchid.cmd", "orchid.exe", "orchid.bat", "orchid"] : ["orchid"];
  const found = (process.env.PATH ?? process.env.Path ?? "")
    .split(path.delimiter)
    .filter((d) => d && path.isAbsolute(d))
    .flatMap((d) => names.map((n) => path.join(d, n)))
    .find((f) => existsSync(f));
  return [process.argv[1], found].flatMap((p) => {
    const r = p ? tryReal(p) : undefined;
    return r === undefined ? [] : [r];
  });
}
