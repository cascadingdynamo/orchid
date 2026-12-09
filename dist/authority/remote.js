import { commandName } from "../shell/command-name.js";
import { mayHave, readings } from "../shell/options.js";
/**
 * Words that name ANOTHER HOST, not a file here (#226 round 9; one reading for both checkers since
 * round 20, #317 class 4). GNU tar reads an archive named `host:file` (a colon before any slash) on
 * that host, through rsh; rsync copies to or from another host for `host:path`, `host::module` or
 * `rsync://`, and starts ssh or a socket for it. The callback never allows either (it starts another
 * program; restricted mode asks the owner).
 *
 * The hook (bash.ts) judges what a command writes HERE, so it leaves these words to the callback
 * (remoteWords) rather than judge them as paths. Before, it judged them as paths, and the answer
 * depended on the host: on Linux and macOS `host:o.tar` was a file of that name and passed, on Windows
 * a `:` in a file name is an alternate data stream and it was refused, for that reason, so the owner
 * was told the wrong thing and restricted mode could not ask.
 *
 * A word with a drive letter first (`C:\x`, `C:/x`, `C:x`) is no such word for the hook: on Windows it
 * is a path, and is judged as one on every host. Nor is tar's archive with --force-local, which makes
 * `host:file` a local file.
 */
const REMOTE = /^[^/]*:/;
const DRIVE = /^[A-Za-z]:/;
/** Why a tar option value names another host (`-f host:file`), or undefined. */
export const tarRemote = (could, value) => (could.includes("-f") || could.includes("--file")) && value !== undefined && REMOTE.test(value)
    ? `the tar archive "${value}" (GNU tar reads an archive named host:file on that host, through rsh: write it as ./${value})`
    : undefined;
/** Why an rsync operand names another host, or undefined. */
export const rsyncRemote = (operand) => REMOTE.test(operand) ? `the rsync path "${operand}" (rsync copies to or from another host for host:path, and starts ssh for it: copy between folders here)` : undefined;
/** The programs whose words may name another host, by how: tar's -f value, or rsync's operands. */
const HOW = { tar: "archive", gtar: "archive", rsync: "operand" };
/**
 * The words of a command that name another host in some reading of them (both where options may
 * stand), as written: for the hook, which leaves them to the callback. A word that is an option's
 * value in any reading (`rsync a --backup-dir host:x b`: popt reads it as the folder for backups, here)
 * stays a path the hook judges. A drive-letter word is never one.
 */
export function remoteWords(name, args) {
    const program = commandName(name);
    const how = Object.hasOwn(HOW, program) ? HOW[program] : undefined;
    const out = new Set();
    if (how === undefined || (how === "archive" && mayHave(program, args, ["--force-local"])))
        return out;
    const all = readings(program, args);
    const values = new Set(all.flatMap((read) => read.options.flatMap((o) => (o.value === undefined ? [] : [o.value, o.value.replace(/^=/, "")]))));
    for (const read of all) {
        if (how === "archive") {
            for (const o of read.options) {
                // popt-style `-f=x` and the plain value both (as the callback reads them).
                for (const value of o.value?.startsWith("=") ? [o.value, o.value.slice(1)] : [o.value]) {
                    if (value !== undefined && !DRIVE.test(value) && tarRemote(o.could, value))
                        out.add(value);
                }
            }
        }
        else
            for (const operand of read.operands)
                if (!DRIVE.test(operand) && !values.has(operand) && rsyncRemote(operand))
                    out.add(operand);
    }
    return out;
}
