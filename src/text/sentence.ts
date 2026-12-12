/**
 * Ends a sentence built from agent or owner text with exactly one mark (#543). Text from agents
 * usually ends with its own full stop, so gluing a fixed `?` or `.` after it gave "Nothing else.?"
 * and "one script..". Every owner-facing sentence that puts such text right before its closing mark
 * goes through here; a guard (test/text/sentence.test.ts) keeps builders from gluing marks on.
 *
 * The text's own closing mark (`.`, `?`, `!`, `…`, `...`, `:`, `;`, `,`), even when a closing quote,
 * bracket or backtick follows it, gives way to `mark`. Asking for `.` keeps a `?` or `!` the text
 * already ends with, so an agent's question stays a question.
 */
export function sentence(text: string, mark: "." | "?" = "."): string {
  const m = /^([\s\S]*?)(\.{3}|[.?!…:;,]*)(["'”’)\]`]*)\s*$/.exec(text)!;
  const [, body, own, closers] = m as unknown as [string, string, string, string];
  const kept = mark === "." && /[?!]$/.test(own) ? own.slice(-1) : mark;
  return `${body}${closers}${kept}`;
}
