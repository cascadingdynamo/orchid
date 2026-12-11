import { existsSync, writeFileSync } from "node:fs";
import { PROJECT_FILE_MAX, readRegularFile } from "../fs/regular-file.js";

/**
 * Line endings in users' projects (#165). Git for Windows checks files out with CRLF by default
 * (`core.autocrlf=true`), and an old editor may leave a lone CR, so every parser of project text
 * reads through here: `readText` hands parsers LF-only text, `LINE_BREAK` splits any text into lines
 * whatever its ending, and `rewriteText` edits a file in LF but writes it back with the ending it
 * had, so regenerating a section never rewrites every line of a CRLF file.
 */

/** Any line ending: CRLF, LF or a lone CR. Split with `text.split(LINE_BREAK)`, never `"\n"`. */
export const LINE_BREAK = /\r\n|\r|\n/;

/**
 * A line break in a file in git's format that people edit (`.gitignore`, `.git/info/exclude`): LF,
 * with a CR right before it dropped, as git drops it when it reads those files, while a lone CR stays
 * inside the line. Such a file may have been saved with CRLF. Only for those files: git's own output
 * splits with GIT_OUTPUT, and a guard (test/text/lines.test.ts) keeps this to the files listed there.
 */
export const GIT_LINE = /\r?\n/;

/**
 * A line break in what git prints (its stdout and stderr, and files git writes for itself such as
 * FETCH_HEAD): exactly LF. Git ends its lines with LF on every OS, and prints some paths and values
 * raw (`rev-parse --show-toplevel`, `config --get-all`, `remote get-url`), so a CR there is data: a
 * folder named "x\r" must not read as "x" (#317, class 5). Where git offers `-z`/`--null` for paths
 * or values, split at NUL instead, which also keeps an LF inside a path.
 */
export const GIT_OUTPUT = "\n";

/**
 * The file's lines in a line git printed of it, split with GIT_OUTPUT (a diff's `+` or `-` line),
 * as LINE_BREAK reads the file, so `orchid check` and the edit hook's checks see the same lines
 * (#165, #341): a CR at its end is the file's own CRLF ending, dropped, and a lone CR inside (an
 * old Mac file, which git prints as one line) breaks it, as it does for the hook. Git's own text
 * around it (diff headers, paths) stays GIT_OUTPUT's, CR and all.
 */
export function fileLines(line: string): string[] {
  return (line.endsWith("\r") ? line.slice(0, -1) : line).split(LINE_BREAK);
}

export type Eol = "\r\n" | "\n" | "\r";

/** A blank line between paragraphs, whatever the line ending. */
export const PARAGRAPH_BREAK = /(?:\r\n|\r|\n)\s*(?:\r\n|\r|\n)/;

/** The text with every line ending turned into LF. */
export function toLf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** The text's lines, whatever their ending. */
export function splitLines(text: string): string[] {
  return text.split(LINE_BREAK);
}

/**
 * The ending to write the text back with: CRLF when it has any CRLF, else LF when it has any LF,
 * and a lone CR only when it has no LF at all (an old Mac file). LF when it has no ending.
 */
export function eolOf(text: string): Eol {
  if (text.includes("\r\n")) return "\r\n";
  if (text.includes("\n")) return "\n";
  return text.includes("\r") ? "\r" : "\n";
}

/**
 * The text in LF, for rewriting with `eol`: only that file's own breaks become LF. In a file with LF
 * in it, a lone CR is not a break (git and most tools read it as part of the line), so it stays,
 * and writing back never splits a line at it.
 */
function lfFor(raw: string, eol: Eol): string {
  return eol === "\r" ? raw.replace(/\r/g, "\n") : raw.replace(/\r\n/g, "\n");
}

/** LF text with its line endings turned into `eol`. */
export function withEol(lfText: string, eol: Eol): string {
  return eol === "\n" ? lfText : lfText.replace(/\n/g, eol);
}

/**
 * A project's text file, with LF line endings whatever the checkout used. Only a regular file is
 * read (readRegularFile, #514): an agent or the owner can put a named pipe or a folder at any
 * project path, and either throws at once instead of blocking Orchid or reading nothing useful.
 */
export function readText(file: string): string {
  return toLf(readRegularFile(file, PROJECT_FILE_MAX));
}

/**
 * Edit a text file in LF and write it back with its own line ending (eolOf). `edit` gets LF text
 * (a lone CR inside a line of an LF or CRLF file is kept as it is) and returns LF text; nothing is written when it returns the text unchanged. A missing file starts
 * from `missing` when given (and is written with LF), otherwise the read throws, as it does for a
 * name that is not a regular file (a folder, a named pipe). Returns whether it wrote.
 */
export function rewriteText(file: string, edit: (lfText: string) => string, o: { missing?: string } = {}): boolean {
  // Never waits on a named pipe an agent put at the name: the daemon's own passes rewrite
  // ROADMAP.md, and a blocked read would stop them for good (#506 review).
  const raw = o.missing !== undefined && !existsSync(file) ? o.missing : readRegularFile(file, PROJECT_FILE_MAX);
  const eol = eolOf(raw);
  const before = lfFor(raw, eol);
  const after = edit(before);
  if (after === before) return false;
  writeFileSync(file, withEol(after, eol));
  return true;
}
