import { commandName } from "../shell/command-name.js";
import { globEscape, mayExpand, mayStartWith, textSource } from "../shell/glob.js";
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

/**
 * Why an rsync operand names another host, or undefined. A word that looks like an option (`--include=h:x`
 * after a path) is one only in the reading that stops at the first operand, so it is said so, not called a path.
 */
export const rsyncRemote = (operand: string) =>
  !REMOTE.test(operand)
    ? undefined
    : mayStartWith(globEscape(operand), "-")
      ? `the word "${operand}" after a path (an rsync that stops reading options at the first path reads it as host:path, a path on another host, and starts ssh for it: put the options before the paths)`
      : `the rsync path "${operand}" (rsync copies to or from another host for host:path, and starts ssh for it: copy between folders here)`;

/** The programs whose words name another host for sure, by how: rsync's operands. (tar's archive may be local: bsdtar.) */
const HOW: Record<string, "operand"> = { rsync: "operand" };

/**
 * The words of a command that name another host for sure, in some reading of them (both where options
 * may stand), as written: for the hook, which leaves them to the callback. Only rsync's operands. A word
 * that is an option's value in any reading (`rsync a --backup-dir host:x b`: popt reads it as the
 * folder for backups, here) stays a path the hook judges. A drive-letter word is never one, nor one
 * bash may still rewrite (`{h:x,~/.ssh/id_rsa}` is two words, one of them here): its source is checked.
 */
export function remoteWords(name: string, args: readonly OptionWord[]): Set<string> {
  const program = commandName(name);
  const out = new Set<string>();
  if (!Object.hasOwn(HOW, program)) return out;
  const all = readings(program, args);
  const values = new Set(all.flatMap((read) => read.options.flatMap((o) => (o.value === undefined ? [] : [o.value, o.value.replace(/^=/, "")]))));
  const rewritten = new Set(args.flatMap((a) => (typeof a === "string" ? (mayExpand(a) ? [a] : []) : mayExpand(a.source) ? [a.text] : [])));
  for (const read of all) for (const operand of read.operands) if (!DRIVE.test(operand) && !values.has(operand) && !rewritten.has(operand) && rsyncRemote(operand)) out.add(operand);
  return out;
}

/**
 * The path a remote rsync word names on the other host: the text after `rsync://host/`, `host::` or
 * `host:` (a host may be `[ipv6]`, `user@host`), `.` for none (the home folder or the module's top).
 * What it copies here lands under the target as this path's last name (#317 review: `rsync host:.orchid .`
 * writes ./.orchid), so writes.ts lands it as a source with this text.
 */
export function remotePath(word: string): string {
  const url = /^rsync:\/\/[^/]*\/?(.*)$/is.exec(word);
  const host = url ? undefined : /^[^/:[]*(?:\[[^\]]*\][^/:]*)?::?/.exec(word);
  const rest = url ? url[1]! : host ? word.slice(host[0].length) : word.slice(word.indexOf(":") + 1);
  return rest === "" ? "." : rest;
}

/**
 * THE filter for a command's words judged as paths here (#317): false for a word some reading of the
 * command names another host (remoteWords), which rsync reads there, so no local-path rule (a drive,
 * an alternate data stream, the place a restricted agent writes in, a delete) judges it; the callback
 * refuses it as remote, or restricted mode asks. What a remote source copies HERE is still judged: it
 * lands under the target as remotePath's last name (writes.ts). `words` are the whole command, program
 * first, and `sources` their glob sources where the walk gave them (a word without one is read as its
 * text, so a brace in it counts as one bash may rewrite). Every check that judges command words as
 * paths goes through it (test/authority/remote-word-sites.test.ts).
 */
export function localPathWords(words: readonly string[], sources: readonly (string | undefined)[] = []): (word: string) => boolean {
  const remote = remoteWords(words[0] ?? "", words.slice(1).map((text, k) => ({ text, source: sources[k + 1] ?? textSource(text) })));
  return (word) => !remote.has(word);
}
