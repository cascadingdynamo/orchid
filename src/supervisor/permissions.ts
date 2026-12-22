import { redactSecrets } from "../ledger/redact.js";
import { existsSync } from "node:fs";
import { checkedDecision, linksUnder, linkText, PROCESS_WHY, processPath, spellings, standardStream, tryReal, within } from "../authority/real-path.js";
import { foundFolderWord, handed, programWrites, runnerCommands, sedReads, type Written } from "../authority/writes.js";
import { globBase, LineDisk, STEADY, type DiskView } from "../authority/line-disk.js";
import { agentCacheDir, agentReach, expandHome, projectWritable, READ_TOOLS, readToolProcessProblem } from "../authority/sandbox.js";
import { homedir } from "node:os";
import path from "node:path";
import { credentialJudge, everyProblem, writeDeniedPath, destructiveCommand, destructiveRisk, editProblem, shellAuthorityProblems, unreadableLine, type ApprovalAsk, type WorkState } from "../authority/index.js";
import { BRACE_CAP, braceWords, driveRelativeWord, expandWord, PlaceRule, UNKNOWN, assignedVariables, walkCommands, windowsPath, workingDirs } from "../shell/walk.js";
import { DIR_CAP, globEscape, globUnescape, hasGlob, LIT, MATCH_CAP, mayExpand, mayStartWith, textSource, toolPattern } from "../shell/glob.js";
import { expandingOption, mayFollowLinks, maySet, optionText, mayHave, namesFromList, optionTables, programName, readings, surelyHas, unallowedOption, type OptionWord } from "../shell/options.js";
import { restrictedTier } from "./restricted.js";
import { statSync } from "node:fs";
import { gateMode, narrowedWorkerBash, type OrchidConfig } from "../config.js";
import { COMPLEX, items } from "../authority/git-line.js";
import { sandboxLoosened } from "../models/subagent.js";
import { workerTmpRoots } from "../authority/worker-tmp.js";
import { baseOf, remoteOf } from "../streams/landed.js";
import { unwrappedKind, wrapAdvice } from "../jobs/kinds.js";
import { expandAdvice, optionFiles, optionsMatter, patternWords, READ_ONLY, READ_ONLY_NAMES, readOnlyProblem, recurses, type Recursion } from "./readonly.js";
import { gitSubcommand, parseGitArgs } from "../authority/git-args.js";
import { localPathWords, rsyncRemote, tarRemote } from "../authority/remote.js";
import { commandName } from "../shell/command-name.js";
import { parseShell, type Command, type Redirect } from "../shell/shell.js";
import { namedCauses } from "../shell/advice.js";
import { writeTarget } from "../shell/write-target.js";
import { appMenuDirs, orchidStateDirs } from "../setup/user-paths.js";
import { spawnModelRefusal } from "../models/pick.js";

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
export type PermissionDecision = { allow: true } | { allow: false; reason: string; /** A short line for the owner, where the agent's reason is long. */ alert?: string; ask?: Omit<ApprovalAsk, "agent" | "cwd" | "stream" | "snapshot"> & { place: string } };

/** Tools that read or plan and never need asking. */
const ALWAYS = new Set(["Read", "Glob", "Grep", "LS", "TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "WebSearch", "WebFetch"]);
/**
 * Skills and the tools that find tools. A skill's instructions come from the project, the user or
 * a plugin they enabled, and what the skill then does is checked call by call like anything else.
 */
const SKILL_TOOLS = new Set(["Skill", "SlashCommand", "ToolSearch", "ListMcpResourcesTool", "ReadMcpResourceTool"]);
/**
 * Claude Code's tools that list, read or message its other sessions, here or in the cloud, and claude.ai
 * Projects (2.1.345): the owner's other work (#602). Off in every session (session-start.ts): Claude Code asks no one about some of them.
 */
export const SESSION_TOOLS = ["ListAgents", "SendMessage", "SendToProject", "SendToProjectContext", "Projects", "RemoteTrigger"];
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
  /**
   * The line runs in the OS sandbox, which is the control (docs/decisions/2026-12-11-sandboxed-workers-run-any-program.md):
   * beside git only what may steer git is refused, and a tool may be asked its version. Unset is strict.
   */
  sandboxed?: boolean;
  /** A sandboxed worker in its own worktree: any program, and any shell form Orchid can read. */
  anyProgram?: boolean;
  /** Folders outside the worktree the sandbox lets it write. */
  writable?: string[];
}

/** `program`: set only when the refusal is a program that isn't allowed (the one case a config list fixes), never for its arguments or a redirect. */
export type BashVerdict = { ok: true } | { ok: false; problem: string; program?: string };

/** What to use instead of a program that is not allowed. */
const INSTEAD: [string[], string][] = [
  [["gh", "glab", "tea", "hub"], "Agents do not run the forge CLI: read an issue with `orchid issues show <n>`, a pull request with `orchid pr show <n>`, and open one with `orchid stream pr <stream>`."],
  [["curl", "wget", "ssh", "scp", "rsync", "nc", "ncat", "telnet", "ftp"], "Network tools are not allowed: fetch a page with the WebFetch tool."],
  [["rm", "rmdir", "unlink", "shred"], 'Orchid deletes nothing: ask to move files away with `orchid archive <paths> --reason "..."`.'],
  [["mkdir", "touch", "cp", "mv", "tee", "ln", "chmod", "chown", "install", "truncate", "dd"], "Create and change files with the Write and Edit tools, inside your worktree."],
  [["awk", "gawk", "mawk", "nawk", "busybox", "perl", "xargs", "parallel"], "It can run commands or write files: filter with grep, cut, sed -n, sort and uniq instead."],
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
  // The same refusal the hook gives (round 13): one sentence, one place.
  syntax: unreadableLine,
};

const startsWith = (words: string[], prefix: string) => {
  const p = prefix.trim().split(/\s+/);
  return p.length <= words.length && p.every((w, i) => words[i] === w);
};

/** A path a redirect writes to, made absolute (`..` kept for real()), or undefined when Orchid cannot tell where it is: the one write-target reader's answer, reading no variable. */
function resolveTarget(target: { text: string; source?: string }, cwd: string | undefined): string | undefined {
  return writeTarget(target, cwd ?? UNKNOWN)?.paths[0];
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

/** Whether `file` is in the worktree as written, no link followed (not its .git). */
function namedInside(worktree: string, file: string): boolean {
  const rel = path.relative(path.resolve(worktree), path.resolve(file));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== ".git";
}

function redirectProblem(r: Redirect, scope: BashScope, cwd: string | undefined, disk: DiskView): string | undefined {
  const target = r.target.text;
  if (!WRITES.has(r.op) || DEVICES.has(target)) return undefined;
  const file = resolveTarget(r.target, cwd);
  // Where a command of the line may change the links on the way, they are no proof: inside as every spelling is written too
  // (round 15, round 19); at or under a link the line makes, nowhere Orchid can tell (as the hook refuses it).
  const line = file ? disk.at(file) : undefined;
  if (scope.worktree && file && line && !line.linked && writesInside(scope.worktree, file) && (!line.relinked || line.spellings.every((s) => namedInside(scope.worktree!, s)))) return undefined;
  if (scope.worktree && line?.linked) return `\`${r.op} ${target}\` may write through a link another command on this line makes, which Orchid can't follow before it is there. Run the command that makes the link on a line of its own first.`;
  return scope.worktree
    ? `\`${r.op} ${target}\` writes ${file ? "outside your worktree" : "where Orchid cannot tell"}.${file ? "" : namedCauses({ target: r.target, redirect: true, dirKnown: cwd !== undefined, tmpOk: false, ...(scope.worktree ? { worktree: scope.worktree } : {}) })} Write files inside ${scope.worktree}, or drop the redirect and read the output.`
    : `\`${r.op} ${target}\` writes a file. Drop the redirect and read the output, or write the file with the Write tool.`;
}

/** Why a command may not run; `program` is set only when the program itself isn't allowed (#495). */
function commandProblem(words: string[], piped: boolean, scope: BashScope, sources?: string[]): { problem: string; program?: string } | undefined {
  const name = words[0];
  if (!name) return { problem: "A redirect needs a command." };
  if (scope.sandboxed && words.length === 2 && TOOLS.test(name) && /^(--version|-v|-V)$/.test(words[1]!)) return undefined;
  if (/^[A-Za-z_]\w*=/.test(name)) return { problem: `\`${name}\` sets a variable for the command: drop it, or ask the human to set it in the environment.` };
  // A program the human allowed runs with any arguments, as before read-only programs existed.
  const configured = scope.prefixes.some((p) => startsWith(words, p));
  if (configured && !piped) return undefined;
  const ro = readOnlyProblem(words, sources);
  if (ro === undefined) return undefined;
  if (configured) return { problem: `\`${name}\` would act on what is piped into it, which only read-only programs may (${READ_ONLY_NAMES.slice(0, 6).join(", ")} ...). Run it on its own.` };
  if (ro) return { problem: `\`${words.join(" ").slice(0, 80)}\`: ${ro}` };
  return { problem: `\`${name}\` is not allowed. ${instead(name) ?? ""}`.trim(), program: name };
}

/**
 * Whether a Bash command may run: every command in it is an allowed program (any arguments)
 * or a read-only one (safe arguments), joined by &&, || or ;. A pipeline may start with any
 * allowed program but feeds only read-only ones, so no program acts on another's output.
 * `cd` moves where later relative redirects land. Shell Orchid cannot read fails closed.
 */
export function judgeBash(command: string, scope: BashScope, worker = true): BashVerdict {
  return checkedDecision<BashVerdict>(() => checkBashLine(command, scope, worker), problem => ({ ok: false, problem }));
}

function checkBashLine(command: string, scope: BashScope, worker: boolean): BashVerdict {
  const parsed = parseShell(command);
  if (!parsed.ok) return { ok: false, problem: PARSE_PROBLEM.syntax(parsed.error) };
  const s = parsed.script;
  // Every problem the line has, so one refusal names them all (#598).
  const found: { problem: string; program?: string }[] = [];
  const say = (problem: string, program?: string) => void found.push({ problem, program });
  const verdict = (): BashVerdict => {
    const problem = everyProblem(found.map((x) => x.problem));
    if (problem === undefined) return { ok: true };
    const programs = [...new Set(found.map((x) => x.program))];
    return { ok: false, problem, ...(programs.includes(undefined) ? {} : { program: programs.join("`, `") }) };
  };
  if (scope.root) for (const p of shellAuthorityProblems(command, { kind: worker ? "worker" : "orchestrator", root: scope.root, worktree: scope.worktree, cwd: scope.cwd, base: scope.base, remote: scope.remote, sandboxed: scope.sandboxed })) say(p);
  if (scope.anyProgram) {
    for (const item of items(s.list)) {
      const words = item.kind === "command" ? item.words : item.kind === "case" ? [item.subject, ...item.patterns] : [];
      // Commands inside `${x:-$(...)}` or `$(( $(...) ))` are ones the walk doesn't see.
      // An array element at a literal index (`${PIPESTATUS[0]}`) runs nothing, so it hides none beside it (#617).
      const hidden = [...words, ...item.redirects.map((r) => r.target)].find((w) => {
        const text = w.text.replace(/\$\{[A-Za-z_]\w*\[(?:\d+|@|\*)\]\}/g, "x");
        return w.expands && COMPLEX.test(text) && /\$\((?!\()|`/.test(text);
      });
      if (hidden) say(`\`${hidden.text.slice(0, 40)}\` may run a command Orchid can't see. Use a plain $name, or run that part on its own.`);
    }
    sandboxedLine(command, scope, say);
    return verdict();
  }
  // Anything whose effect is only known when it runs, or that hides commands in a subshell, is refused.
  if (s.expansions.length) {
    const first = s.expansions[0]!;
    say(PARSE_PROBLEM.expansion(first.startsWith("$") ? first.slice(0, 16) : first, worker));
  }
  if (s.subshells.length) say(PARSE_PROBLEM.subshell(s.subshells[0]!));
  if (s.groups) say(PARSE_PROBLEM.group());
  if (s.background) say(PARSE_PROBLEM.background());
  let cwd = scope.cwd;
  const disk = new LineDisk(command, cwd ?? UNKNOWN).any();
  // Where a redirect writes after a cd: the one rule every walk uses (src/shell/walk.ts PlaceRule).
  const places = new PlaceRule(cwd ?? UNKNOWN);
  for (const pipeline of s.list.pipelines) {
    // A `case` is a conditional (and judging never throws on one, round 10); groups and subshells were refused above.
    if (pipeline.items.some((item) => item.kind !== "command")) {
      if (pipeline.items.some((item) => item.kind === "case")) say(instead("case")!);
      continue;
    }
    const commands = pipeline.items as Command[];
    const first = commands[0]!;
    const words = (c: Command) => c.words.map((w) => w.text);
    places.enter(pipeline);
    const before = cwd ?? UNKNOWN;
    if (first.words[0]?.text === "cd" && commands.length === 1 && !first.redirects.length) {
      if (first.words.length > 2) say("`cd` takes one directory.");
      const to = first.words[1];
      const after = (to === undefined ? homedir() : to.text === "-" ? undefined : resolveTarget(to, cwd)) ?? UNKNOWN;
      const placed = places.leave(pipeline, before, after);
      cwd = placed === UNKNOWN ? undefined : placed;
      continue;
    }
    for (const [k, c] of commands.entries()) {
      if (c.words[0]?.text === "cd") {
        say("`cd` works only on its own, as in `cd <dir> && <command>`.");
        continue;
      }
      const problem = commandProblem(words(c), k > 0, scope, c.words.map((w) => w.source));
      if (problem) say(problem.problem, problem.program);
      const redirect = c.redirects.map((r) => redirectProblem(r, scope, cwd, disk)).find(Boolean);
      if (redirect) say(redirect);
    }
    const placed = places.leave(pipeline, before, before);
    cwd = placed === UNKNOWN ? undefined : placed;
  }
  return verdict();
}

/** Programs whose version a listed line may ask for (`node --version`). */
const TOOLS = /^(node|npm|npx|pnpm|yarn|bun|deno|python3?|pip3?|uv|pytest|go|cargo|rustc|java|ruby|gcc|clang|make)$/;
/** Programs that act as the owner on the forge or the machine: no agent runs them, in any mode. */
const OWNERS = new Set([...INSTEAD[0]![0], "sudo", "doas", "su", "pkexec"]);

/**
 * A sandboxed worker's line, past the authority checks (docs/decisions/2026-12-11-sandboxed-workers-run-any-program.md):
 * any shell form the walk can read, and each command in it, wrappers' and substitutions' too, judged:
 * a program named in plain text, not the owner's; and no write written outside the worktree.
 */
function sandboxedLine(command: string, scope: BashScope, say: (problem: string, program?: string) => void): void {
  // `words`: the program that writes, where it isn't a redirect (a move becomes a copy in the advice).
  const stray = (what: string, word: { text: string; source?: string; why?: string }, dir: string, words?: string[]) => {
    const text = word.text;
    const file = resolveTarget(word, dir === UNKNOWN ? undefined : dir);
    // A name only known when it runs: the sandbox decides.
    if (!scope.worktree || !file || DEVICES.has(text) || tryReal(file) === tryReal(scope.worktree) || writesInside(scope.worktree, file)) return;
    if (scope.writable?.some((w) => within(tryReal(file) ?? file, tryReal(w) ?? w))) return;
    say(word.why ?? `\`${what}\` writes outside your worktree (${scope.worktree}). Write it inside your worktree${words ? "" : ', or under "$TMPDIR/"'}.`);
  };
  const unsure = walkCommands<true>(
    command,
    scope.cwd ?? UNKNOWN,
    (words, at, _depth, dynamic, _patterns, sources, singles) => {
      const name = commandName(words[0]!);
      const base = globUnescape(sources[0]!).split("/").at(-1)!;
      if ((dynamic[0] || mayExpand(sources[0]!)) && /[$`*?[\]{}]/.test(base)) {
        say(`\`${words[0]!.slice(0, 40)}\` names a program only when the line runs. Write its name in plain text.`);
        return undefined;
      }
      if (OWNERS.has(name)) say(`\`${name}\` is not allowed. ${instead(name) ?? ""}`.trim(), name);
      if (scope.worktree) {
        const writes = programWrites(name, words.slice(1).map((text, k) => ({ text, source: sources[k + 1] ?? globEscape(text), ...(dynamic[k + 1] ? { made: true } : {}), ...(singles[k + 1] ? { single: true } : {}) })));
        const local = localPathWords(words, sources);
        if (typeof writes !== "string") for (const w of writes) if (!w.made && !w.unplaced && local(w.text)) stray(`${name} ... ${w.text}`, w, at.dir, words);
      }
      return undefined;
    },
    () => true,
    0,
    (r, at) => {
      if (WRITES.has(r.op as Redirect["op"])) stray(`${r.op} ${r.target.text}`, r.target, at.dir);
      return undefined;
    },
  );
  // shellAuthorityProblems refuses such a line too, where it runs (scope.root).
  if (unsure && !scope.root) say(unreadableLine("a script or command whose words are only known when it runs"));
}

/** True when `judgeBash` allows the command. */
export function bashAllowed(command: string, prefixes: string[], scope: Omit<BashScope, "prefixes"> = {}): boolean {
  return judgeBash(command, { ...scope, prefixes }).ok;
}

/** Context for one tool call: who, where, and (when Orchid has them) the snapshot state and the mode. */
export interface PermissionContext {
  agentId?: string;
  /** The agent's task, for advice that names it: null for an agent with no task (a blind reviewer), unset when the caller is not known. */
  task?: string | null;
  skill?: string;
  worktree?: string;
  cwd?: string;
  root?: string;
  /** What the latest snapshot says about the agent's place: turns on the destructive-command class. */
  state?: WorkState;
  /** Restricted mode: agents run without the OS sandbox (src/supervisor/restricted.ts). */
  restricted?: boolean;
  /** The session runs in the OS sandbox, which is the control (sandboxIsControl). Neither this nor `restricted` set: judged as strictly as restricted mode. */
  sandboxed?: boolean;
  /** A worker's own temp folder (its TMPDIR): its file tools may write there (#617). */
  tmp?: string;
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
  // A `$` marked literal (quoted, in a glob source) is text, never a variable; a value is literal text.
  return text.replace(/(?<!\u0001)(?:\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*))/g, (m, braced?: string, bare?: string) => {
    const k = (braced ?? bare)!;
    if (!DIR_VARS.has(win ? k.toUpperCase() : k)) return m;
    const v = process.env[k];
    return v === undefined ? m : globEscape(v);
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
    (words, _at, _depth, _dynamic, _patterns, sources) => {
      // An operand that names another host is no path here, drive letter or not (remote.ts remoteWords, #317). An option
      // word is judged in every reading, as pathHitInCommand judges it: rsync reads `--exclude-from=h:x` after an operand
      // as an option naming the file h:x here, whatever a reading that stops at the first operand makes of it.
      const local = localPathWords(words, sources);
      for (const [k, word] of words.entries()) {
        if (k === 0 || (!mayStartWith(sources[k] ?? globEscape(word), "-") && !local(word))) continue;
        check(word.includes("=") && !/^[A-Za-z]:/.test(word) ? word.slice(word.indexOf("=") + 1) : word);
      }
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

/** A configured program that reads whole folders: whether it recurses, follows links, or takes the names it reads from a list. */
interface Other {
  recurses: (args: OptionWord[]) => boolean;
  followsLinks?: (args: OptionWord[]) => boolean;
  /** Whether it reads the names of what it reads from a list Orchid does not see (src/shell/options.ts namesFromList): the option or word, and which kind of list. */
  namesFrom?: (args: OptionWord[]) => NamesFrom | undefined;
  /** Why an option's value (an rsync filter rule) cannot be judged, by the option's canonical names and value. */
  valueProblem?: (could: string[], value: string | undefined) => string | undefined;
  /** Files its options' values name for it to read, judged as paths (rsync's merge rules, rsyncMergeFiles). */
  reads?: (args: OptionWord[]) => string[];
  /** Why an operand cannot be judged (an rsync `host:path`, which starts ssh). */
  operandProblem?: (operand: string) => string | undefined;
  /** What to change so it does not follow links, for the refusal; by its arguments where that depends on them (cp -r). */
  fix?: string | ((args: OptionWord[]) => string);
}

type NamesFrom = NonNullable<ReturnType<typeof namesFromList>>;

/**
 * Why an rsync filter rule (`-f`, `--filter`) is not let through (#226 round 8), or undefined for one
 * that only matches names: exclude, include, hide, show, protect, risk and clear, long or short
 * (`- *.o`, `exclude,s x`, `+/ keep`). A merge rule (`merge FILE`, `. FILE`) reads rules from a file,
 * and that file may merge others Orchid does not see; a dir-merge rule (`dir-merge NAME`, `: NAME`)
 * reads a named file in every folder it copies, where a link may lead anywhere. Any other text is a
 * rule Orchid cannot read.
 */
export function rsyncRuleProblem(rule: string | undefined): string | undefined {
  if (rule === undefined) return "rsync -f with no rule";
  const long = /^(exclude|include|hide|show|protect|risk|clear|merge|dir-merge)(?=[,_ ]|$)/.exec(rule)?.[1];
  const short = long ? undefined : /^[-+HSPR!.:]/.exec(rule)?.[0];
  const kind = long ?? (short === "." ? "merge" : short === ":" ? "dir-merge" : short);
  if (kind === undefined) return `the rsync filter rule "${rule}" (Orchid cannot read it: write it as an exclude or include rule, or use --exclude/--include)`;
  if (kind === "dir-merge") return `the rsync filter rule "${rule}" (it reads a file of that name in every folder it copies, which may lead anywhere: use --exclude/--include)`;
  if (kind === "merge") return `the rsync filter rule "${rule}" (it reads rules from a file, which may merge others Orchid does not see: use --exclude/--include, or --exclude-from with a file of patterns)`;
  return undefined;
}

/**
 * The files rsync's merge and dir-merge rules name (`-f'. FILE'`, `--filter=merge,- FILE`, `: NAME`), in
 * every reading of its options: the text after the rule's kind and modifiers and the one space or `_`
 * rsync takes there. rsyncRuleProblem refuses such a rule anyway (or restricted mode asks); this judges
 * the file it reads first, so one that holds the owner's credentials is refused, never asked about.
 */
function rsyncMergeFiles(args: OptionWord[]): string[] {
  const out: string[] = [];
  for (const read of readings("rsync", args)) {
    for (const o of read.options) {
      if (!o.could.includes("-f") && !o.could.includes("--filter")) continue;
      for (const rule of o.value?.startsWith("=") ? [o.value, o.value.slice(1)] : [o.value]) {
        const file = rule === undefined ? undefined : /^(?:merge|dir-merge|[.:])[^ _]*[ _](.+)$/s.exec(rule)?.[1];
        if (file) out.push(file);
      }
    }
  }
  return out;
}

/** Whether any option of `names` may be given, read by the program's own option table (src/shell/options.ts): a maybe counts. */
const given = (program: string, names: string[]) => (args: OptionWord[]) => mayHave(program, args, names);

/** Link-follows and lists of names by the program's own tables (OptionTable.follows, namesFrom): for tar, by GNU tar's and bsdtar's both. */
const tableFollows = (program: string) => (args: OptionWord[]) => mayFollowLinks(program, args);
const tableNames = (program: string) => (args: OptionWord[]) => namesFromList(program, args);

/** git reads every file under its work tree with --no-index, --untracked or --no-exclude-standard (any abbreviation git takes). */
const GIT_WHOLE = { short: "", long: ["--no-index", "--untracked", "--no-exclude-standard"] };

/**
 * Whether a git command reads the files under the folders it runs in and is moved to (#226 round
 * 7): --no-index, --untracked and --no-exclude-standard make it read every file there, tracked or
 * not; `git grep`, `git diff` and `git blame` read the tracked ones, which under another work tree
 * (`--work-tree=~`) are whatever files there carry the names this repository tracks; and any
 * --work-tree does the same for every command that reads the work tree. So each such folder is
 * judged as everything under it.
 */
function gitReadsTree(args: string[]): boolean {
  const head = parseGitArgs(args);
  const sub = gitSubcommand(args[head.end]);
  return recurses(args, GIT_WHOLE) || sub === "grep" || sub === "diff" || sub === "blame" || head.options.some((o) => o.name === "--work-tree");
}

/**
 * Programs past the read-only list that read whole folders, for a configured list that allows them
 * (#226), and whether they follow the links they find there (round 6; each default checked by
 * running it, test/authority/real-readers.test.ts). Each is read by its own option table (round 7,
 * src/shell/options.ts), so a value is never taken for an option and tar's old-style bundle
 * (`tar chf`) is read: zip stores what a link leads to unless -y/--symlinks is given for sure
 * (`zip -n -y` gives -n the value `-y`); tar and bsdtar store the link unless -h/--dereference
 * (bsdtar -L); cp -r copies the link unless -L/--dereference (-H follows only the links named,
 * which are judged where they lead); rsync skips or copies the link unless -L/--copy-links,
 * -k/--copy-dirlinks, --copy-unsafe-links (or -K/--keep-dirlinks, counted too); tree lists into a
 * link with -l. zip -@, tar -T and rsync --files-from read the names of what they read from a list
 * Orchid does not see. git: gitReadsTree; it shows a link as the path it holds, never what it leads to.
 */
const RECURSIVE_OTHERS: Record<string, Other> = {
  tar: { recurses: () => true, followsLinks: tableFollows("tar"), namesFrom: tableNames("tar"), valueProblem: tarRemote, fix: "drop -h, -L and --dereference to store links as links" },
  gtar: { recurses: () => true, followsLinks: tableFollows("gtar"), namesFrom: tableNames("gtar"), valueProblem: tarRemote, fix: "drop -h/--dereference to store links as links" },
  bsdtar: { recurses: () => true, followsLinks: tableFollows("bsdtar"), namesFrom: tableNames("bsdtar"), fix: "drop -L/-h to store links as links" },
  tree: { recurses: () => true, followsLinks: tableFollows("tree"), namesFrom: tableNames("tree"), fix: "drop -l to list links without following them" },
  // macOS and FreeBSD cp read -r as -RL (src/shell/options.ts CP), so -r counts as following links in every reading.
  cp: {
    recurses: given("cp", ["-r", "-R", "-a", "--recursive", "--archive"]),
    followsLinks: tableFollows("cp"),
    fix: (args) => (mayHave("cp", args, ["-r"]) ? "use cp -R (or -a) instead of -r, which macOS cp reads as -RL and follows every link" : "drop -L/--dereference to copy links as links"),
  },
  rsync: {
    recurses: given("rsync", ["-r", "-a", "--recursive", "--archive"]),
    followsLinks: (args) => maySet("rsync", args, "links", "follow") || mayHave("rsync", args, ["-k", "-K", "--copy-dirlinks", "--copy-unsafe-links", "--keep-dirlinks"]),
    namesFrom: tableNames("rsync"),
    valueProblem: (could, value) => (could.includes("-f") || could.includes("--filter") ? rsyncRuleProblem(value) : undefined),
    operandProblem: rsyncRemote,
    reads: rsyncMergeFiles,
    fix: "drop -L, -k, -K and --copy-*links to copy links as links",
  },
  zip: {
    recurses: given("zip", ["-r", "-R", "--recurse-paths", "--recurse-patterns"]),
    // -k (DOS names) stores what a link leads to whatever -y says: -y counts only without it.
    followsLinks: (args) => !surelyHas("zip", args, ["-y", "--symlinks"], ["-k", "--DOS-names"]),
    namesFrom: tableNames("zip"),
    fix: "add -y on its own, before any -i/-x list and without -k, to store links as links",
  },
  git: { recurses: (args) => gitReadsTree(args.map(optionText)) },
};

/**
 * Whether a command reads every file under the folders it is given (#226): each read-only program
 * says so in READ_ONLY (grep, rg, find, diff -r, ls -R, du), the rest in RECURSIVE_OTHERS. Such
 * a folder is judged as a search root, like the Grep tool's: refused when a protected path lies
 * under it.
 */
export function recursiveReader(words: string[], sources?: string[]): boolean {
  const name = commandName(words[0] ?? "");
  if (Object.hasOwn(READ_ONLY, name)) return recurses(words.slice(1), READ_ONLY[name]!.recurses);
  return Object.hasOwn(RECURSIVE_OTHERS, name) ? RECURSIVE_OTHERS[name]!.recurses(optionWords(words, sources)) : false;
}

/** A command's arguments for the option reader (src/shell/options.ts): each word's text with its glob source, when the walk gave it. */
const optionWords = (words: string[], sources?: string[]): OptionWord[] => words.slice(1).map((text, k) => (sources?.[k + 1] === undefined ? text : { text, source: sources[k + 1]! }));

/** How far a command's words reach (#226 round 5). */
interface Reach {
  program: string;
  /** It recurses: the folder it runs in is read too (`grep -2 x`, `rg x`). */
  recursive: boolean;
  /** A folder it is given is read whole: it recurses, or prints the files in a folder (grep, diff, git diff). */
  whole: boolean;
  /** It follows the links inside a folder it is given (followsLinks: diff by default, ls -L, grep -R, zip ...): such a folder reaches anywhere. */
  follows: boolean;
  /** It reads the names of what it reads from a list Orchid does not see (zip -@, tar -T, an archive bsdtar reads): the option or operand, if so. */
  namesFrom?: NamesFrom;
  /** An option its allowlist lacks (src/shell/options.ts), or a value Orchid cannot judge (an rsync merge rule): what to show. */
  unjudged?: string;
  /** Files an option's value names for it to read (Other.reads: an rsync merge rule's file). */
  reads?: string[];
  /** What to change so it does not, for the refusal. */
  fix?: string;
}

function reachOf(words: string[], sources?: string[]): Reach {
  // The name remoteWords and the hook read (commandName: .cmd, .bat, .com and backslashes too), so a program's checks are found by one name.
  const name = commandName(words[0] ?? "");
  const args = optionWords(words, sources);
  const ro = Object.hasOwn(READ_ONLY, name) ? READ_ONLY[name]! : undefined;
  const other = Object.hasOwn(RECURSIVE_OTHERS, name) ? RECURSIVE_OTHERS[name]! : undefined;
  const recursive = recursiveReader(words, sources);
  const whole = recursive || ro?.reads === "contents";
  const follows = ro?.followsLinks?.(words.slice(1)) ?? other?.followsLinks?.(args) ?? false;
  const namesFrom = other?.namesFrom?.(args);
  const unjudged = other ? unjudgedOption(name, args, other) : undefined;
  const reads = other?.reads?.(args);
  const fix = ro?.followsFix ?? (typeof other?.fix === "function" ? other.fix(args) : other?.fix);
  return { program: words[0] ?? "", recursive, whole, follows, ...(namesFrom ? { namesFrom } : {}), ...(unjudged ? { unjudged } : {}), ...(reads?.length ? { reads } : {}), fix };
}

/**
 * What in a configured program's options Orchid has not judged (#226 round 8): an option its
 * allowlist lacks (`rsync -F`, `tree --info`, `tar -I`), or a value it cannot judge (an rsync merge
 * rule). Undefined when every option is judged.
 */
function unjudgedOption(name: string, args: OptionWord[], other: Other): string | undefined {
  const option = unallowedOption(name, args);
  if (option !== undefined) return `\`${name} ${option}\` (not one Orchid has judged for ${name}${name === "tar" ? ", read both as GNU tar and as bsdtar" : ""}: its options are read by an allowlist, docs/guide/authority.md)`;
  for (const read of readings(name, args)) {
    for (const o of other.valueProblem ? read.options : []) {
      // popt (rsync) drops a `=` after a short option (`-f=- x`); others keep it: each form is judged.
      const forms = o.value?.startsWith("=") ? [o.value, o.value.slice(1)] : [o.value];
      for (const value of forms) {
        const problem = other.valueProblem!(o.could, value);
        if (problem) return problem;
      }
    }
    for (const operand of other.operandProblem ? read.operands : []) {
      const problem = other.operandProblem!(operand);
      if (problem) return problem;
    }
  }
  return undefined;
}

/** The most entries a runner's start folders are walked for (handedProblem): past it, they may reach anything. */
const HANDED_CAP = 20_000;
/** A walk past HANDED_CAP or a folder linksUnder can't list. */
const UNWALKED = "\u0000unwalked";

/**
 * The walk of a runner's start folder (round 25), as named and where it leads: every link under it and
 * where each leads (real(), and its text from its folder), and what the judgment of them DEPENDS ON:
 * the start folder's spellings, every link's and every target's. A line that may change any of them
 * before the runner hands its files on makes the judgment stale (handedProblem pins them all). A
 * string: why Orchid can't walk it (past HANDED_CAP, a folder it can't list, a link that loops, a link
 * whose target is not there, which the same line may make).
 */
function handedWalk(top: string, real: string): { links: { link: string; to: [string, string | undefined] }[]; depends: string[] } | string {
  const found = [...new Set([...(linksUnder(top, HANDED_CAP) ?? [UNWALKED]), ...(real === top ? [] : (linksUnder(real, HANDED_CAP) ?? [UNWALKED]))])];
  if (found.includes(UNWALKED)) return `${top} holds more than ${HANDED_CAP} files or a folder Orchid can't list`;
  const depends = [top, real, ...spellings(top)];
  const links: { link: string; to: [string, string | undefined] }[] = [];
  for (const link of found) {
    const text = linkText(link);
    const target = tryReal(link);
    // real() follows a dangling link to where it points; undefined is a loop.
    if (target === undefined) return `${link} is a link Orchid can't follow`;
    if (!existsSync(link)) return `${link} leads to ${target}, which is not there yet, and the line may make it`;
    const to: [string, string | undefined] = [target, text === undefined ? undefined : path.resolve(path.dirname(link), text)];
    links.push({ link, to });
    depends.push(link, ...spellings(link), target, ...(to[1] === undefined ? [] : [to[1]]));
  }
  return { links, depends: [...new Set(depends)] };
}

/**
 * Whether a write meets any of `places` (round 24, 25): at, under or above one, compared by every spelling
 * of the written path (as written, its parent through real(), real-path.ts spellings) with every spelling
 * of each place. within() folds case where this file system does (pathKey). A write Orchid can't place,
 * or whose parent it can't resolve, meets them all.
 */
function writeMeets(w: Written, dir: string, places: string[]): boolean {
  if (w.made || w.unplaced || mayExpand(w.source)) return true;
  const at = expandWord(dir, expandDirs(w.source));
  if (!("paths" in at)) return true;
  return at.paths.some((q) => {
    const file = globUnescape(q);
    const base = path.basename(file);
    const parent = base === ".." || base === "." ? tryReal(file) : tryReal(path.dirname(file));
    if (parent === undefined) return true;
    const forms = [path.resolve(file), base === ".." || base === "." ? parent : path.join(parent, base), ...spellings(file)];
    return forms.some((f) => places.some((t) => within(f, t) || within(t, f)));
  });
}

/** `dir/*`, the pattern a search root is judged as: everything under it (no doubled separator after a root such as `/` or `C:\\`). */
const everythingUnder = (dir: string) => (/[\\/]$/.test(dir) ? dir + "*" : dir + path.sep + "*");

const isDirectory = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Why pathInCommand stopped at a word: `judge` flagged it (or it may reach anywhere), or it names more paths than Orchid checks. */
export interface PathHit {
  /** The word or path, as the agent wrote it or as it was found, and why. */
  what: string;
  /**
   * `reach`: `judge` flagged it or it may lead anywhere; `glob`: past MATCH_CAP or DIR_CAP (or over a
   * folder Orchid cannot list); `braces`: past BRACE_CAP; `option`: an option of a configured program
   * Orchid has not judged (round 8), reported only when nothing else is; `archive`: tar extracting,
   * listing or adding to an archive bsdtar may read as a list of names (round 10), which the owner
   * is asked about, reported only when nothing else is.
   */
  kind: "reach" | "glob" | "braces" | "option" | "archive";
  /**
   * For a hit that is not a path found to hold credentials (a folder a program follows the links in,
   * a list of names Orchid cannot see, a word read from a folder Orchid cannot follow), the whole
   * refusal, which says it may reach them, never that it does (round 9), and never calls a word a
   * path when the trouble is the folder (round 10).
   */
  sentence?: string;
}

/**
 * Recursive readers that read only the operands they are given, never the folder they run in: cp and
 * rsync without one fail (round 11). Their operands are judged as words, each from every folder.
 */
const NEEDS_OPERANDS = new Set(["cp", "rsync"]);

/**
 * The index of cp's destination (round 11): the last word, when every reading has no -t and reads
 * it as the last of two or more operands. cp writes there and follows no link in it, so a refusal for
 * following links names a source instead. -1 when there is none for sure.
 */
function cpDestination(words: string[], sources: string[]): number {
  if (programName(words[0] ?? "") !== "cp" || words.length < 3) return -1;
  const last = words.length - 1;
  const all = readings("cp", optionWords(words, sources));
  const sure = all.every(
    (read) =>
      !read.options.some((o) => o.expands || o.could.some((c) => c === "-t" || c === "--target-directory")) && read.operands.length >= 2 && read.operands.at(-1) === words[last],
  );
  return sure && !mayExpand(sources[last] ?? "") ? last : -1;
}

/**
 * The first word of a command whose program Orchid reads the options of (an option table, a
 * read-only program with an option that matters, git) that bash may turn into an option (round 11): `*` or `?x` when a file whose
 * name starts with `-` is there (`-R`, `--files0-from=x`), `{-h,a}`, `-*`. Up to a literal `--`.
 * For a program with an option table, by its tables (src/shell/options.ts expandingOption), which
 * know that `-f*` stays -f.
 */
function expandsToOption(words: string[], sources: string[]): string | undefined {
  const name = programName(words[0] ?? "");
  if (optionTables(name).length) return expandingOption(name, optionWords(words, sources));
  if (!optionsMatter(name) && name !== "git") return undefined;
  for (let k = 1; k < words.length; k++) {
    const text = words[k]!;
    const source = sources[k] ?? globEscape(text);
    if (text === "--" && !mayExpand(source)) return undefined;
    // An option whose name an expansion may still change (`-*`, `--*`); one whose `=` comes first keeps its name.
    if (text.startsWith("-") ? mayExpand(source) && !/^--?[^*?[{$`~\u0001]*=/.test(source) : mayStartWith(source, "-")) return text;
  }
  return undefined;
}

/** The refusal for a tar, bsdtar or zip word that starts with @, or may once bash expands it (round 11). */
const atSentence = (program: string, word: string, literal: boolean, tar: string) =>
  literal
    ? `\`${program} ${word}\`: bsdtar${tar} reads a word that starts with @ as an archive wherever it reads names, and an archive may be an mtree spec that lists files to read, so it may reach anything, including the owner's credentials. Orchid refuses any word that starts with @ in a tar command: name the files on the command line.`
    : `\`${word}\` in a ${program} command may expand to a name that starts with @, which ${program === "zip" ? "zip reads as a file of patterns" : `bsdtar${tar} reads as an archive that may list files to read`}, so it may reach anything, including the owner's credentials. Write ./${word} instead of ${word}.`;

/**
 * The refusal for a relative word read from a folder Orchid cannot follow (round 10): it names the
 * command, not the word, which may be no path at all (`git status`), and says how to keep the folder known.
 */
export const unknownFolderSentence = (command: string) =>
  `it cannot tell which folder \`${command}\` runs in: a cd before it may have failed or been skipped (only && waits for the cd before it), or it went somewhere Orchid cannot follow. Join the cd and the command with &&, as in \`cd <folder> && ${command}\`, or use absolute paths.`;

/**
 * The first path a command names that `judge` flags, or that reaches where Orchid cannot judge. Every
 * word of every command is a path from the folder it runs in (#226 round 5): a bare name after `cd`
 * (`cd ~ && cat .netrc`) as much as `~/.netrc`; an option's value too, after `=` (`--file=x`) or
 * attached to a short option (`-fx`, `-nfx`: each place it may start). A redirect target likewise.
 * Not grep's or rg's pattern (patternWords), which names no file (round 6). A relative word is read
 * from each folder an option moves the program to (`git -C src`, `make -C`, `tar -C`, `npm
 * --prefix`: workingDirs) as well as where it runs. A word is read as a glob source (round 7): its
 * quoted characters are literal, so `'e/[n]etrc'` is that file, judged where it leads; its unquoted
 * globs are judged by what they match on disk (expandWord). A relative path from a folder Orchid
 * cannot follow (after a `cd` in a case arm, or to a glob) may be anywhere, so it is a hit; as is a
 * folder given to a program that follows the links in it, and a program that reads the names of
 * what it reads from a list. `judge` takes a glob source (src/authority/sandbox.ts); a hit names
 * the path as text. It never throws: a word it cannot read is a hit.
 */
export function pathHitInCommand(command: string, cwd: string, judge: (p: string) => string | undefined, options: { cdpath?: boolean; /** Only a credential it finds, not one it can't rule out (the OS sandbox hides those). */ certain?: boolean } = {}): PathHit | undefined {
  let hit: PathHit | undefined;
  // An option Orchid has not judged is reported only when no path is: a credential always reads as one.
  let unjudged: PathHit | undefined;
  // tar reading an archive (round 10): asked about, so reported only when nothing refuses outright.
  let archive: PathHit | undefined;
  // The command being judged, as a refusal shows it.
  let current = "";
  const found = (what: string, kind: PathHit["kind"] = "reach", sentence?: string) => {
    if (options.certain && (kind !== "reach" || (sentence && !sentence.includes(PROCESS_WHY)))) return;
    hit ??= { what, kind, ...(sentence ? { sentence } : {}) };
  };
  /** A folder a program follows the links in: it may reach anything, though nothing there need be a credential. */
  const follows = (dir: string, reach: Reach) =>
    found(`${dir} (${reach.program} follows the links in it, which may lead anywhere${reach.fix ? `: ${reach.fix}` : ""})`, "reach", `${reach.program} follows the links in ${dir}, so it may reach anything, including the owner's credentials${reach.fix ? `: ${reach.fix}` : ""}.`);
  const win = process.platform === "win32";
  const absolute = (w: string) => w.startsWith("~") || path.isAbsolute(windowsPath(globUnescape(w)));
  /**
   * Judge one word (a glob source) as every path bash may make of it (#226): braces first
   * (`{,~/.ssh/}id_rsa`), then `~` and `~name`, each alternative a path, or a pattern judged as
   * written, by its literal part (`~/.ssh/id_*`) and by each path it matches. A folder a program
   * reads whole is judged as `<folder>/*`. A word Orchid cannot judge (too many alternatives or
   * matches, a `~name` it cannot look up, a relative path from an unknown folder) is a hit.
   */
  let view: DiskView = STEADY;
  /** The refusal for a path through a per-process link (round 16): an irregular form, with its own reason, not as a credential. */
  const processLink = (text: string, shown: string) =>
    found(`${text} (it ${PROCESS_WHY})`, "reach", `\`${shown}\` ${PROCESS_WHY}, so Orchid can't tell what it reads, and it may be the owner's credentials. Write the path from the folder the command runs in, or as an absolute path.`);
  const judgeWord =(dir: string, source: string, reach: Reach): void => {
    const alts = braceWords(source);
    if (alts === undefined) {
      found(globUnescape(source), "braces");
      return;
    }
    for (const alt of alts) {
      let w = win ? windowsWord(alt) : alt;
      if (w === undefined || w === "") continue;
      // Drive-relative: no place to judge; unplacedInCommand refuses it, after the checks that can name a place.
      if (win && driveRelativeWord(globUnescape(w))) continue;
      const shown = globUnescape(alt);
      if (dir === UNKNOWN && !absolute(w)) {
        found(`${shown} (from a folder Orchid cannot follow)`, "reach", unknownFolderSentence(current));
        continue;
      }
      // A bare name on Windows is the file Win32 makes of it: trailing dots and spaces dropped, a `:` stream its file.
      if (win && !/[\\/]/.test(w) && !/^\.+$/.test(w)) w = w.replace(/:.*$/, "").replace(/[. ]+$/, "") || w;
      // A pattern that names a per-process link (`/proc/*/cwd`) is refused for the link by its name, before
      // it is expanded (#447): past the glob cap the expansion answers with the cap instead, so the reason
      // would depend on how many processes the machine runs.
      const byName = hasGlob(w) ? expandWord(dir, w, { match: false }) : undefined;
      const link = byName && "paths" in byName ? byName.paths.map(globUnescape).find((p) => processPath(p, "read")) : undefined;
      if (link !== undefined) {
        processLink(link, shown);
        continue;
      }
      let expanded = expandWord(dir, w);
      // A glob another command of the line may change the matches of is judged by its pattern (round 15).
      if ("paths" in expanded && hasGlob(w)) {
        const pattern = expandWord(dir, w, { match: false });
        if ("paths" in pattern && pattern.paths.some((p) => view.at(globBase(p)).disturbed)) expanded = pattern;
      }
      // A link another command of the line may make there leads where Orchid can't see before it is made.
      // A link ln makes with its target written out is judged where it leads, as well as as written (round 16:
      // `ln -s dist d && ls d`); one Orchid can't follow, or one that leads through another such link, is refused.
      if ("paths" in expanded) {
        // Asked of every spelling of the path (round 19): `rr/x` with `rr -> r` on disk goes through a link the line makes at r.
        const ways = expanded.paths.map((p) => view.at(globBase(p), hasGlob(p)).through);
        const lost = expanded.paths.some((p, i) => ways[i]!.length > 0 && (hasGlob(p) || ways[i]!.some((w) => w === undefined || view.at(w.path, w.whole).linked)));
        if (lost) {
          found(`${shown} (another command on this line may make a link there, which may lead anywhere)`, "reach", `\`${shown}\` may go through a link another command on this line makes, which Orchid can't follow before it is there, so it may reach the owner's credentials. Run the command that makes the link on a line of its own first.`);
          continue;
        }
        for (const w of ways.flat()) {
          const to = globEscape(w!.path);
          if (processPath(w!.path, "read")) found(`${shown} (it leads to ${w!.path}, which ${PROCESS_WHY})`, "reach", `\`${shown}\` leads to ${w!.path}, which ${PROCESS_WHY}, so Orchid can't tell what it reads. Write the path from the folder the command runs in, or as an absolute path.`);
          else if (judge(to) || ((w!.whole || reach.whole) && judge(everythingUnder(to)))) found(`${shown} (it leads to ${w!.path} through a link another command on this line makes)`);
        }
      }
      if ("why" in expanded) {
        if (expanded.why === "home") {
          found(`${shown} (a ~name whose home folder Orchid cannot look up)`);
          continue;
        }
        if (expanded.why === "stack") {
          found(
            `${shown} (~+ and ~- are the folder the shell is in and the one it was in before, which Orchid does not follow)`,
            "reach",
            `\`${shown}\` starts with ~+ or ~-, which bash reads as the folder the shell is in now or the one it was in before. Orchid doesn't follow those, so it can't tell what ${shown} names, and it may reach the owner's credentials. Write the path from the folder the command runs in, or an absolute one.`,
          );
          continue;
        }
        // Past a cap: still judged by its literal part, so a pattern aimed at a credential reads as one.
        const unmatched = expandWord(dir, w, { match: false });
        const aimed = "paths" in unmatched ? unmatched.paths.find((p) => judge(p) || (reach.whole && judge(everythingUnder(p)))) : undefined;
        if (aimed !== undefined) found(globUnescape(aimed));
        else found(shown, braceWords(w) === undefined ? "braces" : "glob");
        continue;
      }
      for (const p of expanded.paths) {
        const text = globUnescape(p);
        // The command's own input or output: no file, and nothing under it.
        if (standardStream(text)) continue;
        // A per-process link (round 16): an irregular form, refused with its own reason, not as a credential.
        if (processPath(text, "read")) {
          processLink(text, shown);
          continue;
        }
        if (judge(p)) found(text);
        if (reach.whole && judge(everythingUnder(p))) found(text);
        if (reach.follows && (hasGlob(p) || isDirectory(text))) follows(text, reach);
      }
    }
  };
  const plain: Reach = { program: "", recursive: false, whole: false, follows: false };
  /**
   * What a runner hands the command it runs (writes.ts handed, round 22): each entry under its start
   * folders, links included, which that command follows. So every link there is judged where it leads,
   * on disk (real-path.ts linksUnder, real(), and its own text from its folder); folders Orchid can't
   * tell, a walk past HANDED_CAP, and a folder another command of the line may change are refused.
   */
  const handedProblem = (name: string, words: string[], srcs: string[], dynamic: boolean[], dirs: string[]) => {
    const args = words.slice(1).map((text, k) => ({ text, source: srcs[k + 1]!, ...(dynamic[k + 1] ? { made: true } : {}) }));
    const hands = handed(name, args);
    if (hands === undefined) return;
    const run = `\`${current}\``;
    const lost = (why: string) =>
      found(`${current} (${why})`, "reach", `${run} hands the command it runs every file under its start folders, links included, which that command follows, and ${why}, so it may reach the owner's credentials. Name the files to read, or run it on a folder that holds fewer files.`);
    if (typeof hands === "string") {
      found(`${current} (${hands})`, "reach", `${run} hands the command it runs every file under its start folders, links included, and ${hands}, so it may reach the owner's credentials. Name the folders to search.`);
      return;
    }
    for (const dir of dirs) {
      if (dir === UNKNOWN) {
        found(`${current} (in a folder Orchid cannot follow)`, "reach", unknownFolderSentence(current));
        continue;
      }
      for (const root of hands.roots) {
        const expanded = expandWord(dir, expandDirs(root.source));
        if (!("paths" in expanded)) {
          lost(`Orchid can't tell which folder \`${root.text}\` is`);
          continue;
        }
        for (const p of expanded.paths) {
          const top = globUnescape(p);
          // Round 23: a start folder that is a link is walked where it leads too (find -H, a trailing /, fd follow it).
          const real = tryReal(top);
          if (real === undefined) {
            lost(`${top} is a link Orchid can't follow`);
            continue;
          }
          const walk = handedWalk(top, real);
          if (typeof walk === "string") {
            lost(walk);
            continue;
          }
          // Round 25: what the judgment below depends on (the start folder, and every link the walk found and
          // where each leads) is pinned against the line's other commands and the runner's own writes alike.
          const moved = walk.depends.find((d) => {
            const on = view.at(d, true);
            return on.disturbed || on.linked;
          });
          if (moved !== undefined) {
            lost(`another command on this line may change ${moved} first`);
            continue;
          }
          // The runner's own commands (round 23): one that writes, links, moves or removes at, under or above
          // what the walk depended on, or somewhere Orchid can't place, makes the walk stale before the entries are handed on.
          const stale = hands.writes.find((w) => writeMeets(w, dir, walk.depends));
          if (stale !== undefined) {
            lost(`the command it runs writes ${stale.text}, which may change ${top} before its files are handed on`);
            continue;
          }
          for (const { link, to } of walk.links) {
            // A link to a folder outside the start folder (round 24): a command handed it reads that folder's links too,
            // which the walk doesn't see (`{}` as given is refused with more path after it: writes.ts HANDS).
            if (isDirectory(to[0]) && !within(to[0], real) && !within(to[0], top)) {
              lost(`${link} leads to the folder ${to[0]}, outside ${top}, whose links Orchid doesn't walk`);
              continue;
            }
            for (const t of to) {
              if (t !== undefined && (judge(globEscape(t)) || judge(everythingUnder(globEscape(t))))) {
                found(`${link} (it leads to ${t}, and ${run} hands it to the command it runs)`, "reach", `${run} hands the command it runs every file under ${top}, links included, and ${link} leads to ${t}, which holds or may reach the owner's credentials. Name the files to read.`);
                break;
              }
            }
          }
        }
      }
    }
  };
  try {
    // What the other commands of the line may do to the disk (round 15): the same reading as the hook's.
    const line = new LineDisk(command, cwd, options).tracker();
    walkCommands<true>(
      command,
      cwd,
      (words, at, _depth, dynamic, _patterns, sources) => {
        view = line.visit(at);
        current = words.join(" ").slice(0, 80);
        // Each word's glob source for the option reader: a word Orchid made (xargs' input) may be anything.
        const srcs = words.map((w, k) => (dynamic[k] && !mayExpand(sources[k] ?? textSource(w)) ? "*" : (sources[k] ?? globEscape(w))));
        const reach = reachOf(words, srcs);
        const dirs = workingDirs(words, at.dir, srcs);
        const skip = patternWords(words, srcs);
        const name = programName(words[0] ?? "");
        // cp's destination is written, not read: the links in it are not followed (round 11).
        const dest = cpDestination(words, srcs);
        const judgeAll = (source: string, k?: number) => {
          for (const dir of dirs) judgeWord(dir, source, k !== undefined && k === dest ? { ...reach, follows: false } : reach);
        };
        // bsdtar reads an archive as an mtree spec when it is one, whose entries name files to read.
        const tar = name === "tar" ? " (`tar` may be bsdtar, as on macOS and Windows)" : "";
        // A word bash may turn into one that starts with @ or - (round 11: `tar -cf o.tar *` with a file
        // named @spec or -h there), before the words: its paths and folders do not say what it becomes.
        // A word past the brace cap is refused as one below.
        const over = words.some((w, k) => k > 0 && braceWords(srcs[k]!) === undefined);
        const option = over ? undefined : expandsToOption(words, srcs);
        const list = reach.namesFrom;
        if (over) {
          // Refused below, with the brace cap's reason.
        } else if (list?.kind === "at" && !list.literal) found(`${words[0]} ${list.what} (it may expand to a word that starts with @)`, "reach", atSentence(words[0]!, list.what, false, tar));
        else if (option !== undefined) found(`${words[0]} ${option} (it may expand to an option)`, "reach", expandAdvice(words[0]!, option, "option"));
        let operands = false;
        // A word that names another host (rsync's `host:path`) is read there, not here: refused or asked as remote, never judged as a path (remote.ts, #317).
        const local = localPathWords(words, srcs);
        for (const [k, word] of words.entries()) {
          if (k === 0 || skip.has(k)) continue;
          const w = expandDirs(sources[k] ?? globEscape(word));
          if (!operands && word === "--") {
            operands = true;
            continue;
          }
          if (!operands && /^-./.test(w)) {
            // An option: the value it carries, after `=` or attached to a short option, is judged like an operand.
            if (w.startsWith("--")) {
              if (w.includes("=")) judgeAll(w.slice(w.indexOf("=") + 1));
            } else for (let j = 2; j < w.length; j++) judgeAll(w.slice(j));
            continue;
          }
          // An operand on another host is read there (an option word is judged above in every reading).
          if (!local(word)) continue;
          judgeAll(w, k);
          // `name=value` (make, dd if=...): the value too.
          if (w.includes("=") && !/^[/~{]/.test(w)) judgeAll(w.slice(w.indexOf("=") + 1));
          // zip reads the patterns of an `@file` in a -i/-x list from that file; bsdtar (and `tar`, which
          // may be bsdtar) reads the archive `@x` names: each is judged as the path after the @.
          // A word bash may expand into one (`*`, `[@]x`, round 11) is refused instead: which path follows the @ is not known.
          if (/^(zip|tar|bsdtar)$/.test(name) && mayStartWith(w, "@")) {
            if (!mayExpand(w)) judgeAll(w.slice(1));
            else if (name === "zip") found(`${words[0]} ${word} (it may expand to a word that starts with @)`, "reach", atSentence(words[0]!, word, false, ""));
          }
        }
        // Files an option's value names for it to read (an rsync merge rule's, #317 review): judged as paths.
        for (const file of reach.reads ?? []) judgeAll(globEscape(file));
        // After the words, so a path a list or archive names (`@in/netrclink`) is what a refusal shows.
        if (list?.kind === "list") {
          found(`${words[0]} ${list.what} (it reads the names of the files it reads from a list Orchid cannot see: name the files on the command line)`, "reach", `\`${words[0]} ${list.what}\` reads the names of the files it reads from a list Orchid cannot see, so it may reach anything, including the owner's credentials: name the files on the command line.`);
        } else if (list?.kind === "at") {
          found(`${words[0]} ${list.what} (bsdtar reads it as an archive, which may be an mtree spec naming files to read)`, "reach", atSentence(words[0]!, list.what, list.literal === true, tar));
        } else if (list) {
          archive ??= {
            what: `${words[0]} ${list.what}`,
            kind: "archive",
            sentence: `\`${words[0]} ${list.what}\` needs the owner's yes: tar may read a list of names from the archive${tar}. bsdtar reads an archive that is an mtree spec as a list of files to read, which may be anywhere.`,
          };
        }
        // A runner's `{}` (round 22): every entry under its start folders, which the command it runs follows.
        handedProblem(name, words, srcs, dynamic, dirs);
        // Files named inside option values and scripts (round 29): a table's file options (`grep -f k`,
        // `--file=k`, `-fk`) and the files a sed script reads or writes (`1r k`, `w k`), each judged as a path.
        for (const f of optionFiles(name, words.slice(1).map((text, k) => ({ text, source: srcs[k + 1]! })))) judgeAll(globEscape(f));
        if (name === "sed") {
          const sedArgs = words.slice(1).map((text, k) => ({ text, source: srcs[k + 1]! }));
          const reads = sedReads(sedArgs);
          if (typeof reads === "string") found(`${current} (${reads})`, "reach", `\`${current}\`: ${reads}`);
          else for (const f of [...reads, ...(sedScriptWritesOf(sedArgs) ?? [])]) judgeAll(globEscape(f));
        }
        if (reach.unjudged) unjudged ??= { what: reach.unjudged, kind: "option" };
        // A recursive reader given no folder reads where it runs (`rg token`, `cd ~ && grep -2 token`),
        // and where an option moves it (`git -C ~ grep --no-index`): each such folder is judged.
        if (reach.recursive && !NEEDS_OPERANDS.has(name)) {
          for (const dir of dirs) {
            if (dir === UNKNOWN) found(`${words[0]} (in a folder Orchid cannot follow)`, "reach", unknownFolderSentence(current));
            else if (judge(everythingUnder(globEscape(dir)))) found(dir);
            if (reach.follows) follows(dir === UNKNOWN ? "." : dir, reach);
          }
        }
        return undefined;
      },
      () => undefined as unknown as true,
      0,
      (r, at) => {
        view = line.redirect();
        current = `${r.op} ${r.target.text}`.slice(0, 80);
        judgeWord(at.dir, expandDirs(r.target.source ?? textSource(r.target.text)), plain);
        return undefined;
      },
      undefined,
      options,
    );
    // On Windows the walker reads an unquoted `C:\Users\x` as Git Bash does (`C:Usersx`, a drive-relative
    // path it cannot place), yet the agent named C:\Users\x, and a program handed the text as written
    // (cmd, PowerShell) reads that file. So each drive path in the text is judged as written too (#180).
    // The folder variables are expanded there first (`$APPDATA\orchid\env`, which Git Bash reads as `$APPDATAorchidenv`).
    if (win) for (const m of expandDirs(command).matchAll(/(?<![^\s'"=<>|;&(])[A-Za-z]:[\\/][^\s'"|;&<>()]*/g)) if (judge(m[0])) found(m[0]);
  } catch (err) {
    // The design rule: a check that cannot read a command never lets it through, and never throws.
    found(`the command (Orchid could not read it: ${(err as Error).message})`);
  }
  return hit ?? (options.certain ? undefined : unjudged) ?? archive;
}

/** pathHitInCommand's word or path, for the checks that only need to know whether there is one. */
export function pathInCommand(command: string, cwd: string, judge: (p: string) => string | undefined, options: { cdpath?: boolean; certain?: boolean } = {}): string | undefined {
  const hit = pathHitInCommand(command, cwd, judge, options);
  return hit?.kind === "option" || hit?.kind === "archive" ? undefined : hit?.what;
}

/** Why a write into writeDeniedPaths is refused: `hit` is the folder it falls in. */
const WRITE_DENIED_REASON = (p: string, hit: string, env?: NodeJS.ProcessEnv) =>
  orchidStateDirs(env).includes(hit)
    ? `Orchid denied this: ${p} is in Orchid's machine state (${hit}), which only Orchid writes.`
    : appMenuDirs(env).includes(hit)
      ? `Orchid denied this: ${p} is in the app menu's folder, whose entries run commands as the owner. No agent changes it.`
      : `Orchid denied this: ${p} is among Orchid's private files (${hit}), which only Orchid writes.`;

/** The folders an agent's work must keep reaching, so a secrets file beside them is denied by name, not its whole folder (#303). */
function reachable(context: PermissionContext, config: OrchidConfig): string[] {
  const extraWrite = config.agentSandbox?.extraWrite ?? [];
  // The places the sandbox plan keeps reachable (agentReach), plus this agent's own.
  const project = context.root ? agentReach(context.root, projectWritable(context.root, extraWrite)) : extraWrite.map((p) => expandHome(p));
  return [...project, context.worktree, context.cwd].filter((p): p is string => !!p);
}

const READERS = READ_TOOLS;

/**
 * What a reading tool reaches, as [what the agent wrote, the glob source judged] (#226). Read
 * and LS name one path, literal whatever it holds (`e/[n]etrc` is that file); one written `~/x`
 * is judged as the home folder's and as the folder named `~` in the working folder. Grep and Glob
 * search a folder and everything under it (hidden folders too), so the folder (literal) is judged
 * as the pattern `<folder>/*`: refused when it is a protected path, is inside one, or holds one.
 * Glob's pattern is judged as well, from that folder or, when absolute, as it is (by its literal
 * part, so `/**` holds every protected path, and by its matches on disk), each brace alternative
 * on its own. Undefined for a pattern Orchid cannot judge (too many alternatives or matches).
 */
function readTargets(tool: string, input: Record<string, unknown>, cwd: string): [string, string | undefined][] {
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const home = (p: string) => p === "~" || p.startsWith("~/") || p.startsWith("~" + path.sep);
  /** The literal paths a tool's path may be: as given from the working folder, and the home folder's when written `~/`. */
  const places = (p: string): string[] => (path.isAbsolute(p) ? [p] : home(p) ? [path.join(homedir(), p.slice(2)), cwd + path.sep + p] : [cwd + path.sep + p]);
  if (tool === "Grep" || tool === "Glob") {
    const given = str(input.path);
    const roots = given ? places(given) : [cwd];
    const out: [string, string | undefined][] = roots.map((r) => [given ?? r, everythingUnder(globEscape(r))]);
    const pattern = tool === "Glob" ? str(input.pattern) : undefined;
    if (pattern) {
      // Each brace alternative on its own (`{src,../../.ssh}/*`), from the root or as written when absolute,
      // and its matches on disk too (#226 round 6), up to a `**`: the tool lists names and does not follow links.
      // A pattern written `~/...` is read as the home folder's and as a folder named `~`.
      const sources = [toolPattern(pattern), ...(pattern.startsWith("~") ? [LIT + toolPattern(pattern)] : [])];
      for (const root of roots) {
        for (const source of sources) {
          const alts = expandWord(root, source, { names: true });
          if ("paths" in alts) for (const alt of alts.paths) out.push([pattern, alt]);
          else {
            // Past a cap: still judged by its literal part first, so a pattern aimed at a credential reads as one.
            const unmatched = expandWord(root, source, { match: false });
            if ("paths" in unmatched) for (const alt of unmatched.paths) out.push([pattern, alt]);
            out.push([pattern, undefined]);
          }
        }
      }
    }
    return out;
  }
  const target = str(input.file_path) ?? str(input.path) ?? str(input.notebook_path);
  return target ? places(target).map((t) => [target, globEscape(t)]) : [];
}

/** A name as a refusal shows it: a control character (a quoted \u0001 in a file name) written visibly, never raw. */
const readable = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** The refusal for a word or pattern that names more paths than Orchid checks: not a credential event, so it raises no alert. */
const overReason = (shown: string, kind: "glob" | "braces", what = readable(shown)) =>
  kind === "braces"
    ? `Orchid denied this: ${what} expands to more than ${BRACE_CAP} paths, more than Orchid checks; name the folders one by one, or use the Grep/Glob tool.`
    : `Orchid denied this: the glob ${what} matches more than ${MATCH_CAP} entries (or reads more than ${DIR_CAP} folders, or one Orchid cannot list); name the folder or use the Grep/Glob tool.`;

export function decidePermission(tool: string, input: Record<string, unknown>, context: PermissionContext, config: OrchidConfig): PermissionDecision {
  // One look at the disk for the whole decision (real-path.ts oneLook, #442).
  return checkedDecision<PermissionDecision>(() => decision(tool, input, context, config), reason => ({ allow: false, reason }));
}

function decision(tool: string, input: Record<string, unknown>, context: PermissionContext, config: OrchidConfig): PermissionDecision {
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
    // Other processes' environments hold their session keys and secrets: no read tool goes there. Decided
    // by names, before anything reads the disk (#447), and it refuses before the glob cap does, so a host
    // with more than MATCH_CAP processes gives the same reason. A credential still speaks first, but a path
    // it cannot resolve (a live process's cwd or root link, which real() refuses to follow) is no hit when
    // this rule refuses the call anyway: that fallback would make the reason depend on which PIDs exist.
    const proc = readToolProcessProblem(tool, input, context.cwd ?? context.root ?? process.cwd());
    const credential = credentialJudge(extraDeny, undefined, [], context.env, reachable(context, config), proc ? "pass" : "hit");
    let targets: [string, string | undefined][];
    try {
      targets = readTargets(tool, input, context.cwd ?? context.root ?? process.cwd());
    } catch (err) {
      // Never throws (the design rule): what Orchid cannot read is refused.
      return { allow: false, reason: `Orchid denied this: it could not read which paths this reaches (${(err as Error).message}), so it may reach the owner's credentials, which no agent reads.` };
    }
    for (const [target, judged] of targets) {
      const hit = judged === undefined ? undefined : credential(judged);
      if (hit) return { allow: false, reason: `Orchid denied this: ${readable(target)} ${tool === "Grep" || tool === "Glob" ? "reaches" : "holds"} the owner's credentials (${readable(hit)}), which no agent reads.` };
    }
    if (proc) return { allow: false, reason: proc };
    const over = targets.find(([, judged]) => judged === undefined);
    if (over) return { allow: false, reason: overReason(over[0], braceWords(over[0]) === undefined ? "braces" : "glob") };
  }
  if (SESSION_TOOLS.includes(tool)) return { allow: false, reason: `Orchid denied this: ${tool} reaches the owner's other Claude Code work. Leave word for a stream's workers with \`${config.hookCommand} stream note\`.` };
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
    const denied = target ? writeDeniedPath(path.isAbsolute(target) ? target : (context.cwd ?? context.root ?? process.cwd()) + path.sep + target, context.env, undefined, reachable(context, config)) : undefined;
    if (denied) return { allow: false, reason: WRITE_DENIED_REASON(target, denied, context.env) };
    const problem = context.root ? editProblem({ kind: worker ? "worker" : "orchestrator", tool, input, root: context.root, worktree: worker ? context.worktree : undefined, tmp: worker ? context.tmp : undefined }) : undefined;
    return problem ? { allow: false, reason: `Orchid denied this edit: ${problem}` } : { allow: true };
  }

  // Only the orchestrator spawns workers; the PreToolUse hook checks the ledger entry.
  if (tool === "Agent" || tool === "Task") {
    if (worker) return { allow: false, reason: "Workers do not spawn their own subagents." };
    // Project settings come from the session's folder and the project root (src/models/subagent.ts).
    const dirs = [context.cwd, context.root].filter((d): d is string => Boolean(d));
    const refusal = spawnModelRefusal(config, tool, input, { dirs, env: context.env ?? process.env });
    return refusal ? { allow: false, reason: refusal } : { allow: true };
  }

  if (tool === "Bash") return bashDecision(String(input.command ?? ""), context, config);

  return {
    allow: false,
    reason: `Orchid does not allow the ${tool} tool in supervised sessions. The human can allow it with allowedTools in orchid.config.json.`,
  };
}

/**
 * What the owner is asked about a tar command that reads an archive (round 11): in plain words, with
 * no tar jargon, since the owner may not know what an mtree spec is. `mode` is the tar option that
 * reads it (`tar -x`, `bsdtar --list`, ...), and each mode says what it really risks (round 12, checked
 * with bsdtar 3.8.8): unpacking a crafted archive copies the files it names into a folder the agent
 * reads; listing one prints only the names written in it; appending or updating reads the archive only
 * as tar (bsdtar refuses any other format there), and adds the files the command names, which Orchid
 * judged. `place` is the folder the command runs in, the question's `In:` line.
 */
export const UNSEEN_ASK = (mode: string, place: string): { what: string; risk: string; recommend: "Allow" | "Deny"; why: string } => {
  const option = mode.split(" ").at(-1) ?? "";
  if (/^(-t|--list)$/.test(option)) {
    return {
      what: "lists the files in an archive",
      risk: "prints the names of the files in an archive Orchid can't look inside",
      recommend: "Allow",
      why: "Listing copies nothing. On macOS and Windows tar can read a crafted archive as a list of other files, and then it prints only their names.",
    };
  }
  if (/^(-r|-u|--append|--update)$/.test(option)) {
    return {
      what: /^(-u|--update)$/.test(option) ? "updates files in an archive" : "adds files to an archive",
      risk: "adds the files it names to an archive Orchid can't look inside",
      recommend: "Allow",
      why: "Only the files named in the command go in, and Orchid checked them; the archive itself may hold anything already.",
    };
  }
  return {
    what: "unpacks an archive; on macOS and Windows, tar can treat a crafted archive as a list of files to copy",
    risk: `may copy files from anywhere on this computer, such as your SSH keys, into ${place}, where the agent can read them`,
    recommend: "Deny",
    why: "Orchid can't see what the archive contains. Allow it only if you know where the archive came from.",
  };
};

/**
 * What the shell policy allowed still passes two more checks: credential paths, destructive
 * commands (any mode) and, in restricted mode, the owner's yes for anything past the read-only list.
 */
/**
 * What the credential check finds in a command (pathHitInCommand with the credential judge), from where
 * it runs; and `named`, the first path the command names that IS a credential path or lies inside one
 * (`~/.ssh/id_rsa`), as against one that only holds one (a folder above it, a drive root) or may reach one
 * (a path Orchid can't resolve, a link it follows). Only a named one outranks the policy's reason (#317 review).
 */
function credentialHit(command: string, worker: boolean, context: PermissionContext, config: OrchidConfig): { secret: PathHit | undefined; named?: string } {
  const place = (worker ? context.worktree : undefined) ?? context.root;
  const cwd = context.cwd ?? place ?? ".";
  const allowedRead = [path.join(homedir(), ".local", "share", "orchid", "app")];
  const extra = config.agentSandbox?.extraDenyRead ?? [];
  // Every session starts without CDPATH, restricted ones too (src/supervisor/supervisor.ts; guarded by
  // test/supervisor/session-env-cdpath.test.ts), and Claude Code's shell snapshot does not export it:
  // a bare `cd src` is the folder src here in every mode (round 10). A command that names CDPATH is
  // still read as maybe setting it (src/shell/walk.ts walkCommands).
  const judge = credentialJudge(extra, undefined, allowedRead, context.env, reachable(context, config));
  let named: string | undefined;
  const secret = pathHitInCommand(command, cwd, (p) => {
    const hit = judge(p);
    const file = globUnescape(p);
    // A hit that is the word itself is one Orchid could not resolve (judgeAgainst), unless the word is the credential
    // path exactly, whose own files are judged that path too: only then does it name one.
    const exact = hit === file && judge(globEscape(file + path.sep + "x")) === file;
    if (hit !== undefined && named === undefined && (hit !== file || exact) && !hasGlob(p) && path.isAbsolute(file) && path.isAbsolute(hit) && within(file, hit)) named = file;
    return hit;
  }, { certain: context.sandboxed });
  return { secret, ...(named !== undefined ? { named } : {}) };
}

/** The refusal for a credential the command reaches (`what`: the word or path; `sentence`: a reason of its own). */
function credentialRefusal(what: string, sentence?: string): PermissionDecision {
  if (sentence) return { allow: false, reason: `Orchid denied this command: ${readable(sentence)}` };
  return { allow: false, reason: `Orchid denied this command: it names ${readable(what)}, which holds or may reach the owner's credentials (a folder or pattern is judged by everything under it, and every word as a path from where the command runs). No agent reads them.` };
}

function beyondPolicy(command: string, worker: boolean, context: PermissionContext, config: OrchidConfig): PermissionDecision {
  const place = (worker ? context.worktree : undefined) ?? context.root;
  const cwd = context.cwd ?? place ?? ".";
  const reach = reachable(context, config);
  const { secret } = credentialHit(command, worker, context, config);
  if (secret?.kind === "glob" || secret?.kind === "braces") return { allow: false, reason: overReason(secret.what, secret.kind) };
  if (secret?.kind === "reach") return credentialRefusal(secret.what, secret.sentence);
  const denied = pathInCommand(command, cwd, (p) => writeDeniedPath(p, context.env, undefined, reach), { certain: context.sandboxed });
  if (denied) return { allow: false, reason: WRITE_DENIED_REASON(readable(denied), writeDeniedPath(denied, context.env, undefined, reach) ?? "", context.env) };
  const unplaced = unplacedInCommand(command, cwd);
  if (unplaced) return { allow: false, reason: `Orchid denied this command: ${unplaced} is a drive-relative path, resolved from that drive's own current folder, which Orchid cannot see. Git Bash reads an unquoted \\ as an escape (C:\\Users becomes C:Users): quote the path or write it with forward slashes.` };
  // An option of a configured program Orchid has not judged (#226 round 8): no credential event.
  // Restricted mode asks the owner, after the checks that refuse outright; otherwise it is refused.
  const unjudged = secret?.kind === "option" ? readable(secret.what) : undefined;
  if (unjudged && !(context.restricted && place)) return { allow: false, reason: `Orchid denied this command: it uses ${unjudged}. Use the options Orchid knows for it, or another way.` };
  // tar extracting, listing or adding to an archive (round 10, the owner's decision): the owner is asked, in every mode.
  const archive = secret?.kind === "archive" ? secret : undefined;
  const archiveAsk = (): PermissionDecision =>
    place
      ? {
          allow: false,
          reason: readable(archive!.sentence!),
          ask: { kind: "unseen", command, ...UNSEEN_ASK(archive!.what, cwd), place },
        }
      : { allow: false, reason: `Orchid denied this command: ${readable(archive!.sentence!)}` };
  if (context.root && context.state) {
    const d = destructiveCommand(command, { root: context.root, worktree: worker ? context.worktree : undefined, cwd, base: baseOf(config), state: context.state, unlisted: context.sandboxed && worker ? (p) => !config.workerBash.includes(p) : undefined, ownTmp: worker ? context.tmp : undefined });
    if (d?.class === "never") return { allow: false, reason: `Orchid denied this command: ${d.problem}` };
    if (d?.class === "archive") {
      return { allow: false, reason: `Orchid: files are archived, never deleted. Ask the owner instead: \`${config.hookCommand} archive ${d.paths.slice(0, 5).join(" ")} --reason "..."\`. They move to .archive/ once approved.` };
    }
    if (d?.class === "ask") {
      const recommend = d.ownWork ? "Allow" : "Deny";
      return {
        allow: false,
        reason: `\`${commandExcerpt(command, 200)}\` ${d.what}; it needs the owner's yes.`,
        ask: {
          kind: "destructive",
          command,
          what: d.what,
          risk: destructiveRisk(d.kind),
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
    if (archive) return archiveAsk();
    if (unjudged) {
      // The option as the command has it (`tar -I`), named in each line of the question.
      const option = unjudged.replace(/ \(.*$/s, "");
      return {
        allow: false,
        reason: `In restricted mode \`${commandExcerpt(command, 200)}\` needs the owner's yes: it uses ${unjudged}.`,
        ask: {
          kind: "restricted",
          command,
          what: `uses ${option}`,
          risk: `uses ${option}, which Orchid hasn't checked and which may read files or run programs Orchid can't see`,
          recommend: "Deny",
          why: `Orchid can't tell what ${option} reads or runs.`,
          place,
        },
      };
    }
    if (t.tier === "ask") {
      return {
        allow: false,
        reason: `In restricted mode \`${commandExcerpt(command, 200)}\` needs the owner's yes.`,
        ask: { kind: "restricted", command, what: t.what, risk: t.risk, recommend: t.recommend, why: t.why, place },
      };
    }
  }
  if (archive) return archiveAsk();
  return { allow: true };
}

/**
 * The programs a role's Bash may run with any arguments: the judge's list, and the one the
 * orchestrator's prompt states (src/orchestrator/prompt.ts), so the two cannot drift (#495).
 * Read-only programs (READ_ONLY_NAMES) run beside these with safe arguments.
 */
export function bashPrograms(config: OrchidConfig, role: "worker" | "orchestrator", skill = false): string[] {
  return [...new Set([config.hookCommand, "orchid", ...(role === "worker" ? config.workerBash : config.orchestratorBash), ...(skill ? (config.skillBash ?? []) : [])])];
}

/**
 * Whether the OS sandbox is the control for a session in `dirs` (docs/decisions/2026-12-11-sandboxed-workers-run-any-program.md):
 * no settings let its commands out of the sandbox, and the owner took no program off
 * workerBash (narrowedWorkerBash; a narrowed list is what workers run, in every mode). Otherwise every check is strict.
 */
export const sandboxIsControl = (config: OrchidConfig, dirs: string[], env: NodeJS.ProcessEnv | undefined) =>
  process.platform !== "win32" && !narrowedWorkerBash(config).length && !sandboxLoosened(dirs, env).length;

/**
 * THE judgment of a Bash line (round 27), for a line the agent runs and for each command a runner on
 * it runs (find -exec, fd -x): the allowlist and the hook's checks (judgeBash), then credentials,
 * protected paths, the options Orchid judges, the owner's asks (beyondPolicy). A runner's command is
 * judged as a line of its own by this same function (runnerDecision), so it is never judged by less.
 */
function bashDecision(command: string, context: PermissionContext, config: OrchidConfig): PermissionDecision {
  const worker = Boolean(context.agentId);
  // Same rule as the PreToolUse hook, in case the project's hooks are not installed.
  const kind = gateMode(config, "unwrapped_run") === "block" ? unwrappedKind(command, config) : undefined;
  if (kind) return { allow: false, reason: wrapAdvice(command, kind, config.hookCommand, context.task) };
  const prefixes = bashPrograms(config, worker ? "worker" : "orchestrator", !!context.skill);
  // Only a worker writes with redirects, and only in its own worktree; the orchestrator writes through the hook-guarded tools.
  const anyProgram = Boolean(context.sandboxed && worker && context.worktree);
  const writable = context.root ? [agentCacheDir(context.root), ...workerTmpRoots(), ...(config.agentSandbox?.extraWrite ?? []).map((p) => expandHome(p))] : [];
  const verdict = judgeBash(command, { prefixes, worktree: worker ? context.worktree : undefined, cwd: context.cwd, root: context.root, base: baseOf(config), remote: remoteOf(config), sandboxed: context.sandboxed, anyProgram, writable }, worker);
  // A credential path the line names is the reason shown, ahead of the policy's (a write's landing, an alternate data
  // stream). One a word only holds or may reach (a drive root, a path Orchid can't resolve) keeps the policy's reason.
  if (!verdict.ok) {
    const { named } = credentialHit(command, worker, context, config);
    if (named !== undefined) return credentialRefusal(named);
    const role = worker ? "worker" : "orchestrator";
    const lists = `${context.skill ? "skillBash, for the commands skills run, or " : ""}${worker ? "workerBash" : "orchestratorBash"}`;
    // One refused part stops the whole line (#495): say so. A program that isn't allowed is named, with the one
    // config list that fixes it; a refused argument or redirect keeps its own short problem, which says what to change.
    const ran = verdict.program ? `Orchid refused \`${verdict.program}\`, so none of this line ran` : "Orchid refused this line, so none of it ran";
    const hint = verdict.program && !anyProgram ? ` The owner can add programs in orchid.config.json (${lists}).` : "";
    const safe = redactSecrets(command);
    const shown = `${safe.slice(0, 80)}${safe.length > 80 ? "..." : ""}`;
    return {
      allow: false,
      reason:
        `${ran} (${role}): \`${commandExcerpt(command, 200)}\`. ${verdict.problem}` +
        (anyProgram ? "" : ` Allowed: ${prefixes.join(", ")}, and the read-only ${READ_ONLY_NAMES.join(", ")}; joined with &&, || or ;, and piped into read-only programs.${hint}`),
      alert: verdict.program ? `${ran} (${role}: \`${shown}\`).${hint}` : `${ran} (${role}: \`${shown}\`). ${verdict.problem}`,
    };
  }
  // A runner's commands first: one the owner would be asked about alone is refused, never asked about with the line.
  return runnerDecision(command, context, config) ?? beyondPolicy(command, worker, context, config);
}

/**
 * A word as shell text that bash reads back as the same word (runnerDecision): what the glob source marks
 * literal, and any character bash would read as syntax, escaped; a glob, a brace or `~` left as written.
 */
function shellWord(source: string): string {
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === LIT) {
      const next = source[++i];
      if (next !== undefined) out += `\\${next}`;
    } else out += /[\w/.,:@%+=*?[\]{}~^!-]/.test(c) ? c : `\\${c}`;
  }
  return out === "" ? "''" : out;
}

/** The files sed writes, by the one table of writes (writes.ts WRITERS sed): for the callback's path judgment (round 29). */
function sedScriptWritesOf(args: { text: string; source: string }[]): string[] | undefined {
  const w = programWrites("sed", args);
  return typeof w === "string" ? undefined : w.map((x) => x.text);
}

/**
 * Each command a runner on the line runs (find -exec, fd -x; writes.ts runnerCommands), judged by
 * bashDecision as a line of its own (round 27), from the folder the runner runs in. One the owner would
 * be asked about alone is refused: it runs once for each file found, and Orchid can't ask about each.
 * Undefined when every one is allowed.
 */
function runnerDecision(command: string, context: PermissionContext, config: OrchidConfig): PermissionDecision | undefined {
  const runs: { text: string; dir: string }[] = [];
  let why: string | undefined;
  try {
    walkCommands<true>(
      command,
      context.cwd ?? context.root ?? UNKNOWN,
      (words, at, _depth, dynamic, _patterns, sources) => {
        const found = runnerCommands(words[0] ?? "", words.slice(1).map((text, k) => ({ text, source: sources[k + 1] ?? globEscape(text) })));
        if (found === undefined) return undefined;
        if (typeof found === "string") why ??= found;
        else if (dynamic.some(Boolean)) why ??= `\`${words[0]}\` runs a command with a word bash rewrites, which Orchid can't judge as a command of its own. Write the command out.`;
        else
          for (const run of found) {
            // Run from each found file's folder (round 28: -execdir, -okdir): a relative word names a place Orchid can't judge.
            const unplaced = run.cwd === "found" ? [{ text: run.program, source: globEscape(run.program) }, ...run.args].find((w, k, all) => foundFolderWord(run.program, w, k, all.slice(0, k)))?.text : undefined;
            if (unplaced !== undefined) why ??= `\`${words[0]}\` runs \`${run.program}\` from each found file's folder, which Orchid can't name before it runs, so \`${unplaced}\` may name any file there or above it. Use -exec instead, or write paths in full (absolute).`;
            runs.push({ text: [run.program, ...run.args.map((a) => shellWord(a.source))].map((w, k) => (k === 0 ? shellWord(globEscape(w)) : w)).join(" "), dir: at.dir });
          }
        return undefined;
      },
      () => undefined as unknown as true,
    );
  } catch (err) {
    why ??= `Orchid could not read the commands it runs (${(err as Error).message})`;
  }
  if (why) return { allow: false, reason: `Orchid denied this command: ${why}` };
  for (const run of runs) {
    const d = bashDecision(run.text, { ...context, cwd: run.dir === UNKNOWN ? undefined : run.dir }, config);
    if (d.allow) continue;
    if (d.ask) return { allow: false, reason: `Orchid denied this command: it runs \`${commandExcerpt(run.text, 120)}\` once for each file it finds, and that command needs the owner's yes, which Orchid can't ask for each run. Run \`${commandExcerpt(run.text, 120)}\` on its own, so the owner can be asked.` };
    return { allow: false, reason: `Orchid denied this command: it runs \`${commandExcerpt(run.text, 120)}\`, which Orchid refuses on its own. ${d.reason}` };
  }
  return undefined;
}

/** The refused input for the ledger: whole up to 2000 characters, so the reason never quotes a part the record cut off (#617), and a cut is marked. */
export function summarizeInput(input: Record<string, unknown>): string {
  const text = redactSecrets(typeof input.command === "string" ? input.command : JSON.stringify(input));
  return text.length > 2000 ? `${text.slice(0, 2000)}… (${text.length - 2000} more characters)` : text;
}

// Keep the agent's own line intact when it fits. A cut can hide the @ that identifies a URL password.
function commandExcerpt(command: string, limit: number): string {
  return command.length <= limit ? command : redactSecrets(command).slice(0, limit);
}
