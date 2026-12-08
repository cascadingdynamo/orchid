import { quote } from "../sandbox/sandbox.js";

/**
 * One shell word on one line, for a command shown to someone to copy: `quote`, unless the text holds
 * a control character (a newline, say), which single quotes would carry onto a second line; then
 * bash's $'...' form, with the character escaped.
 */
export function quoteLine(s: string): string {
  if (!/[\x00-\x1f\x7f]/.test(s)) return quote(s);
  const esc: Record<string, string> = { "\\": "\\\\", "'": "\\'", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
  return `$'${s.replace(/[\\'\x00-\x1f\x7f]/g, (c) => esc[c] ?? `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)}'`;
}

/** Markdown inline code for any text: a backtick fence longer than any backtick run inside it. */
export function codeSpan(s: string): string {
  const longest = Math.max(0, ...(s.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(longest + 1);
  const pad = s.startsWith("`") || s.endsWith("`") ? " " : "";
  return `${fence}${pad}${s}${pad}${fence}`;
}
