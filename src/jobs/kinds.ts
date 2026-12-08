import type { OrchidConfig } from "../config.js";

/**
 * `command` with the shell's control characters inside quotes, escaped, or in a redirection (`2>&1`)
 * blanked out: there they are no operator, as in `npm test -- --grep 'a|b'`. Backticks and `$(`
 * are left, since double quotes do not stop them. An ANSI-C quote (`$'a\'b'`) is read with its
 * escapes, and an unquoted `#` at the start of a word begins a comment, dropped up to its line's
 * end: the shell runs neither, so a quote inside a comment opens nothing (#250).
 */
function maskQuoted(command: string): string {
  return command.replace(/\$'(?:[^'\\]|\\.)*'|'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[<>]&|>\||(?<=^|[\s;&|()])#[^\n]*/g, (q) =>
    q.startsWith("#") ? "" : q.replace(/[;&|()\n]/g, " "));
}

/** The simple commands a shell line runs, split at its unquoted `&&`, `||`, `;`, `|`, `&` and newlines. */
export function shellParts(command: string): string[] {
  return maskQuoted(command).split(/&&|\|\||[;|&\n]/).map((p) => p.trim()).filter(Boolean);
}

/**
 * True when `text` makes the shell do more than run one command with these arguments: an unquoted
 * control operator, a subshell, a command substitution (backticks and `$(`, even quoted), or an
 * ANSI-C quote (`$'`, whose escapes other shells read differently, so it is never trusted).
 * `npm test || true` always exits 0, so it is not a run of `npm test` (#250).
 */
export function hasShellControl(text: string): boolean {
  return /[;&|()\n]/.test(maskQuoted(text)) || /`|\$\(|\$'/.test(text);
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
  for (const raw of shellParts(whole)) {
    // Skip leading VAR=value assignments, as in `CI=1 npm test`, and a subshell's parenthesis.
    const cmd = raw.replace(/^\(+\s*/, "").replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "").replace(/\)+$/, "").trim();
    if (cmd.startsWith("orchid ") || cmd.startsWith(`${config.hookCommand} `)) return undefined;
    for (const [kind, def] of Object.entries(config.jobKinds)) {
      if (def.patterns.some((p) => cmd === p || cmd.startsWith(p + " "))) return kind;
    }
  }
  return undefined;
}

export function wrapAdvice(command: string, kind: string, hookCommand: string, taskId?: string): string {
  return `Orchid: tests and builds go through the machine-wide queue so they count as evidence. Run it as: ` +
    `\`${hookCommand} run ${kind}${taskId ? ` --task ${taskId}` : " --task <id>"} -- ${command.trim()}\` (start it in the background).`;
}
