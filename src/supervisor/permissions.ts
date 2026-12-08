import { existsSync } from "node:fs";
import { tryReal } from "../authority/real-path.js";
import { homedir } from "node:os";
import path from "node:path";
import { credentialPath, writeDeniedPath, destructiveCommand, editProblem, shellAuthorityProblem, type ApprovalAsk, type WorkState } from "../authority/index.js";
import { BRACE_CAP, braceWords, driveRelative, driveRelativeWord, expandWord, UNKNOWN, walkCommands, windowsPath } from "../shell/walk.js";
import { restrictedTier } from "./restricted.js";
import { statSync } from "node:fs";
import { gateMode, type OrchidConfig } from "../config.js";
import { baseOf, remoteOf } from "../streams/landed.js";
import { unwrappedKind, wrapAdvice } from "../jobs/kinds.js";
import { READ_ONLY_NAMES, readOnlyProblem } from "./readonly.js";
import { parseShell, type Command, type Redirect } from "../shell/shell.js";
import { orchidStateDirs } from "../setup/user-paths.js";

/**
 * Orchid's own permission policy for supervised sessions. Claude Code ignores a
 * project's permission rules until the folder is trusted interactively, and an
 * SDK session cannot show a prompt, so the supervisor answers permission requests
 * itself through the SDK's `canUseTool` callback.
 */

/**
 * `ask`: the command needs the owner's yes for this one run (src/authority/approval.ts); the
 * supervisor asks and waits, and fills in who runs it. Without a supervisor it is a refusal.
 */
export type PermissionDecision = { allow: true } | { allow: false; reason: string; ask?: Omit<ApprovalAsk, "agent" | "cwd" | "stream" | "snapshot"> & { place: string } };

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

/** A path a redirect writes to, made absolute (`..` kept for real()), or undefined when Orchid cannot tell where it is. */
function resolveTarget(target: string, cwd: string | undefined): string | undefined {
  if (/[*?[\]{}$`]/.test(target)) return undefined;
  if (driveRelative(target)) return undefined;
  const t = windowsPath(target === "~" || target.startsWith("~/") ? homedir() + target.slice(1) : target);
  if (path.isAbsolute(t)) return t;
  return cwd ? cwd + path.sep + t : undefined;
}

/** Whether a write to `file` stays in the worktree (not its .git), links followed as the OS walks them. */
function writesInside(worktree: string, file: string): boolean {
  const root = tryReal(worktree);
  const at = tryReal(file);
  if (root === undefined || at === undefined) return false;
  const rel = path.relative(root, at);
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

/** Context for one tool call: who, where, and (when Orchid has them) the snapshot state and the mode. */
export interface PermissionContext {
  agentId?: string;
  skill?: string;
  worktree?: string;
  cwd?: string;
  root?: string;
  /** What the latest snapshot says about the agent's place: turns on the destructive-command class. */
  state?: WorkState;
  /** Restricted mode: agents run without the OS sandbox (src/supervisor/restricted.ts). */
  restricted?: boolean;
  /** The supervisor's environment, which names the account database and job queue to hide (#221). Default: this process's. */
  env?: NodeJS.ProcessEnv;
}

/** The variables a private folder is named through (`$APPDATA/orchid/env`, `${XDG_CONFIG_HOME}/orchid`). */
const DIR_VARS = new Set(["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]);

/**
 * `text` with those variables expanded from Orchid's own environment, for the deny-side check only
 * (#183): expandPath leaves a `$` word unknown, which would let `cat $APPDATA/orchid/env` through
 * unjudged. Never from the command's own assignments: bash expands a word before a prefix
 * assignment applies (`APPDATA=x cat $APPDATA/...` reads Orchid's APPDATA), so those could show the
 * checker a path bash does not read. Any other variable is left as it is. A second line only:
 * judgeBash refuses any `$` word before this runs, and this relies on that for the rest.
 */
function expandDirs(text: string): string {
  const win = process.platform === "win32";
  return text.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, braced?: string, bare?: string) => {
    const k = (braced ?? bare)!;
    if (!DIR_VARS.has(win ? k.toUpperCase() : k)) return m;
    return process.env[k] ?? m;
  });
}

/** A path a Bash command names (any word, or a redirect) that `judge` flags: credentials and the folders no agent writes, refused in every mode. */
/**
 * On Windows, the path a command word names for the credential check (#180): a URL other than
 * file:// and an ssh remote (`git@host:org/x.git`) name none, since a `:` before a `\` or `/` is no
 * file there; a file:// URL with no host names its path. Undefined for no path.
 */
function windowsWord(v: string): string | undefined {
  const file = /^file:\/\/([^/]*)(.*)$/i.exec(v);
  if (file) return file[1] === "" ? file[2]!.replace(/^\/(?=[A-Za-z]:)/, "") : /^[A-Za-z]:/.test(file[1]!) ? file[1]! + file[2]! : undefined;
  if (/^[^\\/:]{2,}:.*[\\/]/.test(v)) return undefined;
  return v;
}

/**
 * On Windows, the first drive-relative word or redirect target in a command (`cat C:id_rsa`,
 * `cat 'C:.ssh'`, `< C:x`), which is relative to that drive's own current folder, a place Orchid
 * never sees (#183 review): refused outright, as the file tools refuse one. Elsewhere undefined.
 */
export function unplacedInCommand(command: string, cwd: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  let hit: string | undefined;
  const check = (word: string) => {
    const named = windowsWord(expandDirs(word));
    if (named !== undefined && driveRelativeWord(named)) hit ??= named;
  };
  walkCommands<true>(
    command,
    cwd,
    (words) => {
      for (const word of words.slice(1)) check(word.includes("=") && !/^[A-Za-z]:/.test(word) ? word.slice(word.indexOf("=") + 1) : word);
      return undefined;
    },
    () => undefined as unknown as true,
    0,
    (r) => {
      check(r.target.text);
      return undefined;
    },
  );
  return hit;
}

/**
 * Whether a command reads every file under the folders it is given (#226): grep -r, rg, find, tar,
 * cp -r, ls -R, du, rsync -r, zip -r. Such a folder is judged as a search root, like the Grep
 * tool's: refused when a protected path lies under it.
 */
export function recursiveReader(words: string[]): boolean {
  const name = path.basename(words[0] ?? "").replace(/\.exe$/i, "").toLowerCase();
  const args = words.slice(1);
  const end = args.indexOf("--");
  const flags = (end < 0 ? args : args.slice(0, end)).filter((w) => w.startsWith("-") && w !== "-");
  const short = (letters: RegExp) => flags.some((f) => /^-[^-]/.test(f) && letters.test(f.slice(1)));
  const long = (...names: string[]) => flags.some((f) => names.some((n) => f === n || f.startsWith(n + "=")));
  switch (name) {
    case "rg":
    case "find":
    case "du":
    case "tar":
    case "bsdtar":
    case "tree":
      return true;
    case "grep":
    case "egrep":
    case "fgrep":
      return short(/[rR]/) || long("--recursive", "--dereference-recursive", "--directories=recurse") || args.some((a, i) => a === "recurse" && (args[i - 1] === "-d" || args[i - 1] === "--directories"));
    case "cp":
      return short(/[rRa]/) || long("--recursive", "--archive");
    case "ls":
      return short(/R/) || long("--recursive");
    case "rsync":
      return short(/[ra]/) || long("--recursive", "--archive");
    case "zip":
      return short(/r/) || long("--recurse-paths");
    default:
      return false;
  }
}

/** `dir/*`, the pattern a search root is judged as: everything under it (no doubled separator after a root such as `/` or `C:\\`). */
const everythingUnder = (dir: string) => (/[\\/]$/.test(dir) ? dir + "*" : dir + path.sep + "*");

export function pathInCommand(command: string, cwd: string, judge: (p: string) => string | undefined): string | undefined {
  let hit: string | undefined;
  const win = process.platform === "win32";
  // A word that may name a path: a separator, `~`, a glob (`*.md`, `.git-credential?`), or on Windows a `\` or a drive (`C:\x`, `'C:\x'`).
  const pathLike = (v: string) => /[/~*?[]/.test(v) || (win && /\\|^[A-Za-z]:/.test(v));
  /**
   * Judge one word as every path bash may make of it (#226): braces first (`{,~/.ssh/}id_rsa`), then
   * `~` and `~name`, each alternative a path or a pattern judged by its literal part (`~/.ssh/id_*`).
   * A folder a recursive reader is given is judged as `<folder>/*`. A word Orchid cannot judge
   * (too many alternatives, a `~name` it cannot look up) is a hit. A
   * redirect target is always a path (`any`); an argument only when it looks like one.
   */
  const judgeWord = (dir: string, text: string, recursive: boolean, any = false): void => {
    const alts = braceWords(text);
    if (alts === undefined) {
      hit ??= text;
      return;
    }
    for (const alt of alts) {
      if (!any && !pathLike(alt)) continue;
      const w = win ? windowsWord(alt) : alt;
      if (w === undefined) continue;
      // Drive-relative: no place to judge; unplacedInCommand refuses it, after the checks that can name a place.
      if (win && driveRelativeWord(w)) continue;
      const places = expandWord(dir, w);
      if (places === undefined) {
        hit ??= alt;
        continue;
      }
      for (const p of places) {
        hit ??= judge(p) ? p : undefined;
        if (recursive) hit ??= judge(everythingUnder(p)) ? p : undefined;
      }
    }
  };
  walkCommands<true>(
    command,
    cwd,
    (words, at) => {
      const recursive = recursiveReader(words);
      for (const word of words.slice(1)) {
        const w = expandDirs(word);
        const v = w.includes("=") && !w.startsWith("/") && !w.startsWith("~") && !w.startsWith("{") ? w.slice(w.indexOf("=") + 1) : w;
        // A recursive reader's every operand may be a folder (`rg token homelink`), with or without a separator.
        judgeWord(at.dir, v, recursive, recursive && !v.startsWith("-"));
      }
      // A recursive reader given no folder reads where it runs (`rg token`, `cd ~ && grep -r token`);
      // which operand is its pattern and which a folder is not told apart, so the folder it runs in is judged always.
      if (recursive && at.dir !== UNKNOWN) hit ??= judge(everythingUnder(at.dir)) ? at.dir : undefined;
      return undefined;
    },
    () => undefined as unknown as true,
    0,
    (r, at) => {
      judgeWord(at.dir, expandDirs(r.target.text), false, true);
      return undefined;
    },
  );
  // On Windows the walker reads an unquoted `C:\Users\x` as Git Bash does (`C:Usersx`, a drive-relative
  // path it cannot place), yet the agent named C:\Users\x, and a program handed the text as written
  // (cmd, PowerShell) reads that file. So each drive path in the text is judged as written too (#180).
  // The folder variables are expanded there first (`$APPDATA\orchid\env`, which Git Bash reads as `$APPDATAorchidenv`).
  if (win) for (const m of expandDirs(command).matchAll(/(?<![^\s'"=<>|;&(])[A-Za-z]:[\\/][^\s'"|;&<>()]*/g)) hit ??= judge(m[0]) ? m[0] : undefined;
  return hit;
}

/** Why a write into writeDeniedPaths is refused: `hit` is the folder it falls in. */
const WRITE_DENIED_REASON = (p: string, hit: string, env?: NodeJS.ProcessEnv) =>
  orchidStateDirs(env).includes(hit) ? `Orchid denied this: ${p} is in Orchid's machine state (${hit}), which only Orchid writes.` : `Orchid denied this: ${p} is in the app menu's folder, whose entries run commands as the owner. No agent changes it.`;

const READERS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);

/**
 * What a reading tool reaches, as [what the agent wrote, the path or pattern judged] (#226). Read
 * and LS name one path. Grep and Glob search a folder and everything under it (hidden folders
 * too), so the folder is judged as the pattern `<folder>/*`: refused when it is a protected path,
 * is inside one, or holds one. Glob's pattern is judged as well, from that folder or, when
 * absolute, as it is (by its literal part, so `/**` holds every protected path), each brace
 * alternative on its own. Undefined for a pattern Orchid cannot judge (too many alternatives).
 */
function readTargets(tool: string, input: Record<string, unknown>, cwd: string): [string, string | undefined][] {
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const from = (base: string, p: string) => (path.isAbsolute(p) || p === "~" || p.startsWith("~/") || p.startsWith("~" + path.sep) ? p : base + path.sep + p);
  if (tool === "Grep" || tool === "Glob") {
    const given = str(input.path);
    const root = given ? from(cwd, given) : cwd;
    const out: [string, string | undefined][] = [[given ?? root, everythingUnder(root)]];
    const pattern = tool === "Glob" ? str(input.pattern) : undefined;
    // Each brace alternative on its own (`{src,../../.ssh}/*`), from the root or as written when absolute.
    if (pattern) {
      const alts = expandWord(root, pattern);
      if (alts === undefined) out.push([pattern, undefined]);
      else for (const alt of alts) out.push([pattern, alt]);
    }
    return out;
  }
  const target = str(input.file_path) ?? str(input.path) ?? str(input.notebook_path);
  return target ? [[target, from(cwd, target)]] : [];
}

export function decidePermission(tool: string, input: Record<string, unknown>, context: PermissionContext, config: OrchidConfig): PermissionDecision {
  const worker = Boolean(context.agentId);
  const extraDeny = config.agentSandbox?.extraDenyRead ?? [];
  // A drive-relative path (`C:..\..\.ssh\id_rsa`) is relative to drive C's own current folder,
  // which Orchid never sees (#183 review): no file tool takes one, on any OS.
  if (READERS.has(tool) || EDIT.has(tool)) {
    // Glob's pattern is a path pattern; Grep's is a regex (`s: string`), so only its path is one.
    const named = [input.file_path, input.path, input.notebook_path, tool === "Glob" ? input.pattern : undefined].filter((v): v is string => typeof v === "string");
    const relative = named.find(driveRelativeWord);
    if (relative) return { allow: false, reason: `Orchid denied this: ${relative} is a drive-relative path, resolved from a drive's own current folder, which Orchid cannot see. Give the full path (C:\\...) or one relative to the working folder.` };
  }
  // Secrets: the Read tools are not sandboxed (only Bash is), so the same list is refused here.
  if (READERS.has(tool)) {
    for (const [target, judged] of readTargets(tool, input, context.cwd ?? context.root ?? process.cwd())) {
      if (judged === undefined) return { allow: false, reason: `Orchid denied this: it cannot tell which paths ${target} reaches (over ${BRACE_CAP} brace alternatives), so it may reach the owner's credentials, which no agent reads.` };
      const hit = credentialPath(judged, extraDeny, undefined, [], context.env);
      if (hit) return { allow: false, reason: `Orchid denied this: ${target} ${tool === "Grep" || tool === "Glob" ? "reaches" : "holds"} the owner's credentials (${hit}), which no agent reads.` };
    }
  }
  if (ALWAYS.has(tool) || SKILL_TOOLS.has(tool)) return { allow: true };

  if (tool === "Bash" && input.dangerouslyDisableSandbox) {
    return { allow: false, reason: "Orchid denied this: commands never run outside the sandbox. Run it without dangerouslyDisableSandbox; if the sandbox blocks something the work needs, ask the owner with orchid question ask." };
  }

  // Overwriting a file's whole content with nothing is a delete the command check cannot see.
  if (tool === "Write" && context.state && String(input.content ?? "") === "" && input.file_path) {
    const file = path.resolve(context.cwd ?? context.root ?? ".", String(input.file_path));
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      size = 0;
    }
    if (size > 0) {
      const place = (worker ? context.worktree : undefined) ?? context.root ?? path.dirname(file);
      return {
        allow: false,
        reason: `Writing nothing over ${input.file_path} empties it.`,
        ask: { kind: "destructive", command: `Write "" > ${input.file_path}`, what: `empties ${input.file_path} (${size} bytes)`, risk: "empties a file", lost: [String(input.file_path)], recommend: "Deny", why: "An empty file is rarely the goal; deleting goes through the owner.", place },
      };
    }
  }

  // Edits: the protected paths (src/authority) for both roles, also when the hooks are not
  // installed; the PreToolUse hook keeps the orchestrator out of source files besides.
  if (EDIT.has(tool)) {
    const target = String(input.file_path ?? input.notebook_path ?? "");
    const denied = target ? writeDeniedPath(path.isAbsolute(target) ? target : (context.cwd ?? context.root ?? process.cwd()) + path.sep + target, context.env) : undefined;
    if (denied) return { allow: false, reason: WRITE_DENIED_REASON(target, denied, context.env) };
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
    if (verdict.ok) return beyondPolicy(command, worker, context, config);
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

/**
 * What the shell policy allowed still passes two more checks: credential paths, destructive
 * commands (any mode) and, in restricted mode, the owner's yes for anything past the read-only list.
 */
function beyondPolicy(command: string, worker: boolean, context: PermissionContext, config: OrchidConfig): PermissionDecision {
  const place = (worker ? context.worktree : undefined) ?? context.root;
  const cwd = context.cwd ?? place ?? ".";
  const allowedRead = [path.join(homedir(), ".local", "share", "orchid", "app")];
  const extra = config.agentSandbox?.extraDenyRead ?? [];
  const secret = pathInCommand(command, cwd, (p) => credentialPath(p, extra, undefined, allowedRead, context.env));
  if (secret) return { allow: false, reason: `Orchid denied this command: it names ${secret}, which holds or may reach the owner's credentials (a folder or pattern is judged by everything under it). No agent reads them.` };
  const denied = pathInCommand(command, cwd, (p) => writeDeniedPath(p, context.env));
  if (denied) return { allow: false, reason: WRITE_DENIED_REASON(denied, writeDeniedPath(denied, context.env) ?? "", context.env) };
  const unplaced = unplacedInCommand(command, cwd);
  if (unplaced) return { allow: false, reason: `Orchid denied this command: ${unplaced} is a drive-relative path, resolved from that drive's own current folder, which Orchid cannot see. Git Bash reads an unquoted \\ as an escape (C:\\Users becomes C:Users): quote the path or write it with forward slashes.` };
  if (context.root && context.state) {
    const d = destructiveCommand(command, { root: context.root, worktree: worker ? context.worktree : undefined, cwd, base: baseOf(config), state: context.state });
    if (d?.class === "never") return { allow: false, reason: `Orchid denied this command: ${d.problem}` };
    if (d?.class === "archive") {
      return { allow: false, reason: `Orchid: files are archived, never deleted. Ask the owner instead: \`${config.hookCommand} archive ${d.paths.slice(0, 5).join(" ")} --reason "..."\`. They move to .archive/ once approved.` };
    }
    if (d?.class === "ask") {
      const recommend = d.ownWork ? "Allow" : "Deny";
      return {
        allow: false,
        reason: `\`${command.slice(0, 200)}\` ${d.what}; it needs the owner's yes.`,
        ask: {
          kind: "destructive",
          command,
          what: d.what,
          risk: d.kind === "history" ? "rewrites or deletes git history" : d.kind === "discard" ? "throws away uncommitted work" : "deletes work for good",
          lost: d.lost,
          recommend,
          why: d.ownWork ? "It only loses this agent's own unpushed work, and Orchid saves an undo point first." : "It can lose work that is not only this agent's own unpushed work.",
          place: place ?? cwd,
        },
      };
    }
  }
  if (context.restricted && place) {
    const t = restrictedTier(command, { place, cwd, allow: config.agentSandbox?.restricted.allow ?? [], hookCommand: config.hookCommand });
    if (t.tier === "never") return { allow: false, reason: `Orchid denied this command: ${t.problem}` };
    if (t.tier === "ask") {
      return {
        allow: false,
        reason: `In restricted mode \`${command.slice(0, 200)}\` needs the owner's yes.`,
        ask: { kind: "restricted", command, what: t.what, risk: t.risk, recommend: t.recommend, why: t.why, place },
      };
    }
  }
  return { allow: true };
}
