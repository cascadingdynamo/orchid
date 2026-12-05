import { gateMode, type OrchidConfig } from "../config.js";
import { unwrappedKind, wrapAdvice } from "../jobs/kinds.js";

/**
 * Orchid's own permission policy for supervised sessions. Claude Code ignores a
 * project's permission rules until the folder is trusted interactively, and an
 * SDK session cannot show a prompt, so the supervisor answers permission requests
 * itself through the SDK's `canUseTool` callback.
 */

export type PermissionDecision = { allow: true } | { allow: false; reason: string };

/** Tools that read or plan and never need asking. */
const ALWAYS = new Set(["Read", "Glob", "Grep", "LS", "TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "WebSearch", "WebFetch"]);
/**
 * Skills and the tools that find tools. A skill's instructions come from the project, the user or
 * a plugin they enabled, and what the skill then does is checked call by call like anything else.
 */
const SKILL_TOOLS = new Set(["Skill", "SlashCommand", "ToolSearch", "ListMcpResourcesTool", "ReadMcpResourceTool"]);
const EDIT = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Characters that chain, redirect or substitute commands. */
const SHELL_META = /[;&|`$<>\n]/;

/** True when the command is exactly one of the allowed programs, with any arguments. */
export function bashAllowed(command: string, prefixes: string[]): boolean {
  const cmd = command.trim();
  // Quoted text is an argument, not shell syntax: '...' always, "..." unless it expands something.
  const unquoted = cmd.replace(/'[^']*'/g, "''").replace(/"[^"$`\\]*"/g, '""');
  if (!cmd || SHELL_META.test(unquoted)) return false;
  return prefixes.some((p) => cmd === p || cmd.startsWith(p + " "));
}

export function decidePermission(
  tool: string,
  input: Record<string, unknown>,
  context: { agentId?: string; skill?: string },
  config: OrchidConfig,
): PermissionDecision {
  const worker = Boolean(context.agentId);
  if (ALWAYS.has(tool) || SKILL_TOOLS.has(tool)) return { allow: true };

  // Edits: the PreToolUse hook already keeps the orchestrator out of source files.
  if (EDIT.has(tool)) return { allow: true };

  // Only the orchestrator spawns workers; the PreToolUse hook checks the ledger entry.
  if (tool === "Agent" || tool === "Task") {
    return worker ? { allow: false, reason: "Workers do not spawn their own subagents." } : { allow: true };
  }

  if (tool === "Bash") {
    const command = String(input.command ?? "");
    // Same rule as the PreToolUse hook, in case the project's hooks are not installed.
    const kind = gateMode(config, "unwrapped_run") === "block" ? unwrappedKind(command, config) : undefined;
    if (kind) return { allow: false, reason: wrapAdvice(command, kind, config.hookCommand) };
    const prefixes = [config.hookCommand, "orchid", ...(worker ? config.workerBash : config.orchestratorBash), ...(context.skill ? (config.skillBash ?? []) : [])];
    if (bashAllowed(command, prefixes)) return { allow: true };
    return {
      allow: false,
      reason:
        `Orchid denied this command for the ${worker ? "worker" : "orchestrator"}: \`${command.slice(0, 200)}\`. ` +
        "Run one plain command at a time (no pipes, chaining or redirects). Allowed programs: " +
        `${[...new Set(prefixes)].join(", ")}. The human can add more in orchid.config.json (${context.skill ? "skillBash, for the commands skills run, or " : ""}${worker ? "workerBash" : "orchestratorBash"}).` +
        // Round 4: a note with `code` in double quotes. Bash runs backticks there, so it is not a false positive.
        (/"[^"]*`[^"]*"/.test(command) ? " Backticks inside double quotes run as a command in bash: put text that holds backticks in single quotes." : ""),
    };
  }

  return {
    allow: false,
    reason: `Orchid does not allow the ${tool} tool in supervised sessions. The human can allow it with allowedTools in orchid.config.json.`,
  };
}
