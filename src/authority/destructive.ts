import { commandPreview } from "../ledger/redact.js";
import { commitAt, commits, remoteBranchesWith, trackedFiles, treeFiles } from "../git/gate-read.js";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { eachPiece, readRegularFile } from "../fs/regular-file.js";
import { resolveGitDirs, stampPaths, stampRefs } from "../fs/stamp-cache.js";
import { worktreesRoot } from "../git/admin.js";
import { OWNER_SESSION_FILES } from "../git/owner-files.js";
import os from "node:os";
import path from "node:path";
import { commandName } from "../shell/command-name.js";
import { globUnescape, hasGlob, mayExpand, mayStartWith, textSource } from "../shell/glob.js";
import { expandWord, namesText, UNKNOWN, walkCommands } from "../shell/walk.js";
import { INSTRUCTIONS, namedCauses } from "../shell/advice.js";
import { readings, readOptions } from "../shell/options.js";
import { freshChild, holdsNoWork, inSessionTmp, lineTargets, sourceOf, writeTarget, type LineTargets } from "../shell/write-target.js";
import { cleanArgs, gitSubcommand, parseGitArgs } from "./git-args.js";
import { checkedDecision, tryReal } from "./real-path.js";
import { shellWriteProblem } from "./paths.js";
import { LINE_BREAK } from "../text/lines.js";
import { localPathWords } from "./remote.js";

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

const LARGE = "; too large for the undo point";
/** A name an agent picked, quoted where it holds a space, so a sentence never reads it as Orchid's own words. */
export const quotedName = (name: string) => (/\s/.test(name) ? `"${name.replace(/[\\"]/g, "\\$&")}"` : name);
/** A lost file as the owner's question names it. */
const lossOf = (c: WorkState["changed"][number]) => `${c.path} (${c.status === "A" ? "never committed" : "uncommitted changes"}${c.large ? LARGE : ""})`;
const LOSS = new RegExp(` \\((?:never committed|uncommitted changes)(?:${LARGE})?\\)$`);

/** Whether a verdict lost files Orchid can't name (`rm ./*.tmp`): how every such loss reads (deleteVerdict, commandVerdicts), and no named file does. */
export const unnamedLoss = (lost: string[] | undefined) => (lost ?? []).some((l) => /^whatever .*( names|` deletes)$/s.test(l));

/**
 * The changed files `hit` picks, and "*" with them: the state is unknown then (no snapshot), so any
 * file may hold work. Every reader of the list goes through here, so none takes it for "nothing"
 * (#708). `over` is the one file written over: with none there, nothing can be lost.
 */
const changedIn = (state: WorkState, hit: (c: WorkState["changed"][number]) => boolean, over?: string) => state.changed.filter((c) => (c.path === "*" ? over === undefined || (existsSync(over) && !isFolder(over)) : hit(c)));

/** A file's size and times, for one no snapshot keeps. */
const sizeAndTimes = (file: string) => {
  const s = lstatSync(file, { throwIfNoEntry: false });
  return s && `${s.size} ${s.mtimeMs} ${s.ctimeMs}`;
};

/**
 * What a verdict says is lost, as `<name>\0<what it holds now>` (#708): a file's snapshot blob or, for
 * one no snapshot keeps (an ignored key, a large file), its size and times; nothing for what is no
 * file (a commit, a stash). With files Orchid can't name, the keys among them; placeOf holds the rest.
 */
export function contentOf(state: WorkState | undefined, lost: string[] | undefined, place: string): string[] {
  const blobs = new Map((state?.changed ?? []).map((c) => [c.path, c.blob]));
  const top = tryReal(place) ?? place;
  const keys = state && unnamedLoss(lost) ? secretsAt(top, { root: top, base: "", state }) : [];
  return [...(lost ?? []), ...keys].map((l) => {
    const name = l.replace(LOSS, "");
    return `${name}\0${blobs.get(name) ?? sizeAndTimes(path.resolve(place, name)) ?? ""}`;
  });
}

/** Everything a place holds but what git ignores, the same whether it was committed or not. */
export interface PlaceState {
  /** The snapshot's tree. */
  tree: string;
  /** The files too large for it: HEAD's object id or what stands for the file's own, and its size and times. */
  large: [file: string, id: string, stamp: string][];
  /** The git repositories inside it, each by the size and times of its files. */
  nested: [folder: string, stamp: string][];
}

/** Null when Orchid could not read the place. */
export function placeOf(state: WorkState | undefined, place: string): PlaceState | null {
  if (!state?.tree) return null;
  const files = (dir: string) => {
    try {
      return readdirSync(dir).filter((f) => f !== ".git").sort().map((f) => path.join(dir, f));
    } catch {
      return [];
    }
  };
  return {
    tree: state.tree,
    large: (state.large ?? []).map(([file, id]) => [file, id, sizeAndTimes(path.join(place, file)) ?? ""]),
    nested: (state.nested ?? []).map((dir) => [dir, createHash("sha256").update(stampPaths(files(path.join(place, dir))).text).digest("hex")]),
  };
}

/** The owner's own files, which Orchid copies into each place as a session starts: no one's work there. */
const OWNER_FILES = new Set(OWNER_SESSION_FILES.map((f) => f.split(path.sep).join("/")));

/** Said in place of names when backup.git no longer holds a look. */
export const UNTOLD = "which ones, Orchid can no longer tell";

/** The files and inner repositories that differ between two looks at a place; `between` names those of two trees. */
export function placeChanges(then: PlaceState, now: PlaceState, between: (then: string, now: string) => string[] | undefined): string[] {
  const other = <T extends [string, ...string[]]>(a: T[], b: T[]) => {
    const was = new Map(a.map((x) => [x[0], x]));
    // One identity of it is enough: a commit gives a large file another id, a fresh clone other times.
    const same = b.filter((x) => x.slice(1).some((v, i) => v && was.get(x[0])?.[i + 1] === v)).map((x) => x[0]);
    return [...new Set([...a, ...b].map((x) => x[0]))].filter((name) => !same.includes(name));
  };
  const tree = then.tree === now.tree ? [] : (between(then.tree, now.tree) ?? [UNTOLD]);
  return [...tree.filter((name) => !OWNER_FILES.has(name)), ...other(then.large, now.large), ...other(then.nested, now.nested)];
}

/** The largest named file whose content is read to tell it from another; a larger one goes by its size and times. */
const NAMED_MAX = 64 << 20;

/**
 * The files a line names (`build.js` in `node build.js`), each with what it holds: what the owner
 * looks at before they allow it. Not one it only writes over. A key, or a file outside the place, goes
 * by its size and times, so no agent can check a guess at its content against the ledger. A pattern
 * (`src/*.ts`) names no one file: the owner looks at the pattern, and work on what it matches goes on.
 */
export function namedFiles(command: string, cwd: string): [name: string, id: string][] {
  const out = new Map<string, string>();
  const top = tryReal(cwd) ?? cwd;
  const see = (dir: string, source: string) => {
    const words = [source, source.slice(source.indexOf("=") + 1)].map((s) => expandWord(dir, s, { match: false }));
    for (const p of words.flatMap((w) => ("paths" in w ? w.paths : []))) {
      const said = path.resolve(dir, globUnescape(p));
      const file = p.includes("\0") ? undefined : tryReal(said);
      try {
        if (!file || out.has(said) || !statSync(file).isFile()) continue;
      } catch {
        // Not there, too long to be a name, or past a folder Orchid may not enter.
        continue;
      }
      const hash = createHash("sha256");
      let id = sizeAndTimes(file)!;
      try {
        if (within(top, file) && !SECRETS.test(path.basename(file))) (eachPiece(file, NAMED_MAX, (piece) => void hash.update(piece)), (id = hash.digest("hex")));
      } catch {
        // Too large, or not readable.
      }
      out.set(said, id);
    }
  };
  walkCommands(command, cwd, (words, at, _depth, _dynamic, _patterns, sources) => {
    const local = localPathWords(words, sources);
    words.forEach((w, i) => {
      if (!local(w)) return;
      see(at.dir, sources[i] ?? textSource(w));
    });
  }, () => undefined, 0, (r, at) => void (r.op === "<" && see(at.dir, sourceOf(r.target))));
  return [...out].map(([file, id]) => {
    const dir = [cwd, top].find((d) => within(d, file));
    return [dir ? nameIn(dir, file) : file, id];
  });
}

/** git's commands that act on files or only read, whatever the commit; the rest act on history. */
const GIT_FILES = new Set("add apply blame cat-file check-ignore clean describe diff grep help log ls-files ls-tree mv rev-list rev-parse rm shortlog show status version".split(" "));
/** Programs that run code written into the line, and git as a word of such code, not as part of a file's name. */
const INTERPRETERS = /^(node|deno|bun|python[\d.]*|ruby|perl|php)$/;
const GIT_IN_CODE = /(?<![\w./-])(git|gh)(?![\w./-])/i;

/** Whether a line acts on git's history, and not only on files: what it does then depends on the commit, the branch and the tags. A script that runs git itself is not seen. */
function actsOnHistory(command: string, cwd: string): boolean {
  return !!walkCommands<true>(
    command,
    cwd,
    (words, where, _depth, dynamic, _patterns, sources) => {
      const name = commandName(words[0] ?? "");
      if (dynamic[0] || mayExpand(sources[0]!) || name === "gh") return true;
      // The word alone is an argument of the script's own (`--from git`), not code.
      if (name !== "git") return (INTERPRETERS.test(name) && words.some((w) => GIT_IN_CODE.test(w) && !/^(git|gh)$/i.test(w))) || undefined;
      const all = words.slice(1);
      const at = parseGitArgs(all).end;
      const sub = gitSubcommand(all[at]) ?? "";
      const args = all.slice(at + 1);
      const [first] = positional(args);
      const source = /(^| )(-s ?|--source[= ])(?!HEAD( |$))/.test(args.join(" "));
      if (GIT_FILES.has(sub) || (sub === "stash" && first !== "branch") || (sub === "restore" && !source)) return undefined;
      // Files, or a target of HEAD, move nothing.
      const target = args.slice(0, args.includes("--") ? args.indexOf("--") : undefined).filter((a) => a !== "HEAD" && !/^(-f|-q|--force|--quiet|--hard|--soft|--mixed|--merge|--keep)$/.test(a) && !existsSync(path.resolve(where.dir, a)));
      return !((sub === "reset" || sub === "checkout") && !target.length) || undefined;
    },
    () => GIT_IN_CODE.test(namesText(command)) || (undefined as unknown as true),
    0,
    // The walk skips what a here-document holds, which may be code.
    (r) => (r.op.startsWith("<<") && GIT_IN_CODE.test(namesText(command))) || undefined,
  );
}

/** The tags of the repository at `place`, read from its files as they are: a pack that moves one changes nothing. */
function tagsOf(place: string): unknown {
  const dirs = resolveGitDirs(place);
  if (!dirs) return null;
  const read = (file: string) => {
    try {
      return readRegularFile(file, 64 << 20, { noFollow: true });
    } catch {
      return "";
    }
  };
  const tags = new Map([...read(path.join(dirs.common, "packed-refs")).matchAll(/^([0-9a-f]+) refs\/tags\/(.+)$/gm)].map((m) => [m[2]!, m[1]!]));
  const loose = path.join(dirs.common, "refs", "tags");
  for (const e of existsSync(loose) ? readdirSync(loose, { recursive: true, withFileTypes: true }) : []) {
    const file = path.join(e.parentPath, e.name);
    if (e.isFile()) tags.set(nameIn(loose, file), read(file).trim());
  }
  return [[...tags].sort(), stampPaths([path.join(dirs.common, "reftable")]).text];
}

/**
 * For a line that acts on history: the place's commit, branch and tags, and the branches and tags of
 * the repositories inside it, as one digest. Undefined for any other line, null when Orchid can't
 * read them.
 */
export function historyOf(command: string, cwd: string, state: WorkState | undefined, place: string): string | null | undefined {
  if (!actsOnHistory(command, cwd)) return undefined;
  const nested = (state?.nested ?? []).map((dir) => stampRefs(resolveGitDirs(path.join(place, dir)), ["refs/heads", "refs/tags"])?.text);
  const tags = tagsOf(place);
  if (!state?.head || tags === null || nested.includes(undefined)) return null;
  return createHash("sha256").update(JSON.stringify([state.branch ?? null, state.head, tags, nested])).digest("hex");
}

/** What Orchid knows about the place the command runs in, from the latest snapshot (src/backup). */
export interface WorkState {
  /** Paths (relative to the boundary) with uncommitted changes: modified, deleted or untracked and not ignored. */
  changed: { path: string; status: "M" | "D" | "A"; blob?: string; /** Too large for a snapshot (backups.maxFileMb). */ large?: boolean }[];
  /** The snapshot's tree: every file it holds, committed or not. */
  tree?: string;
  /** The files too large for the snapshot, each with what it holds (largeFiles). */
  large?: (readonly [path: string, id: string])[];
  /** The git repositories inside the place, which no snapshot keeps. */
  nested?: string[];
  /** Why no snapshot could be taken, so nothing lost now could be put back. */
  unsaved?: string;
  /** The commit the place is at, when Orchid could read it. */
  head?: string;
  /** The files git's index holds: a new one is among them once it is added. Undefined when Orchid can't read it. */
  staged?(): ReadonlySet<string> | undefined;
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
  /** The latest stash's commit, when Orchid could read it. */
  stashTip?(): string | undefined;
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
  /** The line changes who may read what, so a folder closed now may be open when a later command runs: set by destructiveCommand. */
  opens?: boolean;
  /** A command before this one on its line may have changed which files git ignores or tracks (shiftsClean). */
  reignores?: boolean;
  /** A `git add` came before this one on its line. */
  added?: boolean;
  /** What a `git stash` before this one on its line took, as the loss dropping it is (stashTakes). */
  stashed?: DestructiveVerdict[];
  /** What the line makes known about its variables (write-target.ts lineTargets): set by destructiveCommand. */
  targets?: LineTargets;
}

/** Whether `p` is in `dir`, as written: both must already be resolved (resolvePath, place). */
const within = (dir: string, p: string) => {
  const rel = path.relative(dir, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** `file`'s name in `dir` as git spells it: with `/`, and on macOS, which keeps either, with its accents composed. */
const nameIn = (dir: string, file: string) => {
  const name = path.relative(dir, file).split(path.sep).join("/");
  return process.platform === "darwin" ? name.normalize("NFC") : name;
};

/** What resolvePath returns for a path that goes through a symlink loop: never judged as written. */
const LOOP = "\0loop";

/**
 * Where a folder of the scope really is (links followed, the OS's spelling: TEMP may be an 8.3
 * short name on Windows), or undefined when it cannot be resolved.
 */
const place = (p: string): string | undefined => tryReal(p);

/** The arguments that are no options: after a `--`, every one. */
const positional = (args: string[]) => args.filter((a, i) => !a.startsWith("-") || (args.indexOf("--") > -1 && i > args.indexOf("--")));

/**
 * The arguments up to a `--`, for an option that spares files: a word after it is a file. One that
 * loses them is looked for in every word, since a `--` may be another option's value (`git commit -m -- --amend`).
 */
const optionsOf = (args: string[]) => args.slice(0, args.indexOf("--") + 1 || undefined);

/**
 * Where `word` (from `dir`) really leads, links followed as the OS walks them, so a link into the
 * project is judged as the project; undefined when it cannot be told before it runs, LOOP when it
 * goes through a symlink loop.
 */
function resolvePath(dir: string, word: string, source: string | undefined): string | undefined {
  // `<stdin>` stands for what xargs reads. No variable is read here: holdsNoWork reads the temp folder's.
  const t = word === "<stdin>" ? undefined : writeTarget({ text: word, source }, dir);
  return t?.paths.length === 1 ? (tryReal(t.paths[0]!) ?? LOOP) : undefined;
}

/**
 * A redirect after `cd "$TMPDIR" && ... && cd sub` on an earlier line (#665). Every cd may have
 * failed. All later places and their targets must stay inside the worker's own scratch folder,
 * links followed. Return the worktree fallback for the ordinary protected and dirty-file checks.
 */
function afterScratchCd(places: readonly string[], target: { text: string; source?: string }, scope: DestructiveScope): string | undefined {
  if (places.length < 2 || !scope.ownTmp || !scope.worktree || !scope.unlisted) return undefined;
  const own = place(scope.ownTmp);
  const boundary = place(scope.worktree);
  const fallback = resolvePath(places[0]!, target.text, target.source);
  if (!own || !boundary || !fallback || fallback === LOOP || !within(boundary, fallback) || fallback === boundary) return undefined;
  if (changedIn(scope.state, () => false).length || shellWriteProblem(fallback, { kind: "worker", root: scope.root, worktree: scope.worktree })) return undefined;
  for (const dir of places.slice(1)) {
    const at = place(dir);
    const to = resolvePath(dir, target.text, target.source);
    if (!at || !within(own, at) || !to || to === LOOP || !within(own, to) || own === to) return undefined;
  }
  return fallback;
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

/** The `.env` files at or under `file`, links not followed; node_modules and .git are not searched, and a tracked template (`.env.example`) is not one. Each git repository met on the way, but no linked worktree or submodule (a `.git` file), goes into `repos`. */
function secretsAt(file: string, scope: DestructiveScope, repos: string[] = []): string[] {
  const boundary = place(scope.worktree ?? scope.root) ?? "";
  const out: string[] = [];
  const visit = (at: string) => {
    const name = path.basename(at);
    if (name === ".git" && existsSync(path.join(at, "HEAD"))) repos.push(nameIn(boundary, path.dirname(at)));
    if (name === "node_modules" || name === ".git") return;
    try {
      if (lstatSync(at).isDirectory()) for (const e of readdirSync(at)) visit(path.join(at, e));
      else if (SECRETS.test(name)) {
        const rel = nameIn(boundary, at);
        if (!(TEMPLATE.test(name) && scope.state.tracked(rel).length)) out.push(rel);
      }
    } catch {
      // Not there, or not readable.
    }
  };
  visit(file);
  return out;
}

/**
 * The folder on the way to `file`, or in it, that Orchid can't list. git leaves such a folder out of a
 * snapshot with only a warning, so what a command loses there can be neither told nor put back.
 */
function closedFolder(file: string, boundary: string): string | undefined {
  const closed = (dir: string) => {
    try {
      return isFolder(dir) && (accessSync(dir, constants.R_OK | constants.X_OK), false);
    } catch {
      return true;
    }
  };
  const under = (dir: string): string | undefined => {
    if (["node_modules", ".git"].includes(path.basename(dir)) || !isFolder(dir)) return undefined;
    if (closed(dir)) return dir;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const found = e.isDirectory() ? under(path.join(dir, e.name)) : undefined;
      if (found) return found;
    }
    return undefined;
  };
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
  } catch {
    // On the way there is a folder it may not even look in.
  }
  for (let dir = path.dirname(file); within(boundary, dir) && dir !== path.dirname(dir); dir = path.dirname(dir)) if (closed(dir)) return dir;
  return under(file);
}

/** The refusal for that folder, or undefined where there is none. */
function closedVerdict(file: string, scope: DestructiveScope, shown: string): DestructiveVerdict | undefined {
  const boundary = place(scope.worktree ?? scope.root) ?? "";
  const dir = closedFolder(file, boundary);
  const rel = dir && (nameIn(boundary, dir) || ".");
  return rel ? refuse(`Orchid can't list the folder ${commandPreview(rel, 80)}, so it can't tell what \`${commandPreview(shown, 80)}\` would lose there, or save it first. Nothing was asked and nothing ran. Make the folder readable in a command of its own, \`chmod u+rx ${/^[\w./-]+$/.test(rel) ? rel : "<that folder>"}\`; then run this again.`) : undefined;
}

const secretsAsk = (how: string, secrets: string[]): DestructiveVerdict => ({ class: "ask", kind: "delete", what: `${how}: ${secrets.map(quotedName).join(", ")} may hold keys, and no snapshot keeps an ignored file`, lost: secrets, ownWork: false });

const reposAsk = (how: string, repos: string[]): DestructiveVerdict[] => (repos.length ? [{ class: "ask", kind: "delete", what: `${how}: it holds a git repository of its own, which no snapshot keeps, so it can't be put back`, lost: repos, ownWork: false }] : []);

/** Where a command runs, for a refusal's advice: whether its folder is known, the cd before it. */
export interface Here {
  dirKnown: boolean;
  cd?: { shown: string; folder?: { text: string; source: string }; to?: string };
}

/**
 * A worker can write the names out, so a delete Orchid can't place is refused with that advice; the owner isn't asked.
 * Given the word Orchid can't place, the advice names every unknown part of the line, each with a fixed
 * instruction (advice.ts namedCauses).
 */
const nameThemOn = (shown: string, scope: DestructiveScope, here?: Here, writer?: readonly string[], word?: { text: string; source?: string }, tee = false): DestructiveVerdict => {
  const head = `Orchid can't tell which files \`${commandPreview(shown, 80)}\` deletes or writes over.`;
  const folder = /^rm\b.* ([\w.-][\w./-]*)\/\*$/.exec(shown)?.[1];
  const causes = word && here ? namedCauses({ ...here, target: word, tee, ...(writer ? { writer: writer.join(" ") } : {}), ...(scope.targets ? { line: scope.targets } : {}), ...(scope.worktree ? { worktree: scope.worktree } : {}) }) : "";
  // A delete whose only unknown is a glob, its folder known: the files are listed, or the folder deleted. Anything else names its causes.
  const globOnly = /^rm\b/.test(shown) && here?.dirKnown && !/`[$`~]/.test(causes);
  if (causes && !globOnly) return refuse(`${head}${causes}`);
  if (tee) return teeOver(shown);
  return refuse(`${head} ${folder && !/^\.+$/.test(folder) ? `Delete the folder instead: \`rm -rf ${folder}\`.` : "List the files, then name them: `rm a.log b.log`."}`);
};

const refuse = (problem: string): DestructiveVerdict => ({ class: "never", kind: "delete", problem });

const teeOver = (shown: string) => refuse(`\`${shown}\` may write over a file. Use the Edit tool, or \`tee -a\` to add to it.`);

const runAlone = (shown: string) => refuse(`\`${commandPreview(shown, 80)}\` runs after a command that moves files, so Orchid can't tell what it loses. Run it as its own command.`);

/** Programs that overwrite or delete files in ways nothing here reads: a worker runs them only where the owner listed them. */
const BLIND = new Set(["busybox", "dd", "install", "patch", "shred", "truncate", "unzip"]);

/** Whether a command takes files away from where they are. */
const deletes = (name: string, args: string[]) =>
  ["rm", "rmdir", "unlink"].includes(name) || (name === "find" && findDeletes(args)) || (name === "rsync" && args.some((a) => a.startsWith("--delete"))) || (name === "git" && ["clean", "rm"].includes(gitSubcommand(args[parseGitArgs(args).end]) ?? ""));

const findDeletes = (args: string[]) => args.includes("-delete") || args.some((a, i) => (a === "-exec" || a === "-execdir" || a === "-ok") && ["rm", "unlink", "shred"].includes(commandName(args[i + 1] ?? "")));

/** The folders find starts from: the words after its own options (`-f <folder>` names one more) up to its expression, or `.`. */
function findRoots(args: string[]): string[] {
  const roots: string[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    if (args[i] === "-f") roots.push(args[++i] ?? ".");
    else if (args[i] === "-D" || args[i] === "-S") i++;
    else if (!/^-([HLPEXdsx-]+|O\d*|j\d+)$/.test(args[i]!)) break;
  }
  while (i < args.length && !/^(-|[(!]$)/.test(args[i]!)) roots.push(args[i++]!);
  return roots.length ? roots : ["."];
}

/** Whether a line does nothing but delete: a check needs none of it to finish (#709). */
export function onlyDeletes(command: string, cwd: string): boolean {
  let some = false;
  const other = walkCommands<true>(
    command,
    cwd,
    (words) => {
      const name = commandName(words[0] ?? "");
      if (["rm", "rmdir", "unlink", "find", "git"].includes(name) && deletes(name, words.slice(1))) some = true;
      else if (!["cd", "echo", "true", ":"].includes(name)) return true;
      return undefined;
    },
    () => true,
  );
  return some && !other;
}

/** Whether a command moves files, so what a later delete on its line loses isn't where Orchid last saw it. */
const moves = (name: string, args: string[]) => ["mv", "ln", "rename"].includes(name) || (name === "git" && ["mv", "stash"].includes(gitSubcommand(args[parseGitArgs(args).end]) ?? ""));

const isFolder = (p: string) => lstatSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
/** What is at `p` itself, a link not followed; undefined for nothing, `file/x` included. */
const entryAt = (p: string) => {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
};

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
  const rel = nameIn(boundary, file);
  if (rel === ".git" || rel.startsWith(".git/")) return { class: "never", kind: "delete", problem: `\`${how} ${word}\` deletes git's own files, which holds the history.` };
  const shut = closedVerdict(file, scope, `${how} ${word}`);
  if (shut) return shut;
  const repos: string[] = [];
  const secrets = secretsAt(file, scope, repos);
  // git rm leaves what git doesn't track.
  const inner = how === "git rm" ? [] : reposAsk(`${how} ${quotedName(rel)}`, repos);
  // `.env` may itself be a link to a file of another name.
  if (!secrets.length && SECRETS.test(path.basename(word)) && !TEMPLATE.test(word) && existsSync(file)) secrets.push(rel);
  const lost = changedIn(scope.state, (c) => c.status !== "D" && (c.path === rel || c.path.startsWith(`${rel}/`)));
  if (lost.length) {
    const untracked = lost.filter((c) => c.status === "A").map((c) => c.path);
    const modified = lost.filter((c) => c.status === "M").map((c) => c.path);
    return mergeAsks([{
      class: "ask",
      kind: "delete",
      what: `${how} ${quotedName(rel)}: ${[untracked.length && `${untracked.length} file(s) never committed`, modified.length && `${modified.length} file(s) with uncommitted changes`].filter(Boolean).join(" and ")}`,
      lost: lost.map(lossOf).concat(secrets),
      ownWork: Boolean(scope.worktree) && !secrets.length,
    }, ...inner]);
  }
  // Committed files in a worktree come back from git; in the main checkout they go through the archive.
  if (!scope.worktree) {
    const tracked = scope.state.tracked(rel);
    if (tracked.length) return { class: "archive", paths: tracked };
  }
  return mergeAsks([...(secrets.length ? [secretsAsk(`${how} ${quotedName(rel)}`, secrets)] : []), ...inner]);
}

/** Whether git restore reads a commit (--staged, --source), not the index. */
const restoresCommit = (args: string[]) => optionsOf(args).some((a) => /^-(?:-s|[a-zA-Z]*[sS])/.test(a));

/** Whether cp or mv leaves a file that is there alone: the last of -n, -f and -i wins. */
const noClobber = (name: string, args: string[]) =>
  readOptions(name, args)?.options.filter((o) => o.could.some((c) => ["-n", "--no-clobber", "-f", "--force", "-i", "--interactive"].includes(c))).at(-1)?.could.every((c) => ["-n", "--no-clobber"].includes(c)) ?? false;

/** The programs commandVerdicts reads the options of to tell what they delete. */
const DELETERS = new Set(["rm", "rmdir", "unlink", "shred", "truncate", "find", "rsync", "mv", "cp"]);

/** The deletes, overwrites and history edits in one simple command; `sources` are the words' glob sources. */
function commandVerdicts(words: string[], dir: string, scope: DestructiveScope, sources: readonly string[] = [], here?: Here): DestructiveVerdict[] {
  const name = commandName(words[0] ?? "");
  const args = words.slice(1);
  const out: DestructiveVerdict[] = [];
  const nameThem = (shown: string, w?: string, tee = false) => nameThemOn(shown, scope, here, words, w === undefined || w === "<stdin>" ? undefined : { text: w, ...(sourceOf(w) !== undefined ? { source: sourceOf(w) } : {}) }, tee);
  // A word's glob source, read by the one write-target reader (several words of one text and different quoting: none).
  const sourceOf = (w: string) => {
    const all = new Set(words.flatMap((x, k) => (x === w ? [sources[k] ?? textSource(x)] : [])));
    return all.size === 1 ? [...all][0] : undefined;
  };
  // What the session's own temp folder holds is no work (#617).
  const free = (w: string, copied?: string[]) => {
    const source = sourceOf(w);
    return scope.targets !== undefined && source !== undefined && holdsNoWork({ text: w, source }, scope.targets, copied);
  };
  // A word bash may turn into an option (`find . ?delete` with a file named -delete there, round 12):
  // what the program deletes is unknown, so a worker is told to name the files and anyone else asks. The checks below read words as written.
  const hidden = DELETERS.has(name) ? args.findIndex((a, k) => mayExpand(sources[k + 1] ?? textSource(a)) && mayStartWith(sources[k + 1] ?? textSource(a), "-") && !(scope.targets && inSessionTmp({ text: a, source: sources[k + 1] }, scope.targets))) : -1;
  // A cp only receives, so it is judged by what its target holds, below.
  const unlisted = scope.unlisted?.(name) ?? false;
  const copies = hidden >= 0 && name === "cp" && unlisted;
  if (hidden >= 0 && !copies) {
    const word = args[hidden]!;
    if (unlisted) return [nameThem(words.join(" "), word)];
    return [{ class: "ask", kind: "delete", what: `${name} ${word}: \`${word}\` may become an option once bash expands it, so Orchid can't tell what ${name} deletes`, lost: [`whatever \`${commandPreview(words.join(" "), 80)}\` deletes`], ownWork: false }];
  }
  // A word on another host (`rsync --delete src/ host:x`) deletes there, not here (#317).
  const local = localPathWords(words, sources);
  const del = (w: string, how = name, copied?: string[]) => {
    if (!local(w)) return;
    const file = resolvePath(dir, w, sourceOf(w));
    if (file === undefined && free(w, copied)) return;
    // A glob alone still asks where the owner listed the program, as everywhere else.
    if (file === undefined && (unlisted || (scope.unlisted && /[$`]|^<stdin>$/.test(w)))) {
      out.push(nameThem(w === "<stdin>" ? `${how} (names piped in)` : name === "rm" ? words.join(" ") : `${how} ${w}`, w));
      return;
    }
    const v = deleteVerdict(file, w, scope, how);
    if (v) out.push(v);
  };
  if (unlisted && ((BLIND.has(name) && !optionsOf(args).includes("--dry-run") && !(name === "unzip" && args[0] === "-l")) || (name === "ln" && args.some((a) => /^-[a-zA-Z]*f|^--force/.test(a) || resolvePath(dir, a, sourceOf(a)) === undefined))))
    return [refuse(`\`${name}\` may write over or delete files Orchid can't see. Use cp, mv, rm or the Edit tool, and name each file.`)];
  if (name === "tee" || (name === "sed" && args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a))))
    for (const w of positional(args)) {
      const file = resolvePath(dir, w, sourceOf(w));
      const secrets = file && file !== LOOP && isFolder(file) === false ? secretsAt(file, scope) : [];
      if (secrets.length) out.push(secretsAsk(`${name} ${quotedName(w)}`, secrets));
      else if (unlisted && name === "tee" && !optionsOf(args).includes("-a") && !/^\/dev\//.test(w) && !free(w) && (file === undefined || (file !== LOOP && existsSync(file) && within(place(scope.worktree ?? scope.root) ?? "", file)))) out.push(file === undefined ? nameThem(`tee ${w}`, w, true) : teeOver(`tee ${w}`));
      else if (scope.unlisted && file === undefined && /\.env/.test(w)) out.push(nameThem(`${name} ${w}`, w));
    }
  if (["rm", "rmdir", "unlink", "shred"].includes(name)) for (const w of positional(args)) del(w);
  else if (name === "truncate") for (const w of positional(args).filter((_, i, a) => a[i - 1] !== "-s")) del(w);
  else if (name === "find" && findDeletes(args)) {
    for (const w of findRoots(args)) {
      // `find . -name '*.orig' -delete` takes files of that name, not the folder.
      if (unlisted && (args.includes("-name") || args.includes("-iname")) && local(w) && resolvePath(dir, w, sourceOf(w)) === place(scope.worktree ?? scope.root)) out.push(nameThem(words.join(" ")));
      else del(w, "find -delete in");
    }
  } else if (name === "rsync" && (unlisted || args.some((a) => a.startsWith("--delete") || a === "--remove-source-files"))) {
    const p = positional(args);
    if (p.length) del(p.at(-1)!, args.some((a) => a.startsWith("--delete")) ? "rsync --delete into" : "rsync into");
  } else if ((name === "mv" || name === "cp") && !noClobber(name, args)) {
    // As GNU lets them be written: `-rT`, `-td`, `--target-dir=d`.
    const given = (...names: string[]) => readings(name, args).flatMap((r) => r.options.filter((o) => o.could.some((c) => names.includes(c))));
    // Which names land in a folder that isn't last is not worked out: where a word on the line has work to lose, it is sent back.
    const folders = given("-t", "--target-directory").map((o) => o.value ?? "");
    const atStake = (w: string) => !["archive", undefined].includes(deleteVerdict(resolvePath(dir, w, sourceOf(w)), w, scope, name)?.class);
    if (unlisted ? args.some((a) => /^-[a-zA-Z]*t|^--t/.test(a)) : folders.length && [...positional(args), ...folders].some(atStake)) return [refuse(`Write \`${name}\` with the folder last, not with -t, so Orchid can tell what it writes over.`)];
    const p = positional(args);
    const target = p.at(-1);
    if (p.length >= 2 && target) {
      const file = resolvePath(dir, target, sourceOf(target));
      const boundary = place(scope.worktree ?? scope.root);
      const tmp = place(scope.tmp ?? os.tmpdir());
      // Overwriting a file that holds uncommitted work loses it; a folder target only receives.
      const holdsWork = (f: string) => changedIn(scope.state, (c) => c.status !== "D" && boundary !== undefined && place(path.join(boundary, c.path)) === f, f).length > 0;
      const copied = p.slice(0, -1);
      const over = file === undefined && free(target, copied) ? undefined : deleteVerdict(file, target, scope, "cp over");
      // A source in the session's own temp folder is a backup being restored (#634): judged by what the target holds, as any copy.
      const unplaced = copied.find((w) => resolvePath(dir, w, sourceOf(w)) === undefined && !free(w));
      if (unlisted && unplaced !== undefined && over) return [nameThem(words.join(" "), unplaced)];
      if (file === undefined || file === LOOP || boundary === undefined || holdsWork(file) || (!isFolder(file) && closedFolder(file, boundary)) || (existsSync(file) && !lstatSync(file).isDirectory() && secretsAt(file, scope).length)) del(target, `${name} over`, copied);
      else if (!within(boundary, file) && !(tmp !== undefined && within(tmp, file)) && !(scope.ownTmp && within(place(scope.ownTmp) ?? "\0", file))) del(target, `${name} over`);
    }
    // Into a folder: what has the same name there is written over, or merged into.
    const folder = p.length >= 2 && target ? resolvePath(dir, target, sourceOf(target)) : undefined;
    const top = place(scope.worktree ?? scope.root);
    const isCp = name === "cp";
    const copiesFolders = !isCp || given("-R", "-r", "-a", "--recursive", "--archive").length > 0;
    const takesLinks = copiesFolders || given("-P", "-d", "--no-dereference").length > 0;
    // Where each source is, links not followed. A pattern is each file it takes here. BSD cp (macOS) reads `src/` as what is in it.
    const each = (w: string): { w: string; at?: string; any?: true; inside?: true }[] => {
      const source = sourceOf(w);
      const plain = writeTarget({ text: w, source }, dir)?.paths;
      const all = plain?.length || source === undefined ? undefined : expandWord(dir, source);
      // Too many files to list: any file in the folder may be written over. No secret there is guessed at.
      if (all && "why" in all && all.why === "over") return [{ w, any: true }];
      const files = plain?.length ? plain : (all && "paths" in all ? all.paths : []).filter((f) => !hasGlob(f)).map(globUnescape);
      return files.length ? files.flatMap((at) => [{ w, at }, ...(isCp && process.platform === "darwin" && w.endsWith("/") ? [{ w, at: `${at}/.`, inside: true as const }] : [])]) : [{ w }];
    };
    // Where each changed file is, looked up once for every file copied.
    const spots = new Map<string, string | undefined>();
    const spotOf = (rel: string) => (spots.has(rel) ? spots : spots.set(rel, place(path.join(top!, rel)))).get(rel);
    if (folder && top && isFolder(folder))
      for (const { w, at, any, inside } of p.slice(0, -1).flatMap(each)) {
        // A name on disk is text here, whatever bash would read in it.
        const into = any || given("-T", "--no-target-directory").length ? folder : (tryReal(path.join(folder, path.basename(at ?? w))) ?? LOOP);
        const from = at === undefined ? undefined : (tryReal(at) ?? LOOP);
        // Onto itself nothing changes, and cp copies no folder unless told to. A link taken as a link goes over the file it points to.
        const link = takesLinks && at !== undefined && entryAt(at)?.isSymbolicLink();
        if (into === LOOP || (!link && (into === from || (!copiesFolders && from && isFolder(from))))) continue;
        const shut = any ? undefined : closedVerdict(into, scope, `${name} ${w} ${target}`);
        if (shut) out.push(shut);
        if (!existsSync(into)) continue;
        const brings = (rel: string) => !inside || !from || !!entryAt(path.join(from, path.relative(into, path.join(top, rel))));
        const secrets = any || (from && !isFolder(from) && isFolder(into)) ? [] : secretsAt(into, scope).filter(brings);
        // mv never merges two folders, so among many files it reaches only what is in the folder itself.
        const work = changedIn(scope.state, (c) => {
          const file = spotOf(c.path);
          return !!file && c.status !== "D" && (file === into || (within(into, file) && (any ? (isCp && copiesFolders) || path.dirname(file) === into : (from !== undefined && from !== LOOP && !!entryAt(path.join(from, path.relative(into, file)))))));
        });
        if (secrets.length) out.push(secretsAsk(`${name} over ${quotedName(path.basename(into))}`, secrets));
        if (work.length) out.push({ class: "ask", kind: "delete", what: `${name} over ${quotedName(path.basename(into))}: uncommitted work`, lost: work.map(lossOf), ownWork: Boolean(scope.worktree) });
      }
    if (name === "mv") for (const w of p.slice(0, -1)) {
      const file = resolvePath(dir, w, sourceOf(w));
      const boundary = place(scope.worktree ?? scope.root);
      if (file && (file === LOOP || boundary === undefined || within(file, boundary) || !within(boundary, file))) del(w, "mv");
    }
  } else if (name === "git") out.push(...gitVerdicts(args, dir, scope, sourceOf));
  return out;
}

/** History edits and discards, by git subcommand. */
function gitVerdicts(all: string[], dir0: string, scope: DestructiveScope, sourceOf: (w: string) => string | undefined): DestructiveVerdict[] {
  let dir = dir0;
  // Git's own options read as git reads them (git-args.ts): `--attr-source HEAD` takes HEAD.
  const head = parseGitArgs(all);
  for (const o of head.options) {
    if (o.name !== "-C") continue;
    const to = resolvePath(dir, o.value ?? "", o.value === undefined ? undefined : sourceOf(o.value));
    dir = to === undefined || to === LOOP ? UNKNOWN : to;
  }
  const sub = gitSubcommand(all[head.end]);
  const args = all.slice(head.end + 1);
  const given = (words: string[], flags: string[]) => words.some((a) => flags.includes(a) || flags.some((f) => f.startsWith("--") && a.startsWith(`${f}=`)));
  const has = (...flags: string[]) => given(args, flags);
  const spares = (...flags: string[]) => given(optionsOf(args), flags);
  const short = (letters: RegExp) => args.some((a) => /^-[a-zA-Z]+$/.test(a) && letters.test(a.slice(1)));
  const st = scope.state;
  const own = Boolean(scope.worktree) && st.branch !== undefined && st.branch !== scope.base && !st.headPushed();
  const history = (what: string, lost: string[], ownWork = own): DestructiveVerdict => ({ class: "ask", kind: "history", what, lost: lost.length ? lost : ["(no commits found that only this holds)"], ownWork });
  const changedLost = (paths?: string[], fromCommit = false) => {
    const takes = taking(paths ?? [":/"]);
    // A new file goes too once the index holds it; one never added is left alone, and one this line added is given back as it was by its name, unless from a commit.
    const added = scope.added && (!paths || fromCommit);
    const staged = added || !st.staged || !st.changed.some((c) => c.status === "A") ? undefined : st.staged();
    const goes = (file: string) => !(scope.worktree && OWNER_FILES.has(file)) && (added || (st.staged !== undefined && (staged?.has(file) ?? true)));
    return changedIn(st, (c) => takes(c.path) && (c.status !== "A" || goes(c.path))).map(lossOf);
  };
  const discard = (what: string, lost: string[]): DestructiveVerdict[] => (lost.length ? [{ class: "ask", kind: "discard", what, lost, ownWork: Boolean(scope.worktree) }] : []);
  const boundary = place(scope.worktree ?? scope.root);
  const inTop = (p: string) => path.join(boundary ?? "", p);
  /** `:/x`, a plain x from the top. */
  const fromTop = (p: string) => /^:\/(?:[\w.][\w./ -]*)?$/.test(p);
  /** A pattern, any other `:` word, or any word where one of git's `--…-pathspecs` changes how it is read. */
  const loose = (p: string) => !fromTop(p) && (/[*?[\\]|^:/.test(p) || head.options.some((o) => o.name.endsWith("-pathspecs")));
  /**
   * Where the pathspec `p` is, from the top; undefined when it may take any file: only a plain path is worked out.
   * shortcut: a pattern is asked about with files it leaves; have git list them if that ever asks too often.
   */
  const spot = (p: string) => {
    const abs = fromTop(p) ? inTop(p.slice(2)) : loose(p) ? undefined : resolvePath(dir, p, sourceOf(p));
    return abs && abs !== LOOP && boundary !== undefined ? nameIn(boundary, abs) || "." : undefined;
  };
  /** Whether a file is one the pathspecs may take. */
  const taking = (paths: string[]) => {
    const at = paths.map(spot);
    return (file: string) => at.some((a) => a === undefined || a === "." || file === a || file.startsWith(`${a}/`));
  };
  switch (sub) {
    case "rm":
      if (spares("--cached")) return [];
      return positional(args).flatMap((w) => {
        const v = deleteVerdict(resolvePath(dir, w, sourceOf(w)), w, scope, "git rm");
        return v ? [v] : [];
      });
    case "clean": {
      const { deletes, paths: named, patterns, ignored, twice } = cleanArgs(args);
      if (!deletes) return [];
      const elsewhere = head.options.find((o) => o.name === "--work-tree" || o.name === "--git-dir");
      if (elsewhere) return [refuse(`With \`${elsewhere.name}\` Orchid can't tell which files \`git clean\` deletes. Leave it out: run git clean in the folder itself.`)];
      const paths = named.length ? named : ["."];
      const takes = taking(paths);
      const spots = paths.map(spot);
      // git refuses a path outside its repository: nothing there is looked at.
      const inside = dir !== UNKNOWN && boundary !== undefined && within(boundary, dir);
      const at = (spots.includes(undefined) ? ["."] : (spots as string[]).filter((s) => !inside || !/^\.\.(?:\/|$)/.test(s))).map(inTop);
      // A folder Orchid can't list git can't either, and leaves alone, unless the line opens it first.
      const shut = scope.opens ? at.map((p) => closedVerdict(p, scope, `git clean ${args.join(" ")}`)).find((v) => v) : undefined;
      if (shut) return [shut];
      const keys = () => at.flatMap((p) => secretsAt(p, scope)).filter((f) => takes(f) && !st.changed.some((c) => c.path === f && c.status === "A"));
      // Files `-e` names stay. Only a plain name is worked out; for any other pattern each file is asked about.
      const plain = patterns.every((p) => /^[\w.-]+$/.test(p));
      const kept = (file: string) => file.split("/").some((part) => patterns.includes(part));
      // A pattern may take a whole folder, with what `-e` or .gitignore names in it.
      const whole = paths.some(loose);
      // With -X any file here may be an ignored one: git also reads rules the state doesn't, such as .git/info/exclude.
      const goes = (file: string) => whole || ignored === "only" || !plain || !kept(file);
      // A worker's place gets the owner's own files anew as its next session starts.
      const inReach = changedIn(st, (c) => c.status !== "D" && takes(c.path) && !(scope.worktree && OWNER_FILES.has(c.path)));
      const lost = inReach.filter((c) => c.path === "*" || (c.status === "A" && goes(c.path)));
      // -x and -X delete ignored files too.
      const secrets = ignored || whole ? keys().filter(goes) : [];
      const reignores = scope.reignores || head.options.some((o) => o.name === "-c" && /^core\./i.test(o.value ?? ""));
      if (reignores && (lost.length < inReach.length || secrets.length < keys().length)) return [refuse(`\`${commandPreview(`git clean ${args.join(" ")}`, 80)}\` runs on a line that may change which files git ignores or tracks, so Orchid can't tell what it deletes. Run it as its own command.`)];
      // Told twice, it deletes the repositories inside too; without -x, none that git ignores (the snapshot lists the others).
      const repos: string[] = [];
      if (twice) for (const p of at) secretsAt(p, scope, repos);
      const inner = repos.filter((r) => r && takes(r) && goes(r) && (ignored || whole || (st.nested?.includes(r) ?? true)));
      return [...(secrets.length ? [secretsAsk("git clean", secrets)] : []), ...reposAsk("git clean", inner), ...discard("git clean: deletes files that were never committed", lost.map(lossOf))];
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
      if (sub === "restore" && spares("--staged", "-S") && !has("--worktree", "-W")) return [];
      const dash = args.indexOf("--");
      // Without `--`, a checkout's word that is a file here is one: git refuses a line that could mean a branch of that name too.
      const file = (w: string) => loose(w) || fromTop(w) || existsSync(path.resolve(dir === UNKNOWN ? inTop(".") : dir, w));
      const paths = dash >= 0 ? args.slice(dash + 1) : sub === "restore" ? positional(args) : has("-b", "-B", "--orphan") ? [] : positional(args).filter(file);
      if (paths.length) return discard(`git ${sub} ${paths.map(quotedName).join(" ")}: throws away uncommitted changes there`, changedLost(paths, sub === "restore" && restoresCommit(args)));
      if (has("-f", "--force", "--discard-changes")) return discard(`git ${sub} --force: throws away uncommitted changes`, changedLost());
      return [];
    }
    case "switch":
      return has("-f", "--force", "--discard-changes") ? discard("git switch --discard-changes: throws away uncommitted changes", changedLost()) : [];
    case "stash":
      if (!["drop", "clear"].includes(args[0] ?? "")) return [];
      return [...(scope.stashed ?? []), ...(st.hasStash() ? [history(`git stash ${args[0]}: deletes saved stash entries`, [`stash entries${st.stashTip?.() ? ` (the latest is ${st.stashTip()!.slice(0, 10)})` : ""}`], false)] : [])];
    case "worktree":
      if (args[0] === "prune") return [history("git worktree prune: forgets worktrees whose folders are gone", ["worktree records"], false)];
      if (args[0] === "remove") {
        const p = positional(args.slice(1))[0];
        const file = p ? resolvePath(dir, p, sourceOf(p)) : undefined;
        const own = scope.worktree ? place(scope.worktree) : undefined;
        if (file && scope.worktree && (file === LOOP || own === undefined || within(file, own))) return [{ class: "never", kind: "delete", problem: "Removing your own worktree loses your place. Orchid never lets an agent do that." }];
        if (scope.worktree) return [{ class: "never", kind: "delete", problem: `\`git worktree remove ${p ?? ""}\` removes another worktree. Agents act only in their own.` }];
        return [history(`git worktree remove ${p ?? ""}${has("-f", "--force") ? " --force" : ""}`, [`the worktree at ${p ?? "?"} and anything uncommitted in it`], false)];
      }
      return [];
    case "commit":
      return has("--amend") ? [history("git commit --amend: rewrites the last commit", st.commits("HEAD~1..HEAD"))] : [];
    case "rebase":
      return spares("--abort", "--continue", "--skip", "--quit", "--show-current-patch", "--edit-todo") ? [] : [history(`git rebase ${args.join(" ")}: rewrites commits`, st.commits(`${positional(args)[0] ?? "@{upstream}"}..HEAD`))];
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
  return checkedDecision(() => destructiveDecision(command, scope), refuse);
}

/** git subcommands after which `git clean` deletes what it would have before them, or less. */
const KEEPS_CLEAN = new Set(["status", "diff", "log", "show", "fetch", "push", "add", "commit", "branch", "tag", "remote", "rev-parse", "rev-list", "merge-base", "ls-files", "ls-tree", "cat-file", "check-ignore", "describe", "shortlog", "blame", "grep"]);
const READERS = new Set(["cd", "pwd", "cat", "ls", "echo", "printf", "grep", "rg", "head", "tail", "test", "[", "[[", "diff", "wc", "cut", "tr", "jq", "stat", "which", "basename", "dirname", "sleep", "kill", "wait"]);
const IGNORE_FILE = /gitignore|info\/exclude|excludesfile/i;
/** A line whose commands may not run in the order they are written. */
const ANY_ORDER = /(?:^|[;&|(){}\n!'"]|\b(?:do|then|else|time|builtin|command)\s)\s*(?:for|while|until|select|function|trap|coproc)\b|\(\)|(?<![&>])&(?![&>\d])/;
/**
 * Whether that holds for `command`. Quoted text is no command, but where a quote may be no quote (a comment, `<<`, `$'`),
 * holds one that is run (`bash -c`, `eval`, `"$(...)"`) or is left unread, all of it counts.
 */
function anyOrder(command: string): boolean {
  const line = command.replace(/\\\n/g, "");
  const bare = line.replace(/\\.|'[^']*'|"(?:[^"\\$`]|\\.|\$(?:\w|\{\w+\}))*"/gs, "_");
  return ANY_ORDER.test(/#|<<|\$'|\s-\w*c\b|\beval\b/.test(line) || /['"]/.test(bare) ? line : bare);
}
/**
 * Whether a command may change which files a later `git clean` on its line deletes: an ignore file, or what git tracks.
 * shortcut: a script that edits .gitignore isn't seen; look for it in files the line names if that ever bites.
 */
function shiftsClean(words: string[], state: WorkState, dynamic: boolean[], free: (i: number) => boolean): boolean {
  const name = commandName(words[0] ?? "");
  // A word bash works out may name one, unless it is in the session's own temp folder.
  if (name !== "git") return !READERS.has(name) && words.some((w, i) => IGNORE_FILE.test(w) || (dynamic[i] && !free(i)) || /^\.[^/]*[*?[{]/.test(path.basename(w)));
  const args = words.slice(1);
  const at = parseGitArgs(args).end;
  const sub = gitSubcommand(args[at]) ?? "";
  const rest = args.slice(at + 1).filter((a) => a !== "-q" && a !== "--quiet");
  // `git diff --output=<file>` writes one.
  if (KEEPS_CLEAN.has(sub)) return rest.some((a) => a.startsWith("--ou"));
  // `list` only reads; a new branch here changes no file.
  const form = `${sub} ${rest[0]}`;
  if (sub === "config" && /^(?:--get|--list$|-l$|get$|list$)/.test(rest[0] ?? "")) return false;
  if (form === "worktree list" || form === "stash list" || (rest.length === 2 && (form === "checkout -b" || form === "switch -c"))) return false;
  const cleaned = cleanArgs(rest);
  if (sub === "clean" && !cleaned.deletes) return false;
  // These put back what git has already, or delete what it doesn't: only an uncommitted ignore file changes.
  const back =
    (sub === "clean" && !cleaned.ignored) ||
    (sub === "reset" && rest.every((a) => a.startsWith("-") || a === "HEAD")) ||
    (sub === "checkout" && (rest[0] === "--" || rest.join(" ") === ".")) ||
    (sub === "restore" && !restoresCommit(rest));
  return !back || state.changed.some((c) => c.path === "*" || path.basename(c.path) === ".gitignore");
}

/** What a `git stash` that saves work takes, for a drop later on its line: any changed file, and with -a the ignored keys. Undefined for any other command. */
function stashTakes(words: string[], scope: DestructiveScope): DestructiveVerdict[] | undefined {
  const args = commandName(words[0] ?? "") === "git" ? words.slice(1) : [];
  const at = parseGitArgs(args).end;
  const rest = args.slice(at + 1);
  if (gitSubcommand(args[at]) !== "stash" || !/^(?:-.*|push|save|)$/s.test(rest[0] ?? "")) return undefined;
  const lost = changedIn(scope.state, () => true).map(lossOf);
  const keys = rest.some((a) => /^-[a-zA-Z]*a|^--a/.test(a)) ? secretsAt(place(scope.worktree ?? scope.root) ?? "", scope) : [];
  return [...(lost.length ? [{ class: "ask" as const, kind: "discard" as const, what: "deletes the stash this line makes", lost, ownWork: Boolean(scope.worktree) }] : []), ...(keys.length ? [secretsAsk("git stash -a", keys)] : [])];
}

function destructiveDecision(command: string, scope: DestructiveScope): DestructiveVerdict | undefined {
  const start = scope.cwd ?? scope.worktree ?? scope.root;
  const found: DestructiveVerdict[] = [];
  let moved = false;
  const targets = lineTargets(command, start, scope.ownTmp);
  // Anywhere on the line: `find -exec chmod`, a loop's last command and code (`os.chmod`) open one too.
  // shortcut: a script file that opens a folder isn't seen; look for it in files the line names if that ever bites.
  let now: DestructiveScope = { ...scope, targets, opens: /chmod|chown|chgrp|setfacl/i.test(command) };
  const shifts = () => (now = { ...now, reignores: true });
  const ignores = (r: { op: string; target: { text: string; source?: string } }) => void (r.op.includes(">") && (IGNORE_FILE.test(r.target.text) || (/[$`]/.test(r.target.text) && !holdsNoWork(r.target, targets))) && shifts());
  const look = (words: string[], dynamic: boolean[], sources: string[]): undefined => {
    if (shiftsClean(words, scope.state, dynamic, (i) => holdsNoWork({ text: words[i]!, source: sources[i]! }, targets))) shifts();
    const stashed = stashTakes(words, scope);
    if (stashed) now = { ...now, stashed };
    if (commandName(words[0] ?? "") === "git" && ["add", "stage"].includes(gitSubcommand(words[1 + parseGitArgs(words.slice(1)).end]) ?? "")) now = { ...now, added: true };
  };
  if (anyOrder(command)) walkCommands<true>(command, start, (words, _at, _depth, dynamic, _patterns, sources) => look(words, dynamic, sources), () => undefined as unknown as true, 0, (r) => ignores(r), undefined, { targets });
  walkCommands<true>(
    command,
    start,
    (words, at, _depth, dynamic, _patterns, sources) => {
      const name = commandName(words[0] ?? "");
      const args = words.slice(1);
      const verdicts = commandVerdicts(words, at.dir, now, sources, { dirKnown: at.dir !== UNKNOWN, ...(at.lastCd ? { cd: at.lastCd } : {}) });
      look(words, dynamic, sources);
      found.push(...(moved && (deletes(name, args) || verdicts.some((v) => v.class === "ask" && v.kind === "delete")) ? [runAlone(words.join(" "))] : verdicts));
      if (!scope.unlisted || !moves(name, args)) return undefined;
      moved = true;
      // What moved holds whatever it held before: writing over it counts as work lost.
      const boundary = place(scope.worktree ?? scope.root) ?? "";
      const p = positional(args);
      const to = p.length ? resolvePath(at.dir, p.at(-1)!, sources[words.indexOf(p.at(-1)!)]) : undefined;
      if (to && to !== LOOP) now = { ...now, state: { ...now.state, changed: [...now.state.changed, ...(isFolder(to) ? p.slice(0, -1).map((w) => path.join(to, path.basename(w))) : [to]).map((f) => ({ path: nameIn(boundary, f), status: "A" as const }))] } };
      return undefined;
    },
    () => undefined as unknown as true,
    0,
    (r, at, places) => {
      ignores(r);
      // `> file` empties a file: a loss only when it held uncommitted work.
      if (r.op !== ">" && r.op !== ">|" && r.op !== "&>") return undefined;
      if (/^\/dev\//.test(r.target.text)) return undefined;
      const file = resolvePath(at.dir, r.target.text, r.target.source) ?? (places && places !== "fresh" ? afterScratchCd(places, r.target, now) : undefined);
      // The cd itself landed in scratch, but a child may still be a link out.
      if (file && scope.ownTmp && scope.unlisted && at.dir !== UNKNOWN && within(scope.ownTmp, at.dir) && !path.isAbsolute(r.target.text)) {
        const own = place(scope.ownTmp);
        const worktree = scope.worktree && place(scope.worktree);
        // A link to the worker's own checkout still gets its protected-file and dirty-file checks.
        const checked = worktree && within(worktree, file) && !shellWriteProblem(file, { kind: "worker", root: scope.root, worktree: scope.worktree });
        if (!own || file === LOOP || (!within(own, file) && !checked)) found.push(refuse(`\`> ${r.target.text}\` may lead out of your temp folder: ${INSTRUCTIONS.noLink.say}.`));
      }
      // The session's own temp folder holds no work.
      const temp = (places === "fresh" && freshChild(r.target)) || holdsNoWork(r.target, targets);
      if (file === undefined && scope.unlisted && !temp) found.push(refuse(`Orchid can't tell which file \`> ${r.target.text}\` empties.${namedCauses({ target: r.target, redirect: true, line: targets, dirKnown: at.dir !== UNKNOWN, ...(at.lastCd ? { cd: at.lastCd } : {}), ...(scope.worktree ? { worktree: scope.worktree } : {}) })}`));
      const boundary = place(scope.worktree ?? scope.root);
      if (file && file !== LOOP && boundary !== undefined && within(boundary, file)) {
        const relp = nameIn(boundary, file);
        const shut = closedVerdict(file, scope, `> ${relp}`);
        if (shut) found.push(shut);
        const secrets = secretsAt(file, scope);
        if (secrets.length) found.push(secretsAsk(`> ${quotedName(relp)}`, secrets));
        const [hit] = changedIn(now.state, (c) => c.status !== "D" && c.path === relp, file);
        if (hit && moved) found.push(runAlone(`> ${relp}`));
        else if (hit) found.push({ class: "ask", kind: "delete", what: `> ${quotedName(relp)}: empties a file with ${hit.status === "A" ? "work never committed" : "uncommitted changes"}`, lost: [lossOf(hit)], ownWork: Boolean(scope.worktree) });
      }
      return undefined;
    },
    undefined,
    { targets },
  );
  return worst(found);
}

/** WorkState from the main repository and a snapshot diff (src/backup), without running git in the worktree. */
export function gitWorkState(root: string, input: Omit<WorkState, "tracked" | "commits" | "headPushed" | "hasStash" | "stashTip">): WorkState {
  // A read git can't answer never says "nothing to lose" (#322): the path counts as tracked (so it
  // is archived), the range as holding commits (so the owner is asked), and a stash as there.
  const head = input.head;
  return {
    ...input,
    staged: () => {
      const r = trackedFiles(root);
      return r.ok ? new Set(r.out) : undefined;
    },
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
    stashTip: () => {
      const r = commitAt(root, "refs/stash");
      return r.ok ? r.out : undefined;
    },
  };
}
