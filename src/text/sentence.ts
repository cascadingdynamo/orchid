// Closing quotes, brackets and backticks that may follow a sentence's own mark.
const CLOSERS = `["'”’)\\]\`]*`;

/**
 * DISPLAY ONLY: ends an owner-facing sentence built from AGENT text with exactly one mark (#543).
 * Agent text usually ends with its own full stop, so gluing a fixed `?` or `.` after it gave
 * "Nothing else.?" and "one script..". This rewrites the end of the text, so it is never used on
 * the owner's own words or on anything a model reads: those stay verbatim (a guard in
 * test/text/sentence.test.ts keeps model-input builders from importing this module).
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
