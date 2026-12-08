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

export type Eol = "\r\n" | "\n" | "\r";

/** The text with every line ending turned into LF. */
export function toLf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** The text's lines, whatever their ending. */
export function splitLines(text: string): string[] {
  return text.split(LINE_BREAK);
}

/** The ending of the text's first line; LF when it has none. */
export function eolOf(text: string): Eol {
  return (/\r\n|\r|\n/.exec(text)?.[0] as Eol | undefined) ?? "\n";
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
 * Edit a text file in LF and write it back with its own line ending. `edit` gets LF text and
 * returns LF text; nothing is written when it returns the text unchanged. A missing file starts
 * from `missing` when given (and is written with LF), otherwise the read throws. Returns whether it wrote.
 */
export function rewriteText(file: string, edit: (lfText: string) => string, o: { missing?: string } = {}): boolean {
  const raw = o.missing !== undefined && !existsSync(file) ? o.missing : readFileSync(file, "utf8");
  const before = toLf(raw);
  const after = edit(before);
  if (after === before) return false;
  writeFileSync(file, withEol(after, eolOf(raw)));
  return true;
}
