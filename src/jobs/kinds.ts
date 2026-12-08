import type { OrchidConfig } from "../config.js";

/** Where sh ends one command and starts the next: `&&`, `||`, `;`, `|`, `&` and a newline (LF only, as sh reads it). */
const SHELL_COMMAND_END = /&&|\|\||[;|&\n]/;

/**
 * If `command` is a test, build or check that should go through `orchid run`, return its
 * kind. Commands already wrapped in `orchid run` (or the configured Orchid command) are not.
 */
export function unwrappedKind(command: string, config: Pick<OrchidConfig, "jobKinds" | "hookCommand">): string | undefined {
  const whole = command.trim();
  if (whole.startsWith("orchid ") || whole.startsWith(`${config.hookCommand} `)) return undefined;
  // Each part of a compound command counts: `cd app && npm run check:fast` runs the checks too
  // (a large project's setup: only the first word was looked at). Quoted text is left out of the split.
  const unquoted = whole.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => q.replace(/[;&|]/g, " "));
  const parts = unquoted.split(SHELL_COMMAND_END).map((p) => p.trim()).filter(Boolean);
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

export function wrapAdvice(command: string, kind: string, hookCommand: string, taskId?: string): string {
  return `Orchid: tests and builds go through the machine-wide queue so they count as evidence. Run it as: ` +
    `\`${hookCommand} run ${kind}${taskId ? ` --task ${taskId}` : " --task <id>"} -- ${command.trim()}\` (start it in the background).`;
}
