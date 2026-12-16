import { commandPreview } from "../ledger/redact.js";
import { commitAt, commits, remoteBranchesWith, treeFiles } from "../git/gate-read.js";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { worktreesRoot } from "../git/admin.js";
import os from "node:os";
import path from "node:path";
import { commandName } from "../shell/command-name.js";
import { mayExpand, mayStartWith } from "../shell/glob.js";
import { ANY_VARIABLE, assignedVariables, driveRelative, UNKNOWN, walkCommands, windowsPath } from "../shell/walk.js";
import { gitSubcommand, parseGitArgs } from "./git-args.js";
import { tryReal } from "./real-path.js";
import { LINE_BREAK } from "../text/lines.js";
import { localPathWords } from "./remote.js";
import { argsOf } from "./line-disk.js";
import { onlyNoLinkOptions, programWrites } from "./writes.js";

/**
 * Commands that lose work for good (owner: "I've seen agents go 'sorry but I can't continue
 * working on this project because I deleted it'"), one class for every mode, sandboxed or not.
 * Three kinds: deleting files that hold uncommitted work, discarding uncommitted changes, and
 * editing history. Each such command is asked of the owner, one question per invocation, and runs
 * only after Orchid saved an undo point; a few are never allowed (deleting the worktree or the
 * project itself, anything outside the agent's own place).
 *
 * This reads the command, so it is the first layer only: `node -e`, a test script or a git alias
 * deletes past it. The guarantee is the snapshot taken before every agent command
 * (src/backup/snapshot.ts), which does not depend on reading anything.
 */

export type DestructiveKind = "delete" | "discard" | "history";

/** What a destructive command does, as the owner's question says it (src/authority/approval.ts): one wording for every caller. */
export const destructiveRisk = (kind: DestructiveKind) => (kind === "history" ? "rewrites or deletes git history" : kind === "discard" ? "throws away uncommitted work" : "deletes work for good");

export type DestructiveVerdict =
  | { class: "never"; kind: DestructiveKind; problem: string }
  /** Tracked files in the main checkout: the archive flow (src/archive). */
  | { class: "archive"; paths: string[] }
  | { class: "ask"; kind: DestructiveKind; what: string; lost: string[]; ownWork: boolean };

/** What Orchid knows about the place the command runs in, from the latest snapshot (src/backup). */
export interface WorkState {
  /** Paths (relative to the boundary) with uncommitted changes: modified, deleted or untracked and not ignored. */
  changed: { path: string; status: "M" | "D" | "A" }[];
  /** Whether `rel` (or something under it) is tracked at HEAD. */
  tracked(rel: string): string[];
  /** One-line commits a ref range holds (`a..b`), for what a history edit drops. */
  commits(range: string): string[];
  /** Whether HEAD is on a remote branch already (pushed). */
  headPushed(): boolean;
  /** The branch the boundary has checked out. */
  branch?: string;
  /** Whether a stash exists. */
  hasStash(): boolean;
}

export interface DestructiveScope {
  /** The main checkout. */
  root: string;
  /** The agent's worktree; the orchestrator's place is the main checkout. */
  worktree?: string;
  cwd?: string;
  base: string;
  tmp?: string;
  state: WorkState;
  /** Set for a sandboxed worker: whether it runs `program` only because any program runs there. Restricted mode refuses it outright. */
  unlisted?: (program: string) => boolean;
  /** A worker's own temp folder (its TMPDIR), from Orchid's records: it holds no work. */
  ownTmp?: string;
  /** Whether `$TMPDIR` is the session's own temp folder on this line: nothing on it sets TMPDIR or PATH (sessionTmp). */
  tmpdirKnown?: boolean;
  /** Variables the line sets once to the session's temp folder or under it, or to what a bare `mktemp` made there (sessionTmp). */
  tmpVars?: Set<string>;
}

/** Whether `p` is in `dir`, as written: both must already be resolved (resolvePath, place). */
const within = (dir: string, p: string) => {
  const rel = path.relative(dir, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** What resolvePath returns for a path that goes through a symlink loop: never judged as written. */
const LOOP = "\0loop";

/**
 * Where a folder of the scope really is (links followed, the OS's spelling: TEMP may be an 8.3
 * short name on Windows), or undefined when it cannot be resolved.
 */
const place = (p: string): string | undefined => tryReal(p);

const positional = (args: string[]) => args.filter((a) => !a.startsWith("-"));

/**
 * Where `word` (from `dir`) really leads, links followed as the OS walks them, so a link into the
 * project is judged as the project; undefined when it cannot be told before it runs, LOOP when it
 * goes through a symlink loop.
 */
function resolvePath(dir: string, word: string): string | undefined {
  const q = windowsPath(word.replace(/^~(?=\/|$)/, os.homedir()));
  // `<stdin>` stands for what xargs reads.
  if (/[$`]/.test(q) || q === "<stdin>" || /[*?[\]{}]/.test(q) || driveRelative(q)) return undefined;
  const abs = path.isAbsolute(q) ? q : dir === UNKNOWN ? undefined : dir + path.sep + q;
  return abs === undefined ? undefined : (tryReal(abs) ?? LOOP);
}

/** The worst of several verdicts: never, then ask, then archive. */
function worst(vs: DestructiveVerdict[]): DestructiveVerdict | undefined {
  return vs.find((v) => v.class === "never") ?? mergeAsks(vs.filter((v) => v.class === "ask")) ?? mergeArchive(vs);
}

function mergeAsks(asks: DestructiveVerdict[]): DestructiveVerdict | undefined {
  const a = asks as Extract<DestructiveVerdict, { class: "ask" }>[];
  if (!a.length) return undefined;
  return { class: "ask", kind: a[0]!.kind, what: a.map((x) => x.what).join("; "), lost: [...new Set(a.flatMap((x) => x.lost))], ownWork: a.every((x) => x.ownWork) };
}

function mergeArchive(vs: DestructiveVerdict[]): DestructiveVerdict | undefined {
  const paths = vs.flatMap((v) => (v.class === "archive" ? v.paths : []));
  return paths.length ? { class: "archive", paths: [...new Set(paths)] } : undefined;
}

/** A file of settings and keys: usually ignored, so neither git nor a snapshot holds it. */
const SECRETS = /^\.env(\..+)?$/i;
const TEMPLATE = /\.(example|sample|template|dist)$/i;

/** The `.env` files at or under `file`, links not followed; node_modules and .git are not searched, and a tracked template (`.env.example`) is not one. */
function secretsAt(file: string, scope: DestructiveScope): string[] {
  const boundary = place(scope.worktree ?? scope.root) ?? "";
  const out: string[] = [];
  const visit = (at: string) => {
    const name = path.basename(at);
    if (name === "node_modules" || name === ".git") return;
    try {
      if (lstatSync(at).isDirectory()) for (const e of readdirSync(at)) visit(path.join(at, e));
      else if (SECRETS.test(name)) {
        const rel = path.relative(boundary, at).split(path.sep).join("/");
        if (!(TEMPLATE.test(name) && scope.state.tracked(rel).length)) out.push(rel);
      }
    } catch {
      // Not there, or not readable.
    }
  };
  visit(file);
  return out;
}

const secretsAsk = (how: string, secrets: string[]): DestructiveVerdict => ({ class: "ask", kind: "delete", what: `${how}: ${secrets.join(", ")} may hold keys, and no snapshot keeps an ignored file`, lost: secrets, ownWork: false });

/** A worker can write the names out, so a delete Orchid can't place is refused with that advice; the owner isn't asked. */
const nameThem = (shown: string): DestructiveVerdict => {
  const folder = /^rm\b.* ([\w.-][\w./-]*)\/\*$/.exec(shown)?.[1];
  return refuse(`Orchid can't tell which files \`${commandPreview(shown, 80)}\` deletes or writes over. ${folder && !/^\.+$/.test(folder) ? `Delete the folder instead: \`rm -rf ${folder}\`.` : /^(cp|mv)\b/.test(shown) ? 'Name each file from your worktree, with no `cd` before it that may fail, or as `"$TMPDIR/<name>"`.' : "List the files, then name them: `rm a.log b.log`."}${shown.includes("$") ? ' A file in your temp folder: name it as `"$TMPDIR/<name>"`.' : ""}`);
};

const refuse = (problem: string): DestructiveVerdict => ({ class: "never", kind: "delete", problem });

/** `$TMPDIR` or `$NAME` with plain parts after it, none `..`: the variable's name and whether parts follow. */
const TMP_WORD = /^\$\{?(\w+)\}?((?:\/[\w.@+-]+)*)\/?$/;

/**
 * What on this line is the session's own temp folder, read from the parsed line, never its raw text
 * (#617 review): `$TMPDIR`, unless a command on the line sets TMPDIR or PATH; and each variable the
 * line sets exactly once, by a bare assignment, to `$TMPDIR/...` or to `$(mktemp)` or `$(mktemp -d)`
 * while nothing on the line may define mktemp another way (a function, alias, hash, source, eval).
 */
export function sessionTmp(command: string, start: string): { tmpdirKnown: boolean; tmpVars: Set<string> } {
  const counts = new Map<string, number>();
  const values = new Map<string, string>();
  let shellSets = false;
  let redefines = /\bfunction\b|\(\s*\)|\$'/.test(command) || (command.match(/mktemp/g) ?? []).length !== (command.match(/\$\(mktemp(?: -d)?\)/g) ?? []).length;
  const note = (name: string, value?: string) => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (value !== undefined) values.set(name, value);
  };
  // A wrapper's or shell's words the walk can't follow run in a child process, which sets nothing here; a line it can't read may.
  const unsure = walkCommands<boolean>(
    command,
    start,
    (words, at, _depth, dynamic, _patterns, sources) => {
      const name = commandName(words[0] ?? "");
      if (["alias", "hash", "enable", "source", ".", "eval"].includes(name)) redefines = shellSets = true;
      // A link made on the line (`ln -s "$PWD" "$TMPDIR/w"`) isn't there to resolve before it runs. The
      // table's answer (writes.ts): ln makes one, a move may move one, a copy with only no-link options none.
      // A $TMPDIR word starts with the temp folder's "/", never an option.
      const args = argsOf(words, dynamic, sources).map((a, k) => (TMP_WORD.exec(sources[k + 1]?.replace(/^"(.*)"$/, "$1") ?? "")?.[1] === "TMPDIR" ? { text: "/t", source: "/t" } : a));
      const w = programWrites(name, args);
      if (typeof w === "string" || w.some((x) => x.link !== undefined && (x.link.how === "link" || x.link.ifMoved !== undefined || !onlyNoLinkOptions(name, args)))) shellSets = true;
      for (const n of assignedVariables(words, dynamic)) note(n);
      // A prefix (`PATH=./bin mktemp`) sets these for that command, or bare ones before it.
      if ("TMPDIR" in at.env || "PATH" in at.env) note("PATH");
      return undefined;
    },
    (why) => why !== "unknown",
    0,
    undefined,
    (names, at) => {
      for (const n of names) note(n, at.env[n]);
      return undefined;
    },
  );
  const sets = (n: string) => counts.has(n) || counts.has(ANY_VARIABLE);
  const tmpdirKnown = !unsure && !shellSets && !sets("TMPDIR") && !sets("PATH");
  const tmpVars = new Set<string>();
  if (tmpdirKnown)
    for (const [name, value] of values) {
      if (counts.get(name) !== 1) continue;
      const m = TMP_WORD.exec(value);
      if ((m && m[1] === "TMPDIR" && m[2] !== "" && !m[2]!.split("/").includes("..")) || (!redefines && /^\$\(mktemp(?: -d)?\)$/.test(value))) tmpVars.add(name);
    }
  return { tmpdirKnown, tmpVars };
}

/** A path in the session's own temp folder, which holds no work (#617): under `$TMPDIR`, or a variable sessionTmp found, or under it. No `..`. */
export function inSessionTmp(word: string, scope: Pick<DestructiveScope, "tmpdirKnown" | "tmpVars">): boolean {
  const m = TMP_WORD.exec(word);
  if (!m || !scope.tmpdirKnown || m[2]!.split("/").includes("..")) return false;
  return m[1] === "TMPDIR" ? m[2] !== "" : (scope.tmpVars?.has(m[1]!) ?? false);
}

/**
 * Whether what `word` names may be lost freely: inSessionTmp, and a `$TMPDIR` path leads, links
 * followed as `cd` follows them, into the worker's own temp folder (`$TMPDIR/w` may be a link into
 * the worktree, #617 review). Without that folder from Orchid's records, nothing under `$TMPDIR` is.
 */
function tmpHoldsNoWork(word: string, scope: DestructiveScope): boolean {
  if (!inSessionTmp(word, scope)) return false;
  const m = TMP_WORD.exec(word)!;
  if (m[1] !== "TMPDIR") return true;
  const own = scope.ownTmp ? place(scope.ownTmp) : undefined;
  const to = own && tryReal(path.join(own, m[2]!));
  return own !== undefined && to !== undefined && within(own, to) && to !== own;
}

const runAlone = (shown: string) => refuse(`\`${commandPreview(shown, 80)}\` runs after a command that moves files, so Orchid can't tell what it loses. Run it as its own command.`);

/** Programs that overwrite or delete files in ways nothing here reads: a worker runs them only where the owner listed them. */
const BLIND = new Set(["busybox", "dd", "install", "patch", "shred", "truncate", "unzip"]);

/** Whether a command takes files away from where they are. */
const deletes = (name: string, args: string[]) =>
  ["rm", "rmdir", "unlink"].includes(name) || (name === "find" && findDeletes(args)) || (name === "rsync" && args.some((a) => a.startsWith("--delete"))) || (name === "git" && ["clean", "rm"].includes(gitSubcommand(args[parseGitArgs(args).end]) ?? ""));

const findDeletes = (args: string[]) => args.includes("-delete") || args.some((a, i) => (a === "-exec" || a === "-execdir" || a === "-ok") && ["rm", "unlink", "shred"].includes(commandName(args[i + 1] ?? "")));

/** Whether a command moves files, so what a later delete on its line loses isn't where Orchid last saw it. */
const moves = (name: string, args: string[]) => ["mv", "ln", "rename"].includes(name) || (name === "git" && ["mv", "stash"].includes(gitSubcommand(args[parseGitArgs(args).end]) ?? ""));

const isFolder = (p: string) => lstatSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

/**
 * What deleting (or overwriting) `file` loses. The boundary is the agent's worktree, or the main
 * checkout for the orchestrator: outside it, or the boundary itself, is never allowed.
 */
function deleteVerdict(file: string | undefined, word: string, scope: DestructiveScope, how: string): DestructiveVerdict | undefined {
  if (file === undefined) {
    return { class: "ask", kind: "delete", what: word === "<stdin>" ? `${how}: files named by what is piped into it` : `${how} ${word}: a path Orchid can't resolve before it runs`, lost: [word === "<stdin>" ? "whatever the piped list names" : `whatever ${word} names`], ownWork: false };
  }
  const boundary = place(scope.worktree ?? scope.root);
  const root = place(scope.root);
  if (file === LOOP || boundary === undefined || root === undefined) {
    return { class: "never", kind: "delete", problem: `\`${how} ${word}\` goes through a symlink loop, so Orchid cannot tell what it deletes. Orchid never lets an agent do that.` };
  }
  const own = scope.ownTmp ? place(scope.ownTmp) : undefined;
  if (own !== undefined && within(own, file) && file !== own) return undefined;
  const tmp = place(scope.tmp ?? os.tmpdir());
  const areas = place(worktreesRoot(scope.root));
  // Scratch space is free, unless it touches the project, its worktrees or the agent's place (a
  // project kept under /tmp, as in tests).
  const touches = (p: string | undefined) => p !== undefined && (within(p, file) || within(file, p));
  if (tmp !== undefined && within(tmp, file) && ![boundary, root, areas].some(touches)) return undefined;
  if (within(file, boundary)) return { class: "never", kind: "delete", problem: `\`${how} ${word}\` deletes ${file === boundary ? "" : "the folder holding "}${scope.worktree ? "your worktree" : "the project"} (${boundary}). Orchid never lets an agent do that.` };
  if (!within(boundary, file)) return { class: "never", kind: "delete", problem: `\`${how} ${word}\` deletes ${file}, outside ${scope.worktree ? "your worktree" : "the project"}. Agents delete only inside their own place.` };
  const rel = path.relative(boundary, file).split(path.sep).join("/");
  if (rel === ".git" || rel.startsWith(".git/")) return { class: "never", kind: "delete", problem: `\`${how} ${word}\` deletes git's own files, which holds the history.` };
  const secrets = secretsAt(file, scope);
  // `.env` may itself be a link to a file of another name.
  if (!secrets.length && SECRETS.test(path.basename(word)) && !TEMPLATE.test(word) && existsSync(file)) secrets.push(rel);
  // "*": the state is unknown (no snapshot), so anything may hold work.
  const under = (p: string) => p === "*" || p === rel || p.startsWith(`${rel}/`);
  const lost = scope.state.changed.filter((c) => c.status !== "D" && under(c.path));
  if (lost.length) {
    const untracked = lost.filter((c) => c.status === "A").map((c) => c.path);
    const modified = lost.filter((c) => c.status === "M").map((c) => c.path);
    return {
      class: "ask",
      kind: "delete",
      what: `${how} ${rel}: ${[untracked.length && `${untracked.length} file(s) never committed`, modified.length && `${modified.length} file(s) with uncommitted changes`].filter(Boolean).join(" and ")}`,
      lost: lost.map((c) => `${c.path}${c.status === "A" ? " (never committed)" : " (uncommitted changes)"}`).concat(secrets),
      ownWork: Boolean(scope.worktree) && !secrets.length,
    };
  }
  // Committed files in a worktree come back from git; in the main checkout they go through the archive.
  if (!scope.worktree) {
    const tracked = scope.state.tracked(rel);
    if (tracked.length) return { class: "archive", paths: tracked };
  }
  return secrets.length ? secretsAsk(`${how} ${rel}`, secrets) : undefined;
}

/** The programs commandVerdicts reads the options of to tell what they delete. */
const DELETERS = new Set(["rm", "rmdir", "unlink", "shred", "truncate", "find", "rsync", "mv", "cp"]);

/** The deletes, overwrites and history edits in one simple command; `sources` are the words' glob sources. */
function commandVerdicts(words: string[], dir: string, scope: DestructiveScope, sources: readonly string[] = []): DestructiveVerdict[] {
  const name = commandName(words[0] ?? "");
  const args = words.slice(1);
  const out: DestructiveVerdict[] = [];
  // A word bash may turn into an option (`find . ?delete` with a file named -delete there, round 12):
  // what the program deletes is unknown, so a worker is told to name the files and anyone else asks. The checks below read words as written.
  const hidden = DELETERS.has(name) ? args.findIndex((a, k) => mayExpand(sources[k + 1] ?? a) && mayStartWith(sources[k + 1] ?? a, "-") && !inSessionTmp(a, scope)) : -1;
  // A cp only receives, so it is judged by what its target holds, below.
  const unlisted = scope.unlisted?.(name) ?? false;
  const copies = hidden >= 0 && name === "cp" && unlisted;
  if (hidden >= 0 && !copies) {
    const word = args[hidden]!;
    if (unlisted) return [nameThem(words.join(" "))];
    return [{ class: "ask", kind: "delete", what: `${name} ${word}: \`${word}\` may become an option once bash expands it, so Orchid can't tell what ${name} deletes`, lost: [`whatever \`${commandPreview(words.join(" "), 80)}\` deletes`], ownWork: false }];
  }
  // A word on another host (`rsync --delete src/ host:x`) deletes there, not here (#317).
  const local = localPathWords(words, sources);
  const del = (w: string, how = name) => {
    if (!local(w)) return;
    const file = resolvePath(dir, w);
    if (file === undefined && tmpHoldsNoWork(w, scope)) return;
    // A glob alone still asks where the owner listed the program, as everywhere else.
    if (file === undefined && (unlisted || (scope.unlisted && /[$`]|^<stdin>$/.test(w)))) {
      out.push(nameThem(w === "<stdin>" ? `${how} (names piped in)` : name === "rm" ? words.join(" ") : `${how} ${w}`));
      return;
    }
    const v = deleteVerdict(file, w, scope, how);
    if (v) out.push(v);
  };
  if (unlisted && ((BLIND.has(name) && !args.includes("--dry-run") && !(name === "unzip" && args[0] === "-l")) || (name === "ln" && args.some((a) => /^-[a-zA-Z]*f|^--force/.test(a) || resolvePath(dir, a) === undefined))))
    return [refuse(`\`${name}\` may write over or delete files Orchid can't see. Use cp, mv, rm or the Edit tool, and name each file.`)];
  if (name === "tee" || (name === "sed" && args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a))))
    for (const w of positional(args)) {
      const file = resolvePath(dir, w);
      const secrets = file && file !== LOOP && isFolder(file) === false ? secretsAt(file, scope) : [];
      if (secrets.length) out.push(secretsAsk(`${name} ${w}`, secrets));
      else if (unlisted && name === "tee" && !args.includes("-a") && !/^\/dev\//.test(w) && !tmpHoldsNoWork(w, scope) && (file === undefined || (file !== LOOP && existsSync(file) && within(place(scope.worktree ?? scope.root) ?? "", file)))) out.push(refuse(`\`tee ${w}\` may write over a file. Use the Edit tool, or \`tee -a\` to add to it.`));
      else if (scope.unlisted && file === undefined && /\.env/.test(w)) out.push(nameThem(`${name} ${w}`));
    }
  if (["rm", "rmdir", "unlink", "shred"].includes(name)) for (const w of positional(args)) del(w);
  else if (name === "truncate") for (const w of positional(args).filter((_, i, a) => a[i - 1] !== "-s")) del(w);
  else if (name === "find" && findDeletes(args)) {
    for (const w of args.slice(0, Math.max(1, args.findIndex((a) => a.startsWith("-")))).filter((a) => !a.startsWith("-"))) {
      // `find . -name '*.orig' -delete` takes files of that name, not the folder.
      if (unlisted && (args.includes("-name") || args.includes("-iname")) && local(w) && resolvePath(dir, w) === place(scope.worktree ?? scope.root)) out.push(nameThem(words.join(" ")));
      else del(w, "find -delete in");
    }
  } else if (name === "rsync" && (unlisted || args.some((a) => a.startsWith("--delete") || a === "--remove-source-files"))) {
    const p = positional(args);
    if (p.length) del(p.at(-1)!, args.some((a) => a.startsWith("--delete")) ? "rsync --delete into" : "rsync into");
  } else if ((name === "mv" || name === "cp") && !args.includes("-n") && !args.includes("--no-clobber")) {
    const p = positional(args);
    const target = p.at(-1);
    if (p.length >= 2 && target) {
      const file = resolvePath(dir, target);
      const boundary = place(scope.worktree ?? scope.root);
      const tmp = place(scope.tmp ?? os.tmpdir());
      // Overwriting a file that holds uncommitted work loses it; a folder target only receives.
      const holdsWork = (f: string) => scope.state.changed.some((c) => c.status !== "D" && boundary !== undefined && place(path.join(boundary, c.path)) === f);
      // Which names land there is unknown: any file there may be written over.
      if (unlisted && args.some((a) => /^-[a-zA-Z]*t|^--target-directory/.test(a))) return [refuse(`Write \`${name}\` with the folder last, not with -t, so Orchid can tell what it writes over.`)];
      const over = file === undefined && tmpHoldsNoWork(target, scope) ? undefined : deleteVerdict(file, target, scope, "cp over");
      if (unlisted && p.slice(0, -1).some((w) => resolvePath(dir, w) === undefined) && over) return [nameThem(words.join(" "))];
      if (file === undefined || file === LOOP || boundary === undefined || holdsWork(file) || (existsSync(file) && !lstatSync(file).isDirectory() && secretsAt(file, scope).length)) del(target, `${name} over`);
      else if (!within(boundary, file) && !(tmp !== undefined && within(tmp, file)) && !(scope.ownTmp && within(place(scope.ownTmp) ?? "\0", file))) del(target, `${name} over`);
    }
    // Into a folder: what has the same name there is written over, or merged into.
    const folder = p.length >= 2 && target ? resolvePath(dir, target) : undefined;
    const top = place(scope.worktree ?? scope.root);
    if (folder && top && isFolder(folder))
      for (const w of p.slice(0, -1)) {
        const into = args.includes("-T") || args.includes("--no-target-directory") ? folder : resolvePath(folder, path.basename(w));
        const from = resolvePath(dir, w);
        if (!into || into === LOOP || !existsSync(into)) continue;
        const secrets = from && !isFolder(from) && isFolder(into) ? [] : secretsAt(into, scope);
        const work = !scope.unlisted ? [] : scope.state.changed.filter((c) => {
          const at = place(path.join(top, c.path));
          return c.status !== "D" && (c.path === "*" || at === into || (at !== undefined && from !== undefined && from !== LOOP && within(into, at) && existsSync(path.join(from, path.relative(into, at)))));
        });
        if (secrets.length) out.push(secretsAsk(`${name} over ${path.basename(into)}`, secrets));
        else if (work.length) out.push({ class: "ask", kind: "delete", what: `${name} over ${path.basename(into)}: uncommitted work`, lost: work.map((c) => c.path), ownWork: Boolean(scope.worktree) });
      }
    if (name === "mv") for (const w of p.slice(0, -1)) {
      const file = resolvePath(dir, w);
      const boundary = place(scope.worktree ?? scope.root);
      if (file && (file === LOOP || boundary === undefined || within(file, boundary) || !within(boundary, file))) del(w, "mv");
    }
  } else if (name === "git") out.push(...gitVerdicts(args, dir, scope));
  return out;
}

/** History edits and discards, by git subcommand. */
function gitVerdicts(all: string[], dir0: string, scope: DestructiveScope): DestructiveVerdict[] {
  let dir = dir0;
  // Git's own options read as git reads them (git-args.ts): `--attr-source HEAD` takes HEAD.
  const head = parseGitArgs(all);
  for (const o of head.options) {
    if (o.name !== "-C") continue;
    const to = resolvePath(dir, o.value ?? "");
    dir = to === undefined || to === LOOP ? UNKNOWN : to;
  }
  const sub = gitSubcommand(all[head.end]);
  const args = all.slice(head.end + 1);
  const has = (...flags: string[]) => args.some((a) => flags.includes(a) || flags.some((f) => f.startsWith("--") && a.startsWith(`${f}=`)));
  const short = (letters: RegExp) => args.some((a) => /^-[a-zA-Z]+$/.test(a) && letters.test(a.slice(1)));
  const st = scope.state;
  const own = Boolean(scope.worktree) && st.branch !== undefined && st.branch !== scope.base && !st.headPushed();
  const history = (what: string, lost: string[], ownWork = own): DestructiveVerdict => ({ class: "ask", kind: "history", what, lost: lost.length ? lost : ["(no commits found that only this holds)"], ownWork });
  const changedLost = (paths?: string[]) =>
    st.changed.filter((c) => c.status !== "A" && (!paths || paths.some((p) => p === "." || c.path === p || c.path.startsWith(`${p.replace(/\/$/, "")}/`)))).map((c) => `${c.path} (uncommitted changes)`);
  const discard = (what: string, lost: string[]): DestructiveVerdict[] => (lost.length ? [{ class: "ask", kind: "discard", what, lost, ownWork: Boolean(scope.worktree) }] : []);
  const rel = (p: string) => {
    const abs = resolvePath(dir, p);
    const boundary = place(scope.worktree ?? scope.root);
    return abs && abs !== LOOP && boundary !== undefined ? path.relative(boundary, abs).split(path.sep).join("/") || "." : p;
  };
  switch (sub) {
    case "rm":
      if (has("--cached")) return [];
      return positional(args).flatMap((w) => {
        const v = deleteVerdict(resolvePath(dir, w), w, scope, "git rm");
        return v ? [v] : [];
      });
    case "clean": {
      if (!(has("-f", "--force") || short(/f/)) || has("-n", "--dry-run") || short(/n/)) return [];
      const paths = positional(args).map(rel);
      const lost = st.changed.filter((c) => c.status === "A" && (!paths.length || paths.some((p) => p === "." || c.path === p || c.path.startsWith(`${p}/`)))).map((c) => `${c.path} (never committed)`);
      // -x and -X delete ignored files too.
      const ignored = short(/[xX]/) ? (paths.length ? paths : ["."]).flatMap((p) => secretsAt(path.join(place(scope.worktree ?? scope.root) ?? "", p), scope)) : [];
      return ignored.length ? [secretsAsk("git clean", ignored)] : discard("git clean: deletes files that were never committed", lost);
    }
    case "reset": {
      const target = positional(args)[0];
      const out: DestructiveVerdict[] = [];
      if (has("--hard", "--merge", "--keep")) out.push(...discard(`git reset ${args.join(" ")}: throws away uncommitted changes`, changedLost()));
      if (target && target !== "HEAD" && !has("--", "-p", "--patch")) {
        const dropped = st.commits(`${target}..HEAD`);
        if (dropped.length) out.push(history(`git reset to ${target}: moves the branch back past ${dropped.length} commit(s)`, dropped));
      }
      return out;
    }
    case "checkout":
    case "restore": {
      if (sub === "restore" && has("--staged", "-S") && !has("--worktree", "-W")) return [];
      const dash = args.indexOf("--");
      const paths = dash >= 0 ? args.slice(dash + 1) : sub === "restore" ? positional(args) : [];
      if (paths.length) return discard(`git ${sub} ${paths.join(" ")}: throws away uncommitted changes there`, changedLost(paths.map(rel)));
      if (has("-f", "--force", "--discard-changes")) return discard(`git ${sub} --force: throws away uncommitted changes`, changedLost());
      return [];
    }
    case "switch":
      return has("-f", "--force", "--discard-changes") ? discard("git switch --discard-changes: throws away uncommitted changes", changedLost()) : [];
    case "stash":
      return ["drop", "clear"].includes(args[0] ?? "") && st.hasStash() ? [history(`git stash ${args[0]}: deletes saved stash entries`, ["stash entries"], false)] : [];
    case "worktree":
      if (args[0] === "prune") return [history("git worktree prune: forgets worktrees whose folders are gone", ["worktree records"], false)];
      if (args[0] === "remove") {
        const p = positional(args.slice(1))[0];
        const file = p ? resolvePath(dir, p) : undefined;
        const own = scope.worktree ? place(scope.worktree) : undefined;
        if (file && scope.worktree && (file === LOOP || own === undefined || within(file, own))) return [{ class: "never", kind: "delete", problem: "Removing your own worktree loses your place. Orchid never lets an agent do that." }];
        if (scope.worktree) return [{ class: "never", kind: "delete", problem: `\`git worktree remove ${p ?? ""}\` removes another worktree. Agents act only in their own.` }];
        return [history(`git worktree remove ${p ?? ""}${has("-f", "--force") ? " --force" : ""}`, [`the worktree at ${p ?? "?"} and anything uncommitted in it`], false)];
      }
      return [];
    case "commit":
      return has("--amend") ? [history("git commit --amend: rewrites the last commit", st.commits("HEAD~1..HEAD"))] : [];
    case "rebase":
      return has("--abort", "--continue", "--skip", "--quit", "--show-current-patch", "--edit-todo") ? [] : [history(`git rebase ${args.join(" ")}: rewrites commits`, st.commits(`${positional(args)[0] ?? "@{upstream}"}..HEAD`))];
    case "filter-repo":
    case "filter-branch":
      return [history(`git ${sub}: rewrites the whole history`, ["every commit"], false)];
    case "branch": {
      const force = has("-D", "-f", "--force", "-M", "-C") || (has("-d", "--delete") && has("-f", "--force"));
      if (!force) return [];
      const names = positional(args);
      return [history(`git branch ${args.join(" ")}: deletes or overwrites a branch`, names.flatMap((n) => st.commits(`${scope.base}..${n}`)), names.every((n) => n !== scope.base) && own)];
    }
    case "tag":
      return has("-d", "--delete", "-f", "--force") ? [history(`git tag ${args.join(" ")}: deletes or moves a tag`, positional(args), false)] : [];
    case "reflog":
      return ["expire", "delete"].includes(args[0] ?? "") ? [history(`git reflog ${args[0]}: drops the record of old commits`, ["commits only the reflog holds"], false)] : [];
    case "gc":
      return args.some((a) => a.startsWith("--prune")) ? [history("git gc --prune: deletes unreachable commits", ["commits nothing names"], false)] : [];
    case "prune":
      return [history("git prune: deletes unreachable commits", ["commits nothing names"], false)];
    case "update-ref":
      return [history(`git update-ref ${args.join(" ")}: moves or deletes a ref by hand`, positional(args).slice(0, 1), false)];
    case "replace":
      return args.length ? [history(`git replace ${args.join(" ")}: swaps one commit for another`, ["the history readers see"], false)] : [];
    case "notes":
      return ["remove", "prune"].includes(args[0] ?? "") ? [history(`git notes ${args[0]}`, ["notes on commits"], false)] : [];
    case "push": {
      const refspecs = positional(args).slice(1);
      if (has("-f", "--force", "--force-with-lease", "--force-if-includes", "--mirror", "--delete", "-d", "--prune") || refspecs.some((r) => r.startsWith("+") || r.startsWith(":"))) {
        return [history(`git push ${args.join(" ")}: overwrites or deletes a branch on the remote`, ["commits on the remote that only it holds"], false)];
      }
      return [];
    }
    default:
      return [];
  }
}

/**
 * The destructive class of a shell command: never, ask (with what would be lost), archive
 * (tracked files of the main checkout), or undefined when it loses nothing.
 */
export function destructiveCommand(command: string, scope: DestructiveScope): DestructiveVerdict | undefined {
  const start = scope.cwd ?? scope.worktree ?? scope.root;
  const found: DestructiveVerdict[] = [];
  let moved = false;
  let now: DestructiveScope = { ...scope, ...sessionTmp(command, start) };
  walkCommands<true>(
    command,
    start,
    (words, at, _depth, _dynamic, _patterns, sources) => {
      const name = commandName(words[0] ?? "");
      const args = words.slice(1);
      const verdicts = commandVerdicts(words, at.dir, now, sources);
      found.push(...(moved && (deletes(name, args) || verdicts.some((v) => v.class === "ask" && v.kind === "delete")) ? [runAlone(words.join(" "))] : verdicts));
      if (!scope.unlisted || !moves(name, args)) return undefined;
      moved = true;
      // What moved holds whatever it held before: writing over it counts as work lost.
      const boundary = place(scope.worktree ?? scope.root) ?? "";
      const p = positional(args);
      const to = p.length ? resolvePath(at.dir, p.at(-1)!) : undefined;
      if (to && to !== LOOP) now = { ...now, state: { ...now.state, changed: [...now.state.changed, ...(isFolder(to) ? p.slice(0, -1).map((w) => path.join(to, path.basename(w))) : [to]).map((f) => ({ path: path.relative(boundary, f).split(path.sep).join("/"), status: "A" as const }))] } };
      return undefined;
    },
    () => undefined as unknown as true,
    0,
    (r, at) => {
      // `> file` empties a file: a loss only when it held uncommitted work.
      if (r.op !== ">" && r.op !== ">|" && r.op !== "&>") return undefined;
      if (/^\/dev\//.test(r.target.text)) return undefined;
      const file = resolvePath(at.dir, r.target.text);
      // The session's own temp folder holds no work.
      const temp = tmpHoldsNoWork(r.target.text, now);
      if (file === undefined && scope.unlisted && !temp) found.push(refuse(`Orchid can't tell which file \`> ${r.target.text}\` empties. Name it from your worktree (\`> sub/name\`) with no \`cd\` before it that may fail, join it to its \`cd\` with &&, or write under \`"$TMPDIR/"\` or a folder \`d=$(mktemp -d)\` made on this line.`));
      const boundary = place(scope.worktree ?? scope.root);
      if (file && file !== LOOP && boundary !== undefined && within(boundary, file)) {
        const relp = path.relative(boundary, file).split(path.sep).join("/");
        const secrets = secretsAt(file, scope);
        if (secrets.length) found.push(secretsAsk(`> ${relp}`, secrets));
        const hit = now.state.changed.find((c) => c.status !== "D" && c.path === relp);
        if (hit && moved) found.push(runAlone(`> ${relp}`));
        else if (hit) found.push({ class: "ask", kind: "delete", what: `> ${relp}: empties a file with ${hit.status === "A" ? "work never committed" : "uncommitted changes"}`, lost: [relp], ownWork: Boolean(scope.worktree) });
      }
      return undefined;
    },
    undefined,
    { tmpdir: now.tmpdirKnown ? scope.ownTmp : undefined },
  );
  return worst(found);
}

/** WorkState from the main repository and a snapshot diff (src/backup), without running git in the worktree. */
export function gitWorkState(root: string, input: { head?: string; branch?: string; changed: WorkState["changed"] }): WorkState {
  // A read git can't answer never says "nothing to lose" (#322): the path counts as tracked (so it
  // is archived), the range as holding commits (so the owner is asked), and a stash as there.
  const head = input.head;
  return {
    changed: input.changed,
    branch: input.branch,
    tracked: (rel) => {
      if (!head) return [];
      const r = treeFiles(root, head, rel === "." ? "." : rel);
      return r.ok ? r.out : [rel];
    },
    commits: (range) => {
      // No HEAD read (none yet, or git couldn't read it): a history edit can't be shown harmless, so it asks.
      if (!head) return ["(Orchid can't read HEAD here, so it can't tell which commits this drops)"];
      const [from, to = "HEAD"] = range.replace(/HEAD/g, head).split("..");
      if (!from) return [];
      const r = commits(root, from, to, { max: 20 });
      return r.ok ? r.out.map((c) => `${c.sha.slice(0, 7)} ${c.body.split(LINE_BREAK)[0]}`) : [`(Orchid can't list them: ${r.why})`];
    },
    headPushed: () => {
      if (!head) return false;
      const r = remoteBranchesWith(root, head);
      return r.ok && r.out.length > 0;
    },
    hasStash: () => {
      const r = commitAt(root, "refs/stash");
      return !r.ok || r.out !== undefined;
    },
  };
}
