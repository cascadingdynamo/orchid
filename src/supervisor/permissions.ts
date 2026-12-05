import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { editProblem, shellAuthorityProblem } from "../authority/index.js";
import { gateMode, type OrchidConfig } from "../config.js";
import { baseOf, remoteOf } from "../streams/landed.js";
import { unwrappedKind, wrapAdvice } from "../jobs/kinds.js";
import { READ_ONLY_NAMES, readOnlyProblem } from "./readonly.js";
import { parseShell, type Command, type Redirect } from "../shell/shell.js";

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

/** Where a Bash command runs and what it may use. */
export interface BashScope {
  /** Programs allowed with any arguments: Orchid, and the configured list for the role. */
  prefixes: string[];
  /** The worker's worktree: output redirects may write inside it, nowhere else. */
  worktree?: string;
  /** Where the command starts, when known; relative redirect targets need it. */
  cwd?: string;
  /** The main checkout: with it, the protected paths and who-is-calling hold for the shell too (src/authority/bash.ts). */
  root?: string;
  /** The base branch and its remote, which the orchestrator may fast-forward the main checkout to. */
  base?: string;
  remote?: string;
}

export type BashVerdict = { ok: true } | { ok: false; problem: string };

/** What to use instead of a program that is not allowed. */
const INSTEAD: [string[], string][] = [
  [["gh", "glab", "tea", "hub"], "Agents do not run the forge CLI: read an issue with `orchid issues show <n>`, a pull request with `orchid pr show <n>`, and open one with `orchid stream pr <stream>`."],
  [["curl", "wget", "ssh", "scp", "rsync", "nc", "ncat", "telnet", "ftp"], "Network tools are not allowed: fetch a page with the WebFetch tool."],
  [["rm", "rmdir", "unlink", "shred"], 'Orchid deletes nothing: ask to move files away with `orchid archive <paths> --reason "..."`.'],
  [["mkdir", "touch", "cp", "mv", "tee", "ln", "chmod", "chown", "install", "truncate", "dd"], "Create and change files with the Write and Edit tools, inside your worktree."],
  [["awk", "gawk", "mawk", "perl", "xargs", "parallel"], "It can run commands or write files: filter with grep, cut, sed -n, sort and uniq instead."],
  [["for", "while", "until", "if", "case", "select", "function", "{", "}", "do", "done", "then", "fi", "!"], "Shell loops and conditionals are not allowed: run one command per step."],
  [["sh", "bash", "zsh", "dash", "ksh", "fish", "eval", "exec", "source", ".", "env", "sudo", "doas", "nohup", "timeout", "nice", "command", "builtin"], "Run the command itself, not through a shell or a wrapper."],
];

const instead = (name: string) => INSTEAD.find(([names]) => names.includes(name))?.[1];

const PARSE_PROBLEM = {
  expansion: (d: string, worker: boolean) =>
    d === "a backtick"
      ? "Backticks run as a command in bash, also inside double quotes: put text that holds backticks in single quotes."
      : `It expands \`${d}\` ($VAR, $( ) or $'...'), which Orchid cannot check before it runs. Put literal text in single quotes` +
        (worker ? "; for a script, write it to a file in your worktree with the Write tool and run that file." : "."),
  subshell: (d: string) => `\`${d}\` starts a subshell or process substitution. Run the commands one after another with &&.`,
  group: () => "`{ ...; }` groups are not allowed. Run the commands one after another with &&.",
  background: () => "A lone & runs it in the background: use the Bash tool's run_in_background option instead.",
  syntax: (d: string) => `Orchid could not read it (${d}). Write it as plain commands joined by &&.`,
};

const startsWith = (words: string[], prefix: string) => {
  const p = prefix.trim().split(/\s+/);
  return p.length <= words.length && p.every((w, i) => words[i] === w);
};

/** A path a redirect writes to, resolved, or undefined when Orchid cannot tell where it is. */
function resolveTarget(target: string, cwd: string | undefined): string | undefined {
  if (/[*?[\]{}$`]/.test(target)) return undefined;
  const t = target === "~" || target.startsWith("~/") ? path.join(homedir(), target.slice(1)) : target;
  if (path.isAbsolute(t)) return path.resolve(t);
  return cwd ? path.resolve(cwd, t) : undefined;
}

/** Whether a write to `file` stays in the worktree (not its .git), following symlinks in the parts that exist. */
function writesInside(worktree: string, file: string): boolean {
  let root: string;
  let real: string;
  try {
    root = realpathSync(worktree);
    // The nearest part that exists decides (a new file, or one in a folder `mkdir -p` makes first).
    let dir = path.resolve(file);
    const rest: string[] = [];
    while (!existsSync(dir) && path.dirname(dir) !== dir) {
      rest.unshift(path.basename(dir));
      dir = path.dirname(dir);
    }
    real = path.join(realpathSync(dir), ...rest);
  } catch {
    return false;
  }
  const rel = path.relative(root, real);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== ".git";
}

const WRITES = new Set<Redirect["op"]>([">", ">>", ">|", "&>", "&>>"]);
const DEVICES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

function redirectProblem(r: Redirect, scope: BashScope, cwd: string | undefined): string | undefined {
  const target = r.target.text;
  if (!WRITES.has(r.op) || DEVICES.has(target)) return undefined;
  const file = resolveTarget(target, cwd);
  if (scope.worktree && file && writesInside(scope.worktree, file)) return undefined;
  return scope.worktree
    ? `\`${r.op} ${target}\` writes ${file ? "outside your worktree" : "where Orchid cannot tell (use an absolute path, or cd into your worktree first)"}. Write files inside ${scope.worktree}, or drop the redirect and read the output.`
    : `\`${r.op} ${target}\` writes a file. Drop the redirect and read the output, or write the file with the Write tool.`;
}

function commandProblem(words: string[], piped: boolean, scope: BashScope): string | undefined {
  const name = words[0];
  if (!name) return "A redirect needs a command.";
  if (/^[A-Za-z_]\w*=/.test(name)) return `\`${name}\` sets a variable for the command: drop it, or ask the human to set it in the environment.`;
  // A program the human allowed runs with any arguments, as before read-only programs existed.
  const configured = scope.prefixes.some((p) => startsWith(words, p));
  if (configured && !piped) return undefined;
  const ro = readOnlyProblem(words);
  if (ro === undefined) return undefined;
  if (configured) return `\`${name}\` would act on what is piped into it, which only read-only programs may (${READ_ONLY_NAMES.slice(0, 6).join(", ")} ...). Run it on its own.`;
  if (ro) return `\`${words.join(" ").slice(0, 80)}\`: ${ro}`;
  return `\`${name}\` is not allowed. ${instead(name) ?? ""}`.trim();
}

/**
 * Whether a Bash command may run: every command in it is an allowed program (any arguments)
 * or a read-only one (safe arguments), joined by &&, || or ;. A pipeline may start with any
 * allowed program but feeds only read-only ones, so no program acts on another's output.
 * `cd` moves where later relative redirects land. Shell Orchid cannot read fails closed.
 */
export function judgeBash(command: string, scope: BashScope, worker = true): BashVerdict {
  const parsed = parseShell(command);
  if (!parsed.ok) return { ok: false, problem: PARSE_PROBLEM.syntax(parsed.error) };
  const s = parsed.script;
  // Anything whose effect is only known when it runs, or that hides commands in a subshell, is refused.
  if (s.expansions.length) return { ok: false, problem: PARSE_PROBLEM.expansion(s.expansions[0]!, worker) };
  if (s.subshells.length) return { ok: false, problem: PARSE_PROBLEM.subshell(s.subshells[0]!) };
  if (s.groups) return { ok: false, problem: PARSE_PROBLEM.group() };
  if (s.background) return { ok: false, problem: PARSE_PROBLEM.background() };
  const authority = scope.root ? shellAuthorityProblem(command, { kind: worker ? "worker" : "orchestrator", root: scope.root, worktree: scope.worktree, cwd: scope.cwd, base: scope.base, remote: scope.remote }) : undefined;
  if (authority) return { ok: false, problem: authority };
  let cwd = scope.cwd;
  for (const pipeline of s.list.pipelines) {
    const commands = pipeline.items as Command[];
    const first = commands[0]!;
    const words = (c: Command) => c.words.map((w) => w.text);
    if (first.words[0]?.text === "cd" && commands.length === 1 && !first.redirects.length) {
      if (first.words.length > 2) return { ok: false, problem: "`cd` takes one directory." };
      const to = first.words[1]?.text;
      cwd = to === undefined ? homedir() : to === "-" ? undefined : resolveTarget(to, cwd);
      continue;
    }
    for (const [k, c] of commands.entries()) {
      if (c.words[0]?.text === "cd") return { ok: false, problem: "`cd` works only on its own, as in `cd <dir> && <command>`." };
      const problem = commandProblem(words(c), k > 0, scope) ?? c.redirects.map((r) => redirectProblem(r, scope, cwd)).find(Boolean);
      if (problem) return { ok: false, problem };
    }
  }
  return { ok: true };
}

/** True when `judgeBash` allows the command. */
export function bashAllowed(command: string, prefixes: string[], scope: Omit<BashScope, "prefixes"> = {}): boolean {
  return judgeBash(command, { ...scope, prefixes }).ok;
}

export function decidePermission(
  tool: string,
  input: Record<string, unknown>,
  context: { agentId?: string; skill?: string; worktree?: string; cwd?: string; root?: string },
  config: OrchidConfig,
): PermissionDecision {
  const worker = Boolean(context.agentId);
  if (ALWAYS.has(tool) || SKILL_TOOLS.has(tool)) return { allow: true };

  // Edits: the protected paths (src/authority) for both roles, also when the hooks are not
  // installed; the PreToolUse hook keeps the orchestrator out of source files besides.
  if (EDIT.has(tool)) {
    const problem = context.root ? editProblem({ kind: worker ? "worker" : "orchestrator", tool, input, root: context.root, worktree: worker ? context.worktree : undefined }) : undefined;
    return problem ? { allow: false, reason: `Orchid denied this edit: ${problem}` } : { allow: true };
  }

  // Only the orchestrator spawns workers; the PreToolUse hook checks the ledger entry.
  if (tool === "Agent" || tool === "Task") {
    return worker ? { allow: false, reason: "Workers do not spawn their own subagents." } : { allow: true };
  }

  if (tool === "Bash") {
    const command = String(input.command ?? "");
    // Same rule as the PreToolUse hook, in case the project's hooks are not installed.
    const kind = gateMode(config, "unwrapped_run") === "block" ? unwrappedKind(command, config) : undefined;
    if (kind) return { allow: false, reason: wrapAdvice(command, kind, config.hookCommand) };
    const prefixes = [...new Set([config.hookCommand, "orchid", ...(worker ? config.workerBash : config.orchestratorBash), ...(context.skill ? (config.skillBash ?? []) : [])])];
    // Only a worker writes with redirects, and only in its own worktree; the orchestrator writes through the hook-guarded tools.
    const verdict = judgeBash(command, { prefixes, worktree: worker ? context.worktree : undefined, cwd: context.cwd, root: context.root, base: baseOf(config), remote: remoteOf(config) }, worker);
    if (verdict.ok) return { allow: true };
    return {
      allow: false,
      reason:
        `Orchid denied this command for the ${worker ? "worker" : "orchestrator"}: \`${command.slice(0, 200)}\`. ${verdict.problem} ` +
        `Allowed: ${prefixes.join(", ")}, and the read-only ${READ_ONLY_NAMES.join(", ")}; joined with &&, || or ;, and piped into read-only programs. ` +
        `The human can add programs in orchid.config.json (${context.skill ? "skillBash, for the commands skills run, or " : ""}${worker ? "workerBash" : "orchestratorBash"}).`,
    };
  }

  return {
    allow: false,
    reason: `Orchid does not allow the ${tool} tool in supervised sessions. The human can allow it with allowedTools in orchid.config.json.`,
  };
}
