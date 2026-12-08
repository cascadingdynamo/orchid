import { existsSync, readFileSync, writeFileSync } from "node:fs";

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
 * A line break as git reads one: LF, with a CR right before it dropped. Git splits its config,
 * `.gitignore` and its own output this way, and a lone CR stays inside the line. Text Orchid reads
 * to mirror what git does must split with this, or Orchid and git see different lines (a lone CR
 * that Orchid takes for a break hides a key from Orchid that git still runs).
 */
export const GIT_LINE = /\r?\n/;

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

/** A project's text file, with LF line endings whatever the checkout used. */
export function readText(file: string): string {
  return toLf(readFileSync(file, "utf8"));
}

/**
 * Edit a text file in LF and write it back with its own line ending (eolOf). `edit` gets LF text
 * (a lone CR inside a line of an LF or CRLF file is kept as it is) and returns LF text; nothing is written when it returns the text unchanged. A missing file starts
 * from `missing` when given (and is written with LF), otherwise the read throws. Returns whether it wrote.
 */
export function rewriteText(file: string, edit: (lfText: string) => string, o: { missing?: string } = {}): boolean {
  const raw = o.missing !== undefined && !existsSync(file) ? o.missing : readFileSync(file, "utf8");
  const eol = eolOf(raw);
  const before = lfFor(raw, eol);
  const after = edit(before);
  if (after === before) return false;
  writeFileSync(file, withEol(after, eol));
  return true;
}
