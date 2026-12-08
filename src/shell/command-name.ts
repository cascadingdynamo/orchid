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

/** Orchid itself: `orchid` under any of its Windows names, or its source entry or built CLI run with node. */
export function isOrchid(word: string): boolean {
  return commandName(word) === "orchid" || /main\.[jt]s$|(^|[\\/])cli\.js$/i.test(word);
}
