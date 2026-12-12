// Closing quotes, brackets and backticks that may follow a sentence's own mark.
const CLOSERS = `["'”’)\\]\`]*`;

/**
 * DISPLAY ONLY: ends an owner-facing sentence built from AGENT text with exactly one mark (#543).
 * Agent text usually ends with its own full stop, so gluing a fixed `?` or `.` after it gave
 * "Nothing else.?" and "one script..". This rewrites the end of the text, so it is never used on
 * the owner's own words or on anything a model reads: use appendStop() there (a guard in
 * test/text/sentence.test.ts holds model-input builders to that).
 *
 * The text's own closing mark (`.` `?` `!` `…` `...` `:` `;` `,` and fullwidth `。` `？` `！`), even
 * when a closing quote, bracket or backtick follows it, gives way to `mark`, along with any space
 * before it. Asking for `.` keeps a `?`/`!` run the text already ends with, so a question stays one.
 */
export function sentence(text: string, mark: "." | "?" = "."): string {
  const m = new RegExp(`^([\\s\\S]*?)(\\.{3}|[.?!…:;,。？！]*)(${CLOSERS})\\s*$`).exec(text)!;
  const [, body, own, closers] = m as unknown as [string, string, string, string];
  const kept = (mark === "." && /[?!？！]+$/.exec(own)?.[0]) || mark;
  return `${own ? body.trimEnd() : body}${closers}${kept}`;
}

/**
 * VERBATIM-SAFE: ends a sentence that quotes the owner's own words, or text a model reads, without
 * altering a character of it (#543 review). A `.` is added only when the text (after closing
 * quotes and brackets) does not already end in `.` `?` `!` `…` or a fullwidth mark. Multi-line text,
 * or text ending in a code span or fence, gets no mark: it is followed by a line break instead, so
 * what comes next starts on its own line and a fence still closes. Only trailing whitespace is
 * dropped.
 */
export function appendStop(text: string): string {
  const t = text.trimEnd();
  if (t.includes("\n") || t.endsWith("`")) return `${t}\n`;
  return new RegExp(`[.?!…。？！]${CLOSERS}$`).test(t) ? t : `${t}.`;
}
