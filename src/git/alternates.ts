import path from "node:path";
import { readRegularFile } from "../fs/regular-file.js";
import { LINE_BREAK } from "../text/lines.js";

/** The files through which git borrows objects from another repository, relative to a git folder. */
export const ALTERNATES_FILES = ["objects/info/alternates", "objects/info/http-alternates"] as const;

/** The most an alternates file is read: git's own name a few folders, one per line. */
const ALTERNATES_MAX = 64 * 1024;

/**
 * Why the alternates file `file` makes the repository borrow objects from elsewhere, or undefined
 * when it borrows nothing (#537). The one judge of an alternates or http-alternates file, for every
 * place Orchid reads a repository an agent could have written (cloneProblem, historyCopy):
 *
 * - absent: borrows nothing;
 * - a regular file whose content is empty or only whitespace: borrows nothing. Claude Code's
 *   sandbox leaves an empty one as the mount point of a path it protects, in every clone a
 *   sandboxed process runs in, so its existence alone is no sign of anything;
 * - anything else is refused: a path in it, a link (even to an empty file), a FIFO, a folder, a
 *   device, a file too large or one that can't be read.
 *
 * Read once, through the no-follow, non-blocking regular-file reader: what is judged is what was
 * read, with no gap between a check and the read for a link or FIFO to be swapped in.
 */
export function alternatesProblem(file: string): string | undefined {
  let text: string;
  try {
    text = readRegularFile(file, ALTERNATES_MAX, { noFollow: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return `${file} is not an empty regular file (${(err as Error).message.split(LINE_BREAK)[0]}), so git could borrow objects through it`;
  }
  return text.trim() === "" ? undefined : `${file} borrows objects from elsewhere`;
}

/** The first alternates problem of the git folder `gitdir`, or undefined when it borrows nothing. */
export function gitDirAlternatesProblem(gitdir: string): string | undefined {
  for (const f of ALTERNATES_FILES) {
    const problem = alternatesProblem(path.join(gitdir, f));
    if (problem) return problem;
  }
  return undefined;
}
