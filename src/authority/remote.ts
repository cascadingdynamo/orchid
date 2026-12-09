import { commandName } from "../shell/command-name.js";
import { readings, type OptionWord } from "../shell/options.js";

/**
 * Words that may name ANOTHER HOST, not a file here (#226 round 9; one reading for both checkers since
 * round 20, #317 class 4). rsync copies to or from another host for `host:path`, `host::module` or
 * `rsync://`, and starts ssh or a socket for it. GNU tar reads an archive named `host:file` (a colon
 * before any slash) on that host, through rsh; bsdtar, which `tar` is on macOS and Windows, reads the
 * same word as a file HERE (`tar -cf xy:/../ROADMAP.md a.md` writes ROADMAP.md). The callback never
 * allows either (it starts another program, or may; restricted mode asks the owner).
 *
 * The hook (bash.ts) judges what a command writes here. An rsync word that names another host is
 * always remote, so the hook leaves it to the callback (remoteWords) on every host; before, Windows'
 * hook refused it as an alternate data stream (a `:` in a file name) and Linux's passed it. tar's
 * archive is NOT left: one reading of it (bsdtar's) is a local path, so the hook judges it as one.
 *
 * A word with a drive letter first (`C:\x`, `C:/x`, `C:x`) is no such word for the hook: on Windows it
 * is a path, and is judged as one on every host.
 */
const REMOTE = /^[^/]*:/;
const DRIVE = /^[A-Za-z]:/;

/** Why a tar option value names another host (`-f host:file`), or undefined. */
export const tarRemote = (could: string[], value: string | undefined) =>
  (could.includes("-f") || could.includes("--file")) && value !== undefined && REMOTE.test(value)
    ? `the tar archive "${value}" (GNU tar reads an archive named host:file on that host, through rsh, and bsdtar as a file here, so Orchid can't tell which: write it as ./${value})`
    : undefined;

/** Why an rsync operand names another host, or undefined. */
export const rsyncRemote = (operand: string) =>
  REMOTE.test(operand) ? `the rsync path "${operand}" (rsync copies to or from another host for host:path, and starts ssh for it: copy between folders here)` : undefined;

/** The programs whose words name another host for sure, by how: rsync's operands. (tar's archive may be local: bsdtar.) */
const HOW: Record<string, "operand"> = { rsync: "operand" };

/**
 * The words of a command that name another host for sure, in some reading of them (both where options
 * may stand), as written: for the hook, which leaves them to the callback. Only rsync's operands. A word
 * that is an option's value in any reading (`rsync a --backup-dir host:x b`: popt reads it as the
 * folder for backups, here) stays a path the hook judges. A drive-letter word is never one.
 */
export function remoteWords(name: string, args: readonly OptionWord[]): Set<string> {
  const program = commandName(name);
  const out = new Set<string>();
  if (!Object.hasOwn(HOW, program)) return out;
  const all = readings(program, args);
  const values = new Set(all.flatMap((read) => read.options.flatMap((o) => (o.value === undefined ? [] : [o.value, o.value.replace(/^=/, "")]))));
  for (const read of all) for (const operand of read.operands) if (!DRIVE.test(operand) && !values.has(operand) && rsyncRemote(operand)) out.add(operand);
  return out;
}
