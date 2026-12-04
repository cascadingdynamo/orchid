import type { OrchidConfig } from "../config.js";

/**
 * If `command` is a test, build or check that should go through `orchid run`, return its
 * kind. Commands already wrapped in `orchid run` (or the configured Orchid command) are not.
 */
export function unwrappedKind(command: string, config: Pick<OrchidConfig, "jobKinds" | "hookCommand">): string | undefined {
  // Skip leading VAR=value assignments, as in `CI=1 npm test`.
  const cmd = command.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "");
  if (cmd.startsWith("orchid ") || cmd.startsWith(`${config.hookCommand} `)) return undefined;
  for (const [kind, def] of Object.entries(config.jobKinds)) {
    if (def.patterns.some((p) => cmd === p || cmd.startsWith(p + " "))) return kind;
  }
  return undefined;
}

export function wrapAdvice(command: string, kind: string, hookCommand: string, taskId?: string): string {
  return `Orchid: tests and builds go through the machine-wide queue so they count as evidence. Run it as: ` +
    `\`${hookCommand} run ${kind}${taskId ? ` --task ${taskId}` : " --task <id>"} -- ${command.trim()}\` (start it in the background).`;
}
