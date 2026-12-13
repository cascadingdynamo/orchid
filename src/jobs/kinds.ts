import type { OrchidConfig } from "../config.js";
import { LINE_BREAK } from "../text/lines.js";

/** A quote, an escape, or a redirection's `&` or `|`. */
const QUOTED = String.raw`\$'(?:[^'\\]|\\.)*'|'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[<>]&|>\|`;
/** Those, or an unquoted `#` that starts a word (after a blank or an operator), up to its line's end. */
const WORDS = { drop: new RegExp(`${QUOTED}|(?<=^|[ \\t\\n;&|()<>])#[^\\n]*`, "g"), keep: new RegExp(QUOTED, "g") };

/**
 * `command` with the shell's control characters inside quotes, escaped, or in a redirection (`2>&1`)
 * blanked out: there they are no operator, as in `npm test -- 'a|b'`. Backticks and `$(` are left,
 * since double quotes do not stop them. An ANSI-C quote (`$'a\'b'`) is read with its escapes. With
 * `comments` "drop", an unquoted `#` at the start of a word begins a comment, dropped up to its
 * line's end, so a quote inside it opens nothing; with "keep", `#` is an ordinary character. Which
 * reading the shell takes turns on escapes, blanks and expansions this does not follow
 * (`x\ #; b`, `${x:-a #}; b` run `b`), so callers that must not miss a command use both (#250).
 */
function maskQuoted(command: string, comments: "drop" | "keep" = "drop"): string {
  return command.replace(WORDS[comments], (q) => (q.startsWith("#") ? "" : q.replace(/[;&|()\n]/g, " ")));
}

/** True when `command` holds an unquoted `#` at the start of a word: what may begin a comment. */
function hasComment(command: string): boolean {
  return [...command.matchAll(WORDS.drop)].some((m) => m[0].startsWith("#"));
}

/** The shell's separators: `&&`, `||`, `;`, `|`, `&` and any line break. */
const SHELL_SEPARATOR = new RegExp(`&&|\\|\\||[;|&]|${LINE_BREAK.source}`);
const split = (masked: string) => masked.split(SHELL_SEPARATOR).map((p) => p.trim()).filter(Boolean);

/** The simple commands a shell line runs, split at its unquoted `&&`, `||`, `;`, `|`, `&` and newlines, comments dropped. */
export function shellParts(command: string): string[] {
  return split(maskQuoted(command));
}

/**
 * True when `text` makes the shell do more than run one command with these arguments: an unquoted
 * control operator, a subshell, a command substitution (backticks and `$(`, even quoted), an
 * ANSI-C quote (`$'`, whose escapes other shells read differently), a parameter expansion (`${`,
 * whose word may hold a `#` or a quote the shell reads its own way), or an unquoted comment (the
 * shell may not read it as one: `x\ #; evil` runs `evil`). Each is never trusted.
 * `npm test || true` always exits 0, so it is not a run of `npm test` (#250).
 */
export function hasShellControl(text: string): boolean {
  return /[;&|()\n]/.test(maskQuoted(text)) || /`|\$\(|\$'|\$\{/.test(text) || hasComment(text);
}

/**
 * If `command` is a test, build or check that should go through `orchid run`, return its
 * kind. Commands already wrapped in `orchid run` (or the configured Orchid command) are not.
 */
export function unwrappedKind(command: string, config: Pick<OrchidConfig, "jobKinds" | "hookCommand">): string | undefined {
  const whole = command.trim();
  if (whole.startsWith("orchid ") || whole.startsWith(`${config.hookCommand} `)) return undefined;
  // Each part of a compound command counts: `cd app && npm run check:fast` runs the checks too
  // (a large project's setup: only the first word was looked at).
  // A `#` the shell may not read as a comment hides nothing: the parts are read both ways (#250).
  const parts = hasComment(whole) ? [...shellParts(whole), ...split(maskQuoted(whole, "keep"))] : shellParts(whole);
  for (const raw of parts) {
    // Skip leading VAR=value assignments, as in `CI=1 npm test`, and a subshell's parenthesis.
    const cmd = raw.replace(/^\(+\s*/, "").replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "").replace(/\)+$/, "").trim();
    if (cmd.startsWith("orchid ") || cmd.startsWith(`${config.hookCommand} `)) return undefined;
    for (const [kind, def] of Object.entries(config.jobKinds)) {
      if (def.patterns.some((p) => cmd === p || cmd.startsWith(p + " "))) return kind;
    }
  }
  return undefined;
}

/**
 * How an agent runs a test, build or check so it counts: the one wording for the worker, reviewer,
 * verifier and blind-reviewer briefs and the unwrapped_run advice (#636). `task` null: no --task.
 */
export function wrappedRun(hookCommand: string, kind = "<kind>", task: string | null = "<id>", command = "<command>"): string {
  return `${hookCommand} run ${kind}${task ? ` --task ${task}` : ""} -- ${command}`;
}

/**
 * The advice for a bare test or build. `task`: the caller's task; null for an agent with no task (a
 * blind reviewer: its brief says no --task, and it has no id to put there); undefined when the caller
 * is not known, which keeps the `--task <id>` placeholder.
 */
export function wrapAdvice(command: string, kind: string, hookCommand: string, task: string | null | undefined): string {
  return `Orchid: tests and builds go through the machine-wide queue so they count as evidence. Run it as: ` +
    `\`${wrappedRun(hookCommand, kind, task === undefined ? "<id>" : task, command.trim())}\` (start it in the background).`;
}
