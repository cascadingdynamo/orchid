import { homedir } from "node:os";
import path from "node:path";
import { quote } from "../sandbox/sandbox.js";
import { commandName } from "../shell/command-name.js";
import { braceWords, extglobAt, globEscape, globUnescape, hasGlob, LIT, mayExpand, mayExpandPastTilde, mayStartWith, unmarked } from "../shell/glob.js";
import { MAY_NAME_AT } from "../shell/shell.js";
import { mayHave, readings, settingValues, surelyHas, type ReadOption } from "../shell/options.js";
import { flagOnlyWord, readOnlyProblem, sedOnlyPrints } from "../supervisor/readonly.js";
import { remotePath, remoteWords } from "./remote.js";

/**
 * THE ONE TABLE of what a program writes (#226 round 14, #317 class 5): for each program, which words
 * of its command it writes, and how each lands. Before it, the PreToolUse hook (src/authority/bash.ts)
 * knew cp, mv, sed and the rest, and the permission callback's read-only checks
 * (src/supervisor/readonly.ts) knew sort -o, uniq's second operand and find -fprint, each in its own
 * way, and each missed what the other knew. Both now ask `programWrites`: the hook and the callback
 * (through shellAuthorityProblem) judge every word it returns against the protected paths, and the
 * callback refuses a read-only program that writes anything (src/supervisor/permissions.ts).
 *
 * The reading only over-refuses (#317 class 1): a word bash may rewrite is returned with its glob
 * source, judged as every protected path it may be; a form Orchid can't read is a refusal (a string).
 * Option words bash may turn into another option were refused before (bash.ts optionMayHide).
 */

/**
 * A command word: its text and its glob source (src/shell/glob.ts). `made` marks a word Orchid made
 * itself (xargs' input, find's `{}`): it may be any name, and is never matched against the disk.
 */
export interface Arg {
  text: string;
  source: string;
  made?: boolean;
  /** bash makes exactly one word of it, whatever it expands to: every expansion double-quoted (shell.ts Word.single). */
  single?: boolean;
}

/**
 * A source landing in a target (cp, mv, ln, install, rsync): `<target>/<its name>`, or `<target>/<its
 * path>` for cp --parents and rsync -R (the Written's own text). Judged only when the target is a
 * folder (bash.ts landedProblem): a copy to a name that is no folder writes that name alone.
 */
export interface Landing {
  target: Arg;
  /** The source word as written. */
  source: Arg;
  /** `name`: it lands as its last name, which the disk may tell for a glob; `path`: as the path in the Written. */
  how: "name" | "path";
  /** It lands in the target whether or not the target is a folder now: rsync makes the folder for a target ending in /, more than one source, -R or --mkpath. */
  always?: boolean;
  /** rsync: it lands in the target when the source is a folder (`rsync -a src dst` makes dst/src). */
  ifSourceFolder?: boolean;
  /** A backup suffix (`-S .md`): the landed name with it is written too. */
  suffix?: Arg;
}

/** A path a command writes, as bash.ts judges it. */
export interface Written extends Arg {
  /** A folder may be written whole there (a recursive copy, -T). */
  tree?: boolean;
  /**
   * mv (round 16): written whole only when one of these sources may be a folder (bash.ts folderNow). A
   * move takes what it moves whole, so a file moved into a folder another command makes is that file,
   * judged as cp judges it: `<target>/<its name>` and the target's name.
   */
  treeIf?: Arg[];
  /** A folder another folder's contents land in (`cp -r src/. dst`, `rsync -a src/ dst/`): judged by what it holds. */
  contents?: boolean;
  /** A source landing in a target folder. */
  lands?: Landing;
  /** A copy's target: judged as written only when it is not a folder now (then the sources land in it instead). */
  unlessFolder?: boolean;
  /** Written from a folder Orchid can't place (find -execdir runs in each found file's folder). */
  unplaced?: boolean;
  /** A link may be made at this name (round 20): the one answer to "does this command make links", for every checker. */
  link?: LinkMade;
  /** Why Orchid reads this as written at all, shown in place of a checker's own text (perl read as in place where it can't be sure). */
  why?: string;
}

/**
 * How a command may make a link at a name it writes (#226 round 20, #317 class 1). THE one source for
 * whether a command makes links: the line rule (line-disk.ts diskEffect) and the hook (bash.ts) read
 * this mark, never the program's name, so a runner the table reads (find -exec, -execdir, -ok, -okdir)
 * carries its command's mark with its names. Before it, line-disk.ts asked whether the OUTER program
 * was ln, cp, mv or rsync, and `find . -exec ln -s .claude r \; && cp evil r/settings.json` made no link.
 */
export interface LinkMade {
  /** "link": a link is made here (ln). "copy": one may be (a copy or move that makes, copies or moves a link). */
  how: "link" | "copy";
  /**
   * ln: the link's target as written, and how the OS reads it: "link" (a symbolic link, from its own
   * folder), "cwd" (ln -r, and a hard link with -L: the file named, from where ln runs), "relocate" (a
   * hard link without -L: the file named, unless it is a symbolic link, whose TEXT is then put here
   * and read from this folder). Absent: Orchid can't tell where it leads. line-disk.ts linkTarget places it.
   */
  target?: { source: Arg; from: "link" | "cwd" | "relocate" };
  /**
   * A link here may carry a source link's text to a new folder (round 20, the review of 68723c39): a hard
   * link to a symbolic link (ln's default -P, cp -l), or a copy or move of one (cp -P/-d/-a, rsync -l/-a,
   * mv). Its relative text is read from the NEW folder, so where it leads is recomputed there (ln,
   * "relocate") or unknown (the rest). test/authority/link-makers.test.ts checks every program on disk.
   */
  relocates?: true;
  /** A mv whose options are all on NO_LINK_OPTIONS: a link here only by moving one of these sources. */
  ifMoved?: Arg[];
  /** An in-place edit's backup (backups): a link only where the file edited is one when the edit runs. */
  backup?: true;
}

/** A file or folder a command hard-links (round 20): a hard link to a protected file is that file. */
export interface HardLink {
  source: Arg;
  /** rsync --link-dest: every file the folder holds is hard-linked. */
  folder?: boolean;
  /** From a folder Orchid can't place (find -execdir). */
  unplaced?: boolean;
}

/** What a program writes: the words, or why Orchid can't tell. */
export type Writes = Written[] | string;

/** An option's value as a word: its text and its glob source (src/shell/options.ts). */
const valueArg = (o: ReadOption): Arg => ({ text: o.value ?? "", source: o.valueSource ?? o.value ?? "" });

/** The options of one reading that may be any of `names`. */
const given = (options: ReadOption[], names: string[]) => options.filter((o) => o.could.some((c) => names.includes(c)));

/**
 * A small GNU-style option reader for the programs with no table in src/shell/options.ts: short
 * letters bundled, the first valued one taking the rest or the next word; long options in any prefix
 * GNU getopt takes (`--out` is --output), a valued one taking `=value` or the next word; everything
 * after `--` an operand. An unknown long option is kept by its name. Options may stand after operands
 * (GNU permutes; a program that stops reading at the first operand only writes less).
 */
interface Simple {
  /** Short letters that take a value. */
  valued: string;
  /** Long options that take a value. */
  long: string[];
  /** Long options that take a value only attached (`--backup=x`). */
  optional?: string[];
  /** The other long options, so an abbreviation is told apart. */
  flags?: string[];
}

interface SimpleOption {
  could: string[];
  value?: Arg;
}

function readSimple(args: Arg[], spec: Simple): { options: SimpleOption[]; operands: Arg[] } {
  const options: SimpleOption[] = [];
  const operands: Arg[] = [];
  const all = [...spec.long, ...(spec.optional ?? []), ...(spec.flags ?? [])];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const t = a.text;
    if (t === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (a.made || t === "-" || !t.startsWith("-")) {
      operands.push(a);
      continue;
    }
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = eq < 0 ? t : t.slice(0, eq);
      const could = all.includes(name) ? [name] : name.length >= 3 ? all.filter((l) => l.startsWith(name)) : [];
      if (!could.length) {
        options.push({ could: [name] });
        continue;
      }
      const attached = eq < 0 ? undefined : { text: t.slice(eq + 1), source: a.source.slice(a.source.indexOf("=") + 1) };
      const takes = could.some((c) => spec.long.includes(c));
      const value = attached ?? (takes ? args[++i] : undefined);
      options.push({ could, ...(value ? { value } : {}) });
      continue;
    }
    for (let j = 1; j < t.length; j++) {
      const c = t[j]!;
      if (!spec.valued.includes(c)) {
        options.push({ could: [`-${c}`] });
        continue;
      }
      const rest = t.slice(j + 1);
      // An attached value's source: the word's own source from the same place (a short option's letters are plain).
      const value = rest !== "" ? { text: rest, source: a.source.slice(a.source.length - rest.length) } : args[++i];
      options.push({ could: [`-${c}`], ...(value ? { value } : {}) });
      break;
    }
  }
  return { options, operands };
}

const values = (options: SimpleOption[], names: string[]) => options.filter((o) => o.could.some((c) => names.includes(c)) && o.value).map((o) => o.value!);

/** The operands of a program whose options take no value Orchid needs (rm, unlink, ed): every word not an option, and every word after `--`. */
function plainOperands(args: Arg[]): Arg[] {
  const end = args.findIndex((a) => a.text === "--" && !a.made);
  const before = end < 0 ? args : args.slice(0, end);
  return [...before.filter((a) => a.made || a.text === "-" || !a.text.startsWith("-")), ...(end < 0 ? [] : args.slice(end + 1))];
}

/**
 * Programs that run a script Orchid doesn't read (perl -e, ed's and ex's commands, which may run a shell
 * with `!`): the table gives the files they edit in place, but the script may write any file (round 26).
 * line-disk.ts reads them as writing anywhere, and a runner's command (innerWrites) is refused for them.
 */
export const SCRIPTED: ReadonlySet<string> = new Set(["perl", "ed", "ex"]);

/** Every program whose writes Orchid reads, and how (round 14: one table for the hook and the callback). */
export const WRITERS: Record<string, (args: Arg[]) => Writes> = {
  cp: (a) => copyWrites("cp", a),
  mv: (a) => copyWrites("mv", a),
  ln: (a) => copyWrites("ln", a),
  install: (a) => copyWrites("install", a),
  rsync: (a) => copyWrites("rsync", a),
  tee: (a) => readSimple(a, { valued: "", long: [], optional: ["--output-error"], flags: ["--append", "--ignore-interrupts"] }).operands,
  rm: (a) => plainOperands(a),
  unlink: (a) => plainOperands(a),
  shred: (a) => readSimple(a, { valued: "ns", long: ["--iterations", "--size", "--random-source"], optional: ["--remove"], flags: ["--force", "--exact", "--verbose", "--zero"] }).operands,
  truncate: (a) => readSimple(a, { valued: "rs", long: ["--reference", "--size"], flags: ["--no-create", "--io-blocks"] }).operands,
  // touch only makes an empty file or changes a file's times, never its content: an empty protected
  // file holds no settings, rules or roadmap an agent could use, so touch writes nothing Orchid judges.
  touch: () => [],
  // A `.git` folder made by hand is one git may pass by or open (#283 review): judged as a write there.
  mkdir: (a) => readSimple(a, { valued: "m", long: ["--mode"], optional: ["--context"], flags: ["--parents", "--verbose", "--help", "--version"] }).operands,
  dd: (a) => ddWrites(a),
  sed: (a) => sedWrites(a),
  perl: (a) => perlInPlace(a),
  // ed and ex write the file they edit with `w`, from commands on stdin Orchid doesn't read.
  ed: (a) => readSimple(a, { valued: "p", long: ["--prompt"] }).operands,
  ex: (a) => readSimple(a, { valued: "cSTuwWi", long: [] }).operands.filter((o) => !o.text.startsWith("+")),
  sort: (a) => sortWrites(a),
  uniq: (a) => uniqWrites(a),
  find: (a) => runnerWrites("find", a),
  fd: (a) => runnerWrites("fd", a),
  fdfind: (a) => runnerWrites("fdfind", a),
  tree: (a) => readings("tree", a).flatMap((r) => given(r.options, ["-o"]).map(valueArg)),
  tar: (a) => tarWrites("tar", a),
  gtar: (a) => tarWrites("gtar", a),
  bsdtar: (a) => tarWrites("bsdtar", a),
  zip: (a) => zipWrites(a),
  xxd: (a) => xxdWrites(a),
  patch: (a) => patchWrites(a),
};

/**
 * THE ALLOWLIST of options that never make a link, per copying program (#226 round 17, #317 class 1),
 * beside the table of what each writes. The line rule (line-disk.ts diskEffect) reads a cp or rsync
 * as making no link, and a mv as making one only by moving one, ONLY when every option the command
 * carries is listed here for its program (onlyNoLinkOptions). Any other option counts as maybe
 * making a link: one this list leaves out, one the reader can't place, an abbreviation that may be
 * one left out, a word bash may rewrite into an option. Round 16 named the safe case ("plain cp makes
 * no link") but checked it by leaving out the options known to make links, and missed `cp -s`, which
 * links a plain file: `cp -s .claude/settings.json r && cp evil r` wrote settings.json.
 *
 * Left out on purpose (each makes, copies or keeps a link, or puts one at a new name):
 * - cp: -s/--symbolic-link and -l/--link (link the source), -a/--archive, -d, -P/--no-dereference,
 *   -R/-r/--recursive, -H and --preserve (copy links as links, or hard links among sources),
 *   --keep-directory-symlink, -b/--backup and -S/--suffix (rename a target that may be a link), BSD
 *   -c (clonefile), --copy-contents, -Z/--context;
 * - mv: -b/--backup and -S/--suffix (as cp), --exchange (puts the target, which may be a link, at the
 *   source's name), -Z/--context. mv moves a link it is given as a link: its rule needs plain sources;
 * - rsync: -l/--links, -a/--archive, -H/--hard-links, --link-dest, --copy-dest, --compare-dest,
 *   -L/--copy-links, -k/--copy-dirlinks, -K/--keep-dirlinks, --copy-unsafe-links, --safe-links,
 *   --munge-links, -R/--relative (implied folders may be sent as links), -b/--backup, --backup-dir,
 *   --suffix, -D/--devices/--specials, --inplace, and everything else (-e, --files-from, ...).
 *
 * With only these, cp follows a source that is a link and copies no folder, and rsync skips links
 * ("skipping non-regular file"): neither makes one. test/authority/no-link-options.test.ts runs every
 * option listed here for real, against sources that are links and folders and a target that already
 * holds links, and checks that no new link appears.
 */
export const NO_LINK_OPTIONS: Readonly<Record<"cp" | "mv" | "rsync", readonly string[]>> = {
  cp: [
    "-f", "-i", "-n", "-p", "-L", "-u", "-v", "-x", "-t", "-T",
    "--force", "--interactive", "--no-clobber", "--dereference", "--update", "--verbose", "--one-file-system", "--target-directory", "--no-target-directory",
    "--attributes-only", "--debug", "--no-preserve", "--parents", "--reflink", "--remove-destination", "--sparse", "--strip-trailing-slashes", "--help", "--version",
  ],
  mv: [
    "-f", "-i", "-n", "-u", "-v", "-t", "-T",
    "--force", "--interactive", "--no-clobber", "--update", "--verbose", "--target-directory", "--no-target-directory", "--debug", "--no-copy",
    "--strip-trailing-slashes", "--help", "--version",
  ],
  rsync: [
    "-v", "-q", "-c", "-r", "-d", "-p", "-t", "-o", "-g", "-E", "-n", "-W", "-x", "-u", "-z", "-i", "-h", "-P",
    "--verbose", "--quiet", "--checksum", "--recursive", "--dirs", "--perms", "--times", "--owner", "--group", "--executability", "--dry-run", "--whole-file",
    "--one-file-system", "--update", "--compress", "--itemize-changes", "--human-readable", "--partial", "--progress", "--stats", "--mkpath", "--delete",
    "--exclude", "--include", "--help", "--version",
  ],
};

/**
 * Whether every option of a cp, mv or rsync command is on its program's allowlist of options that make
 * no link (NO_LINK_OPTIONS), in every reading of its words (both where options may stand). False for
 * any other program, a word Orchid made (xargs' input: it may be any option), an option the reader
 * can't place, an abbreviation that may be one not listed, or a word bash may turn into an option.
 */
export function onlyNoLinkOptions(program: string, args: readonly Arg[]): boolean {
  const name = commandName(program);
  if (!Object.hasOwn(NO_LINK_OPTIONS, name) || args.some((a) => a.made)) return false;
  const allowed = NO_LINK_OPTIONS[name as keyof typeof NO_LINK_OPTIONS];
  return readings(name, args).every((read) => read.options.every((o) => !o.expands && !o.negated && o.could.length > 0 && o.could.every((c) => allowed.includes(c))));
}

/** The programs WRITERS reads, for the hook's option-word check (bash.ts optionMayHide). */
export const WRITER_NAMES: readonly string[] = Object.keys(WRITERS);

/** What `name` (a command word) writes with `args`: the words, why Orchid can't tell, or none for a program it does not read. */
export function programWrites(name: string, args: Arg[]): Writes {
  const program = commandName(name);
  return Object.hasOwn(WRITERS, program) ? WRITERS[program]!(args) : [];
}

/** The sort options that take a value, GNU's and BSD's. */
const SORT: Simple = {
  valued: "kotST",
  long: ["--key", "--output", "--field-separator", "--temporary-directory", "--buffer-size", "--parallel", "--sort", "--random-source", "--compress-program", "--files0-from", "--batch-size"],
  flags: [
    "--ignore-leading-blanks", "--dictionary-order", "--ignore-case", "--general-numeric-sort", "--human-numeric-sort", "--ignore-nonprinting", "--month-sort",
    "--numeric-sort", "--random-sort", "--reverse", "--version-sort", "--check", "--merge", "--stable", "--unique", "--zero-terminated", "--debug", "--help", "--version",
  ],
};

/** sort writes -o/--output, and its temporary files in -T/--temporary-directory (judged as a file there). */
function sortWrites(args: Arg[]): Writes {
  const { options } = readSimple(args, SORT);
  const temp = values(options, ["-T", "--temporary-directory"]).map((t) => ({ text: `${t.text}/x`, source: `${t.source}/x` }));
  return [...values(options, ["-o", "--output"]), ...temp];
}

const UNIQ: Simple = {
  valued: "fsw",
  long: ["--skip-fields", "--skip-chars", "--check-chars"],
  optional: ["--all-repeated", "--group"],
  flags: ["--count", "--repeated", "--ignore-case", "--unique", "--zero-terminated", "--help", "--version"],
};

/**
 * uniq writes its second operand. An operand bash may rewrite may be two names (`uniq ./*.txt` with
 * two files there writes the second), so each such operand is written too, as every name it may be.
 */
function uniqWrites(args: Arg[]): Writes {
  const { operands } = readSimple(args, UNIQ);
  const out = operands.filter((o, i) => i === 1 || o.made || mayExpand(o.source));
  return [...new Set(out)];
}

/** The find primaries that write the file named after them, and the ones that run a command. */
const FIND_PRINTS = new Set(["-fprint", "-fprint0", "-fls", "-fprintf"]);
const FIND_RUNS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
/** Programs that run another command or a script: under find -exec, what they write is not read here. */
const RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "su", "env", "xargs", "sudo", "doas", "nice", "nohup", "timeout", "command", "exec", "builtin", "eval", "flock", "watch", "stdbuf", "ionice"]);

/**
 * find's writes (round 14): the file after -fprint, -fprint0, -fls and -fprintf, and what the command
 * after -exec, -execdir, -ok and -okdir writes, read through this same table. Each word of the
 * expression is read as a primary, none as a value (a value that is a primary's name only
 * over-refuses). The command runs with `{}` as each file find finds, which Orchid can't name, so a
 * write of a word holding `{}` is refused; -execdir runs it in each found file's folder, so its
 * relative writes are from a folder Orchid can't place. A shell or wrapper there is refused: what it
 * runs is not in the words.
 */
function runnerWrites(program: string, args: Arg[]): Writes {
  const read = RUN_READERS[program]!(args);
  if (typeof read === "string") return read;
  const out: Written[] = [...read.prints];
  for (const run of read.runs) {
    const writes = innerWrites(program, run);
    if (typeof writes === "string") return writes;
    for (const w of writes) {
      if (holdsEach(w) || (w.lands !== undefined && holdsEach(w.lands.source))) return `\`${program} ${run.primary} ${run.words}\` writes {}, each file ${program} finds, which Orchid can't name before it runs, and one may be protected. Name the files to change, or change them with the Edit tool.`;
      // The inner command's own marks (a link, round 20) come with its names.
      out.push(run.cwd === "found" ? { ...w, unplaced: true } : w);
    }
  }
  return out;
}

/**
 * What a runner's command writes (round 26): the table's answer for a program it reads (WRITERS, but
 * not one that runs a script it doesn't read, SCRIPTED); none
 * for a read-only program used read-only (supervisor/readonly.ts, the callback's own list); and for any
 * other, "it may write anything", as line-disk.ts reads such a program at the top of a line. Before,
 * a program the table doesn't read counted as writing nothing here: `find . -exec rename settings.json x
 * .claude/settings.json \;` renamed it away.
 */
function innerWrites(runner: string, run: FindRun): Writes {
  if (Object.hasOwn(WRITERS, run.program) && !SCRIPTED.has(run.program)) return programWrites(run.program, run.args);
  if (readOnlyProblem([run.program, ...run.args.map((a) => a.text)], [run.program, ...run.args.map((a) => a.source)]) === undefined) return [];
  return `\`${runner} ${run.primary} ${run.program}\` runs ${run.program}, which Orchid doesn't read as a writer or a read-only program, so it may change any file. Run it on the files by name, on a line of its own.`;
}

/** The commands a runner runs (find -exec, fd -x), each as its program and words: for the callback's allowlist, as if each stood alone. Undefined for no runner. */
export function runnerCommands(program: string, args: Arg[]): { program: string; args: Arg[]; cwd: FindRun["cwd"] }[] | string | undefined {
  const name = commandName(program);
  if (!Object.hasOwn(RUN_READERS, name)) return undefined;
  const read = RUN_READERS[name]!(args);
  return typeof read === "string" ? read : read.runs.map((run) => ({ program: run.program, args: run.args, cwd: run.cwd }));
}

/**
 * Whether a word of a command run from each found file's folder (round 28: -execdir, -okdir; FindRun.cwd
 * "found") may name a place relative to that folder, which Orchid can't name before it runs: any word but
 * `{}` itself (which -execdir makes `./name`), an absolute path, the program's bare name (k 0), and an
 * option every table of the program says takes no value (readonly.ts flagOnlyWord; round 29).
 */
export function foundFolderWord(program: string, word: Arg, k: number, before: readonly Arg[] = []): boolean {
  if (k === 0) return !path.isAbsolute(word.text) && word.text.includes("/");
  if (word.text === "{}" && !word.made) return false;
  const prior = before.slice(1).map((w) => w.text);
  // After `--` every word is an operand (round 30): only `{}` passes.
  if (prior.includes("--")) return true;
  // An option (round 29): only one every table of the program says takes no value, and none after an
  // operand (round 30). A file may hide in any value, attached or not (`sed "-eR k"`, `grep -fk`).
  if (word.text.startsWith("-")) return !flagOnlyWord(program, word.text, prior);
  return !path.isAbsolute(word.text);
}

/**
 * A word a runner may put each entry it finds in (`{}`, `{}/x`, `a{}b`): THE test of one, for writes and
 * reads alike. A word bash may rewrite (`$X`, `{\{,\}}`) or Orchid made may become `{}`, so it counts too.
 */
export const holdsEach = (word: Arg) => word.made === true || mayExpand(word.source) || word.text.includes("{}");

/**
 * What a runner hands the command it runs (round 22, #226): every entry under its start folders, links
 * included, which that command follows (`find out -exec cat {} +` with out/a/b/lk -> ~/.ssh/id_ed25519
 * reads the key, whether or not find itself follows links). `roots`: the start folders, as written.
 * `writes`: what the runner's own commands write (runnerWrites, round 23): one under a start folder makes
 * the folder the checker walked stale (`-exec ln -s ~/.ssh/k out/z \; -exec cat {} +`).
 * A string: Orchid can't tell them, so the command may reach anything. Undefined: it hands on none.
 * THE one model of a substituted operand: every runner that substitutes one is in HANDS, and the
 * callback judges what each hands on through it (permissions.ts handedProblem).
 */
export type Handed = { roots: Arg[]; writes: Written[] } | string | undefined;

/**
 * The runners that substitute an operand, by program (round 22). xargs is not here: its words come from
 * input Orchid doesn't see, which the callback refuses as such (a word Orchid made).
 * test/authority/runner-operands.test.ts runs each on disk.
 */
export const HANDS: Readonly<Record<string, (args: Arg[]) => Handed>> = {
  find: findHands,
  fd: fdHands,
  fdfind: fdHands,
};

/** The runners' commands, read once (findRead, fdRead): for what they write, hard-link and hand on. */
const RUN_READERS: Readonly<Record<string, (args: Arg[]) => { prints: Arg[]; runs: FindRun[] } | string>> = { find: findRead, fd: fdRead, fdfind: fdRead };

/** find's: when a command it runs holds `{}`, its start folders (the words before its expression; `.` when none). */
function findHands(args: Arg[]): Handed {
  const read = findRead(args);
  if (typeof read === "string") return read;
  if (!read.runs.some((run) => run.args.some((a) => holdsEach(a)))) return undefined;
  let i = 0;
  // find's leading options (-H, -L, -P, -D x, -Ox; bfs's too), then the start folders up to the first word of the expression.
  while (i < args.length) {
    const t = args[i]!.text;
    if (/^-([HLPEXsxd]+|O\d*|j\d+)$/.test(t)) i++;
    else if (t === "-D" || t === "-S") i += 2;
    else break;
  }
  const roots: Arg[] = [];
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a.made || mayExpand(a.source) || mayStartWith(a.source, "-") || mayStartWith(a.source, "(") || mayStartWith(a.source, "!")) break;
    roots.push(a);
  }
  // A word that may be a start folder or the expression's first (`find * -exec`, a word from xargs): Orchid can't tell the folders.
  const next = args[i];
  if (next !== undefined && (next.made || mayExpand(next.source))) return `find's start folder \`${next.text}\` may be any folder`;
  return { roots: roots.length ? roots : [{ text: ".", source: "." }], writes: [] };
}

/** Where fd's command list starts: -x/--exec or -X/--exec-batch, alone or last in a bundle (`-HIx`); a word bash may rewrite counts. */
const fdExecAt = (args: Arg[]) => args.findIndex((a) => a.made || mayExpand(a.source) || /^--exec(-batch)?(=|$)/.test(a.text) || /^-[A-Za-z]*[xX]$/.test(a.text));

/**
 * fd's command (round 22): the words after -x/-X up to `;`, run from where fd runs. fd puts each entry
 * it finds at `{}`, or after the words when none holds one. Its other placeholders ({/}, {//}, {.},
 * {/.}: a name without its folder, a parent) name places Orchid can't tell, and are refused.
 */
function fdRead(args: Arg[]): { prints: Arg[]; runs: FindRun[] } | string {
  const at = fdExecAt(args);
  if (at < 0) return { prints: [], runs: [] };
  const word = args[at]!;
  if (word.made || mayExpand(word.source) || word.text.includes("=")) return `\`fd ${word.text}\` may run a command Orchid can't read from fd's words, and it may write any file. Run the command on the files by name.`;
  let end = at + 1;
  while (end < args.length && args[end]!.text !== ";") end++;
  const inner = args.slice(at + 1, end);
  if (!inner.length) return { prints: [], runs: [] };
  const program = commandName(inner[0]!.text);
  if (RUNNERS.has(program) || mayExpand(inner[0]!.source)) return `\`fd ${word.text} ${inner[0]!.text}\` runs a command Orchid can't read from fd's words, and it may write any file. Run the command on the files by name.`;
  if (inner.some((a) => /\{(\/|\/\/|\.|\/\.)\}/.test(a.text))) return `\`fd ${word.text} ${inner.map((a) => a.text).join(" ")}\` names each file by a part of its path, which Orchid can't place. Use {} or name the files.`;
  const rest = inner.slice(1);
  const each = rest.some((a) => holdsEach(a)) ? rest : [...rest, { text: "{}", source: "{}" }];
  return { prints: [], runs: [{ primary: word.text, program, args: each, words: [inner[0]!.text, ...each.map((a) => a.text)].join(" "), cwd: "runner" }] };
}

/**
 * fd's: with a command (fdRead), every word before it but options, and where it searches when it is
 * given no folder. fd's options are not read by a table here, so a value an option takes counts as a
 * folder too, which only over-refuses; --base-directory and --search-path, which move where it searches,
 * Orchid doesn't read.
 */
function fdHands(args: Arg[]): Handed {
  const read = fdRead(args);
  if (typeof read === "string") return read;
  if (!read.runs.length) return undefined;
  const before = args.slice(0, fdExecAt(args));
  if (before.some((a) => /^--(base-directory|search-path)/.test(a.text))) return "fd's --base-directory or --search-path, which Orchid doesn't read";
  const words = before.filter((a) => !a.text.startsWith("-"));
  return { roots: [...words, ...(words.length < 2 ? [{ text: ".", source: "." }] : [])], writes: [] };
}

/** THE reading of what a command's runner hands on (HANDS), for the callback. */
export function handed(program: string, args: Arg[]): Handed {
  const name = commandName(program);
  if (!Object.hasOwn(HANDS, name)) return undefined;
  const hands = HANDS[name]!(args);
  if (hands === undefined || typeof hands === "string") return hands;
  // `{}` with more path around it (`{}/k`, `{}x`; round 24): through a link to a folder it names what
  // the walk of the start folders never sees, so Orchid can't tell what it reaches.
  const read = RUN_READERS[name]!(args);
  const joined = typeof read === "string" ? undefined : read.runs.flatMap((run) => run.args).find((a) => holdsEach(a) && !(a.source === "{}" && !a.made));
  if (joined !== undefined) return `the command it runs names \`${joined.text}\`, {} with more of a path, which Orchid can't follow through the links it hands on`;
  const writes = runnerWrites(name, args);
  return typeof writes === "string" ? writes : { ...hands, writes };
}

interface FindRun {
  primary: string;
  program: string;
  args: Arg[];
  words: string;
  /**
   * Where the command runs (round 28), which every runner declares: `runner`, the folder the runner runs
   * in (find -exec, fd -x); `found`, each found file's folder (-execdir, -okdir), which Orchid can't name
   * before it runs, so a relative word there names a place Orchid can't judge.
   */
  cwd: "runner" | "found";
}

/**
 * find's expression read once (round 20): the files its print primaries write, and the commands it runs
 * (-exec, -execdir, -ok, -okdir), each as its own program's words. THE one reading of them, for what
 * they write (findWrites) and what they hard-link (programHardLinks). A shell or wrapper there is refused.
 */
function findRead(args: Arg[]): { prints: Arg[]; runs: FindRun[] } | string {
  const prints: Arg[] = [];
  const runs: FindRun[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!.text;
    if (FIND_PRINTS.has(t)) {
      const file = args[i + 1];
      if (file) prints.push(file);
      continue;
    }
    if (!FIND_RUNS.has(t)) continue;
    let end = i + 1;
    while (end < args.length && args[end]!.text !== ";" && !(args[end]!.text === "+" && args[end - 1]?.text === "{}")) end++;
    const inner = args.slice(i + 1, end);
    i = end;
    if (!inner.length) continue;
    const program = commandName(inner[0]!.text);
    if (RUNNERS.has(program) || mayExpand(inner[0]!.source)) return `\`find ${t} ${inner[0]!.text}\` runs a command Orchid can't read from find's words, and it may write any file. Run the command on the files by name.`;
    runs.push({ primary: t, program, args: inner.slice(1), words: inner.map((x) => x.text).join(" "), cwd: t === "-execdir" || t === "-okdir" ? "found" : "runner" });
  }
  return { prints, runs };
}

/** The tar modes that write the archive: create, append, update, catenate. */
const TAR_WRITES_ARCHIVE = ["-c", "-r", "-u", "-A", "--create", "--append", "--update", "--catenate", "--concatenate"];

/**
 * tar's writes (round 14), by GNU tar's table and bsdtar's (src/shell/options.ts): in a mode that
 * writes the archive (c, r, u, A), the archive -f/--file names (`-` is stdout); in any mode, GNU tar's
 * -g/--listed-incremental snapshot file, --index-file and --volno-file. What x writes is asked of the
 * owner (src/supervisor/permissions.ts UNSEEN_ASK), not judged here.
 */
function tarWrites(name: string, args: Arg[]): Writes {
  const out: Written[] = [];
  for (const read of readings(name, args)) {
    const writing = read.options.some((o) => o.expands || o.could.some((c) => TAR_WRITES_ARCHIVE.includes(c)));
    if (writing) out.push(...given(read.options, ["-f", "--file"]).map(valueArg).filter((v) => v.text !== "-"));
    out.push(...given(read.options, ["-g", "--listed-incremental", "--index-file", "--volno-file"]).map(valueArg));
  }
  return out;
}

/** A word that opens a zip -i/-x list: `-i`, `-x`, a bundle ending in one, or --include/--exclude in any prefix. */
const zipList = (t: string) => /^-[A-Za-z0-9]*[ix]$/.test(t) || (/^--[a-z]+$/.test(t) && t.length >= 4 && ["--include", "--exclude"].some((l) => l.startsWith(t)));

/**
 * zip's writes (round 14): the archive, its first operand, with `.zip` added when its name has no
 * suffix (zip adds it); -O/--output-file, where the archive goes instead; and the log -lf/--logfile-path
 * names. An -i/-x list runs to the next option, so the archive is the first operand before the list,
 * or the first after it.
 */
function zipWrites(args: Arg[]): Writes {
  const out: Written[] = [];
  const list = args.findIndex((a) => zipList(a.text));
  const first = (words: Arg[]) => readings("zip", words)[0]?.operandWords[0];
  let archive = first(list < 0 ? args : args.slice(0, list));
  if (archive === undefined && list >= 0) {
    const next = args.findIndex((a, i) => i > list && a.text.startsWith("-") && a.text !== "-");
    archive = next < 0 ? undefined : first(args.slice(next));
  }
  if (archive && archive.text !== "-") {
    out.push(archive);
    if (!path.posix.basename(archive.text).includes(".")) out.push({ text: `${archive.text}.zip`, source: `${archive.source}.zip` });
  }
  for (const read of readings("zip", args)) out.push(...given(read.options, ["-O", "--output-file", "-lf", "--logfile-path"]).map(valueArg));
  return out;
}

/**
 * xxd's writes (round 14): its second operand, the outfile. xxd reads an option by its first letter
 * (`-c 8`, `-c8`, `-cols 8`), so a valued letter followed by more letters takes the next word too.
 */
function xxdWrites(args: Arg[]): Writes {
  const operands: Arg[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.text === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (a.made || a.text === "-" || !a.text.startsWith("-")) operands.push(a);
    else if (/^-[cglnosR][A-Za-z]*$/.test(a.text) || /^-(len|seek|name|offset|cols|groupsize)$/.test(a.text)) i++;
  }
  return operands.slice(1, 2);
}

const PATCH: Simple = {
  valued: "BDFVYzdgiopr",
  long: ["--prefix", "--ifdef", "--fuzz", "--version-control", "--basename-prefix", "--suffix", "--directory", "--get", "--input", "--output", "--strip", "--reject-file", "--quoting-style", "--reject-format", "--read-only"],
  optional: ["--backup-if-mismatch", "--no-backup-if-mismatch"],
  flags: ["--backup", "--context", "--ed", "--normal", "--force", "--ignore-whitespace", "--merge", "--unified", "--forward", "--reverse", "--silent", "--quiet", "--batch", "--set-time", "--set-utc", "--verbose", "--dry-run", "--posix", "--remove-empty-files", "--follow-symlinks", "--help", "--version"],
};

/**
 * patch's writes (round 14): the file it patches (its first operand) or -o/--output, and the reject
 * file -r names. Without either, it writes the files the patch names, which Orchid can't read the way
 * patch does (as git apply, bash.ts patchProblem): refused. -d moves it to another folder first.
 */
function patchWrites(args: Arg[]): Writes {
  const { options, operands } = readSimple(args, PATCH);
  if (options.some((o) => o.could.includes("--dry-run"))) return [];
  if (values(options, ["-d", "--directory"]).length) return "`patch -d` patches files in another folder, which Orchid doesn't follow. Run patch from that folder.";
  const output = values(options, ["-o", "--output"]);
  const written = output.length ? output : operands.slice(0, 1);
  if (!written.length) return "patch writes the files a patch names, and Orchid can't read a patch the way patch does. Make the change with the edit tools, or name the file to patch.";
  return [...written, ...values(options, ["-r", "--reject-file"])];
}

/**
 * THE ONE READING of what cp, mv, ln, install and rsync write (round 13), by the shared option reader
 * (src/shell/options.ts readings: every way the program may read its options, `-t.claude`,
 * `-at.claude`, `--target=` and `--target-dir=` as getopt reads them; rsync's `-t` is --times and its
 * last operand the target). Each source lands in the target (Landing): as `<target>/<its name>`, the
 * whole path with cp --parents, and with rsync -R/--relative the path after its last `/./` (or all of
 * it); `src/.` and rsync's `src/` land their contents, and rsync --files-from lands names Orchid can't
 * see, so the target is judged by what it holds (contentsProblem). The target itself is written when it
 * is no folder (round 14, the disk rule; `-T` says so). Also: mv's sources (it removes them), backups
 * named with -S/--suffix, ln's one operand (a link in `.`), install -d's folders, and rsync's folders
 * and files beside the target (-T, --backup-dir, --partial-dir, --log-file, batches).
 *
 * rsync -R is --relative, not recursive (round 14: `rsync --relative src/./.claude/settings.json .`
 * writes ./.claude/settings.json). rsync's long options are read in any prefix getopt takes (macOS's
 * openrsync takes them; rsync's popt does not, so this only over-reads).
 */
function copyWrites(name: string, args: Arg[]): Writes {
  const out: Written[] = [];
  const rsync = name === "rsync";
  // A source on another host (`host:.orchid`, `rsync://h/m/.git`) lands here as its remote path's last name (#317 review).
  const remote = rsync ? remoteWords(name, args) : new Set<string>();
  const here = (s: Arg): Arg => (remote.has(s.text) ? { text: remotePath(s.text), source: globEscape(remotePath(s.text)) } : s);
  for (const read of readings(name, args)) {
    const writes: Written[] = [];
    // The reader keeps each word as given, so a word Orchid made stays marked.
    const ops: Arg[] = read.operandWords;
    const recursive = name !== "mv" && given(read.options, rsync ? ["-r", "-a", "--recursive", "--archive"] : ["-r", "-R", "-a", "--recursive", "--archive"]).length > 0;
    // A move is whole where what it moves is a folder: judged so where a source may be one (bash.ts).
    const whole = (moved: Arg[]) => (name === "mv" ? { treeIf: moved } : {});
    const filesFrom = rsync && given(read.options, ["--files-from"]).length > 0;
    const relative = rsync && (filesFrom || given(read.options, ["-R", "--relative"]).length > 0);
    const mkpath = rsync && given(read.options, ["--mkpath"]).length > 0;
    const named = rsync ? [] : given(read.options, ["-t", "--target-directory"]).map(valueArg);
    let targets: Arg[] = named;
    let sources: Arg[] = ops;
    if (!named.length) {
      if (ops.length >= 2) {
        targets = [ops.at(-1)!];
        sources = ops.slice(0, -1).map(here);
      } else if (name === "ln" && ops.length === 1) targets = [{ text: ".", source: "." }];
      else {
        // One operand and no target: cp and mv fail, install -d makes it, rsync lists it. Judged as written either way.
        writes.push(...ops);
        sources = [];
      }
    }
    if (name === "install" && given(read.options, ["-d", "--directory"]).length) {
      out.push(...ops);
      continue;
    }
    if (rsync) {
      writes.push(...given(read.options, ["--log-file", "--write-batch", "--only-write-batch"]).map(valueArg));
      // Folders rsync writes into beside the target: a source lands in each, whatever is there now.
      for (const t of given(read.options, ["-T", "--temp-dir", "--backup-dir", "--partial-dir"]).map(valueArg)) {
        for (const s of sources) {
          const landed = landing(t, s, false, true, false);
          if (typeof landed === "string") return landed;
          writes.push(...landed.map((l) => (l === "contents" ? { ...t, contents: true, ...LINK } : { ...l, tree: recursive, lands: { target: t, source: s, how: "name" as const, always: true }, ...LINK })));
        }
      }
    }
    // mv removes what it moves.
    if (name === "mv") writes.push(...sources);
    const noTarget = !rsync && given(read.options, ["-T", "--no-target-directory"]).length > 0;
    const parents = name === "cp" && given(read.options, ["--parents"]).length > 0;
    const suffixes = given(read.options, ["-S", "--suffix"]).map(valueArg);
    for (const t of targets) {
      // The target itself: written whole with -T, or by a recursive copy, when it is no folder now.
      // It is where the link is made when it is no folder (a source lands as it, and -T names it so);
      // a target written with a trailing / is a folder or the command fails: no link there, only under
      // it (round 17), and one only folders' contents land in is a folder.
      const linkAt = (noTarget || landsByName(t, sources, parents, rsync, relative)) && !(/\/$/.test(t.text) && !t.made && !mayExpand(t.source));
      writes.push({ ...t, tree: recursive || (noTarget && name !== "mv"), ...whole(sources), ...(noTarget ? {} : { unlessFolder: true }), ...(linkAt ? LINK : {}) });
      // A backup of the target (-b, -S) is the target moved aside: a link if it was one.
      for (const suffix of suffixes) writes.push({ text: t.text + suffix.text, source: t.source + suffix.source, ...(noTarget ? {} : { unlessFolder: true }), ...LINK });
      if (noTarget) continue;
      // rsync names Orchid can't see land anywhere under the target.
      if (filesFrom) writes.push({ ...t, contents: true, ...LINK });
      const always = rsync && (/\/$/.test(t.text) || sources.length > 1 || relative || mkpath);
      for (const s of sources) {
        const landed = landing(t, s, parents, rsync, relative);
        if (typeof landed === "string") return landed;
        for (const l of landed) {
          if (l === "contents") {
            writes.push({ ...t, contents: true, ...LINK });
            continue;
          }
          const how = parents || relative ? ("path" as const) : ("name" as const);
          const base = { target: t, source: s, how, ...(always ? { always } : {}), ...(rsync ? { ifSourceFolder: true } : {}) };
          writes.push({ ...l, tree: recursive, ...whole([s]), lands: base, ...LINK });
          for (const suffix of suffixes) writes.push({ text: l.text + suffix.text, source: l.source + suffix.source, lands: { ...base, suffix }, ...LINK });
        }
      }
    }
    out.push(...writes);
  }
  return linkMarks(name, args, out);
}

/** A name copyWrites marks as one a link may be made at; linkMarks settles how, by the program and its options. */
const LINK = { link: { how: "copy", relocates: true } } as const satisfies Pick<Written, "link">;

/** Whether some source lands in target `t` as a name of its own (not only a folder's contents, which make `t` a folder). */
function landsByName(t: Arg, sources: Arg[], parents: boolean, rsync: boolean, relative: boolean): boolean {
  return sources.some((s) => {
    const landed = landing(t, s, parents, rsync, relative);
    return typeof landed === "string" || landed.some((l) => l !== "contents");
  });
}

/**
 * The link marks of a copying program's names (round 20; the reading is round 17's). ln makes a link
 * at every name it writes, with where it leads when its target is written out. cp and rsync make none
 * when every option they carry is on NO_LINK_OPTIONS (cp follows a source that is a link, rsync skips
 * one); a mv with only those makes one only by moving one, so its names carry the sources. install
 * copies contents and makes no link. Any other option may make, copy or move one.
 */
function linkMarks(name: string, args: Arg[], out: Written[]): Written[] {
  if (name === "install") return out.map(({ link: _, ...w }) => w);
  if (name === "ln") return lnMarks(args, out);
  if (!onlyNoLinkOptions(name, args)) return out;
  if (name !== "mv") return out.map(({ link: _, ...w }) => w);
  const moved = [...new Set(out.flatMap((w) => (w.lands ? [w.lands.source] : [])))];
  return out.map((w) => (w.link && moved.length ? { ...w, link: { how: "copy", relocates: true, ifMoved: moved } } : w));
}

/**
 * ln's names (round 16): a link at each, leading to its source when Orchid can tell which, read from
 * the link's own folder for a symbolic link and from where ln runs with -r or for a hard link.
 * Unknown where the target is a word bash may rewrite, there is more than one, or the options' reading differs.
 */
function lnMarks(args: Arg[], out: Written[]): Written[] {
  const symbolic = surelyHas("ln", args, ["-s", "--symbolic"]);
  const hard = !mayHave("ln", args, ["-s", "--symbolic"]);
  const relative = surelyHas("ln", args, ["-r", "--relative"]);
  // A hard link follows a symbolic link it is given only with -L (GNU's and BSD's default is -P: the link
  // itself), the last of -L and -P winning (`ln -LP`: the link): the table's to say (options.ts settings).
  const links = settingValues("ln", args, "links")!;
  const follows = links.size === 1 && links.has("follow");
  const known = (symbolic || (hard && links.size === 1)) && (relative || !mayHave("ln", args, ["-r", "--relative"]));
  const from = symbolic ? (relative ? ("cwd" as const) : ("link" as const)) : follows ? ("cwd" as const) : ("relocate" as const);
  const sources = [...new Set(out.flatMap((w) => (w.lands ? [w.lands.source] : [])))];
  return out.map((w): Written => {
    const source = w.lands?.source ?? (sources.length === 1 ? sources[0] : undefined);
    const placed = known && source !== undefined && !source.made && !mayExpand(source.source);
    const relocates = !symbolic && links.has("physical") ? { relocates: true as const } : {};
    return { ...w, link: { how: "link", ...relocates, ...(placed ? { target: { source, from } } : {}) } };
  });
}

/**
 * What a command hard-links (round 20, from bash.ts's check by name): ln without -s for sure, and cp
 * that may be given -l, each source it names; rsync --link-dest, the folder; and the same under find's
 * -exec, -execdir, -ok and -okdir, through this one reading.
 */
export function programHardLinks(name: string, args: Arg[]): HardLink[] | string {
  const program = commandName(name);
  if (Object.hasOwn(RUN_READERS, program)) {
    const read = RUN_READERS[program]!(args);
    if (typeof read === "string") return read;
    const out: HardLink[] = [];
    for (const run of read.runs) {
      const inner = programHardLinks(run.program, run.args);
      if (typeof inner === "string") return inner;
      out.push(...(run.cwd === "found" ? inner.map((h) => ({ ...h, unplaced: true })) : inner));
    }
    return out;
  }
  const out: HardLink[] = [];
  if (program === "rsync") for (const r of readings("rsync", args)) out.push(...given(r.options, ["--link-dest"]).map((o) => ({ source: valueArg(o), folder: true })));
  const hard = (program === "ln" && !surelyHas("ln", args, ["-s", "--symbolic"])) || (program === "cp" && mayHave("cp", args, ["-l", "--link"]));
  for (const read of hard ? readings(program, args) : []) {
    const ops = read.operandWords;
    const toDir = given(read.options, ["-t", "--target-directory"]).length > 0;
    out.push(...(toDir || ops.length === 1 ? ops : ops.slice(0, -1)).map((source) => ({ source })));
  }
  // Each once, whichever readings name it.
  const key = (h: HardLink) => `${h.folder ? "d" : "f"}\0${h.source.text}\0${h.source.source}`;
  return out.filter((h, i) => out.findIndex((o) => key(o) === key(h)) === i);
}

/**
 * Where source `s` lands in target `t`, for each word bash makes of its braces: `<t>/<its last name>`;
 * "contents" when its contents land there (`.`, `..`, `/`, or rsync's trailing `/`); `<t>/<s>` with
 * cp --parents; with rsync -R, `<t>/<the part after its last /./>` and `<t>/<s>` (an rsync without
 * `/./` support lands the whole path), a leading `/` or `./` dropped. A glob in the name stays a glob,
 * judged as every protected name it may be.
 */
function landing(t: Arg, s: Arg, parents: boolean, rsync: boolean, relative: boolean): (Arg | "contents")[] | string {
  const alts = braceWords(s.source);
  if (alts === undefined) return `\`${s.text}\` makes too many names once bash expands its braces, so Orchid can't tell what lands in ${t.text}. Name the files one by one.`;
  const folder = t.source.replace(/\/+$/, "");
  return alts.flatMap((alt): (Arg | "contents")[] => {
    const names = alt.split("/").filter((p) => p !== "");
    const last = names.at(-1) ?? "";
    if (relative) {
      const dot = alt.lastIndexOf("/./");
      const paths = [...new Set([...(dot >= 0 ? [alt.slice(dot + 3)] : []), alt.replace(/^(\.?\/)+/, "")])];
      return paths.map((p) => {
        const rest = p.split("/").filter((x) => x !== "" && x !== ".");
        if (!rest.length) return "contents";
        const source = `${folder}/${rest.join("/")}`;
        return { text: globUnescape(source), source };
      });
    }
    if (!parents && (last === "" || last === "." || last === ".." || (rsync && alt.endsWith("/")))) return ["contents"];
    const source = `${folder}/${parents ? names.join("/") : last}`;
    return [{ text: globUnescape(source), source }];
  });
}

/**
 * dd's writes (round 13): its `of=` operand. dd reads its operands as text (`of=x`), so a word bash
 * may rewrite (`o{f,f}=x`, `{of=x,if=y}`, `of?x`) may become any operand: refused whole.
 */
function ddWrites(args: Arg[]): Writes {
  const expands = args.find((a) => a.made || mayExpand(a.source));
  if (expands) return `\`${expands.text}\` may become another dd operand once bash expands it (\`o{f,f}=x\` is of=x), so Orchid can't tell what dd writes. Write dd's operands out, quoted.`;
  return args.filter((x) => x.text.startsWith("of=")).map((x) => ({ text: x.text.slice(3), source: x.source.slice(x.source.indexOf("=") + 1) }));
}

/**
 * sed's writes (round 13), read both as GNU sed and as BSD sed (src/shell/options.ts): with -i, the
 * files it edits and their backups (`-i.bak`, `-i'bak/*'`); and the files its script writes with
 * `w`, `W` or the s///w flag (sedScriptWrites). A script Orchid can't read (-f, a word bash may
 * rewrite) or can't read reliably, holding w, W or e, is refused, unless the script only prints
 * (sedOnlyPrints) or --sandbox (GNU), which refuses w, r and e, is given.
 */
/**
 * The files a sed command's script reads (round 29: `r`, `R`), in every reading of its options, for the
 * callback, which judges each as a path; or why Orchid can't tell (a script from a file, one bash may
 * rewrite, one it can't read that holds r or R). A script that only prints reads none.
 */
export function sedReads(args: Arg[]): string[] | string {
  const out: string[] = [];
  for (const read of readings("sed", args)) {
    const scripts = given(read.options, ["-e", "--expression"]).map(valueArg);
    const files = given(read.options, ["-f", "--file"]);
    if (!scripts.length && !files.length && read.operandWords.length) scripts.push(read.operandWords[0]!);
    if (files.length && !given(read.options, ["--sandbox"]).length) return `sed ${files[0]!.could[0]} reads its script from a file Orchid can't see, and a script may read any file (r, R). Write the script out with -e.`;
    const unseen = scripts.find((x) => mayExpand(x.source) && !sedRefusesStart(x.source));
    if (unseen) return `bash may rewrite sed's script \`${unseen.text}\`, so Orchid can't tell which files it reads (r, R). Write the script out in quotes.`;
    const script = scripts.map((x) => x.text).join("\n");
    if (sedOnlyPrints(script)) continue;
    const named = sedScriptFiles(script);
    if (named === undefined && /[rR]/.test(script)) return "Orchid can't read this sed script reliably, and it may read a file (r, R). Write the script plainly, with the file to read after r on its own line.";
    out.push(...(named?.reads ?? []));
  }
  return out;
}

/**
 * The backup an in-place edit keeps (sed -i SUFFIX, perl -iSUFFIX): the original is RENAMED there, so
 * a link being edited becomes a link at the backup's name (#648 review: `sed -i.bak s/a/a/ al; echo x >
 * al.bak` wrote through it). Marked as moving a link, like mv. GNU sed and perl put the file's name for
 * each `*`; with a `/` the backup goes to that folder, read from here and from the file's.
 */
function backups(file: Arg, suffix: Arg): Written[] {
  const link: LinkMade = { how: "copy", relocates: true, ifMoved: [file], backup: true };
  if (!suffix.text.includes("*")) return [{ text: file.text + suffix.text, source: file.source + suffix.source, link }];
  const named = suffix.text.split("*").join(path.posix.basename(file.text));
  return [named, path.posix.join(path.posix.dirname(file.text), named)].map((text) => ({ text, source: mayExpand(file.source) ? `${globEscape(path.posix.dirname(text))}/*` : globEscape(text), link }));
}

/** How a perl refusal's cause (Written.why) joins its fixed instruction. */
export const PERL_UNSURE = ", so Orchid reads perl as editing every later word in place. ";

/** A backup suffix that may be anything: a perl in-place edit Orchid can't read (perlSwitches). */
const UNSURE_SUFFIX: Arg = { text: "$S", source: "$S" };

/** Perl's switches that take nothing (perl.c moreswitches; -g is -0777 since 5.36). */
const PERL_FLAGS = new Set([..."acfgnpsStTuUvwWXh"]);

/**
 * perl's switches read only where Orchid can be sure (perl.c moreswitches; cut reviews 4 and 5, the
 * controller's class fix). Every letter must be one whose reading of the rest of its word is confirmed:
 * flags; `-0` and `-l` with their digits; `-i` with the rest as the suffix; `-x` takes the rest; `-C`,
 * `-D`, `-F` take it only up to whitespace, so only a literal rest without any is read (`-F' -pi'` is in
 * place); `-V` only with `:`, `-d` only with `[t]:` or `[t]=` (else the bundle goes on: `-Vpi`, `-dpi` are
 * in place); `-e`, `-E`, `-I` the rest or the next word, whatever it is, so a literal or double-quoted one
 * (`-pe "s/a/$V/"`: one word, never split or dropped) is the value; `-M`, `-m` the rest. A word up to the
 * script is literal, double-quoted with a literal `-` head, or one that ends the switches whatever bash
 * makes of it (plainWord). Anything else may be in place, as main read any `-i`: every later word that
 * isn't plainly a switch is then an edited file, with a backup whose place can't be read (UNSURE).
 * `files`: the words after the switches and the script.
 */
function perlSwitches(args: Arg[]): { inPlace?: Arg; files: Arg[]; why?: string; sure?: { inPlace: Arg; files: Arg[] } } {
  const literal = (a: Arg | undefined) => a !== undefined && !a.made && !mayExpand(a.source);
  // A word bash works out ends the switches only if every word it may become can't start with `-` and it
  // can't vanish, or vanishing leaves a word that ends them too: braces with an empty choice (`{,}`) and
  // globs (nullglob) may vanish; a leading `~` may be anything the line set HOME, PWD or OLDPWD to, even
  // nothing, so it counts only as the last word (whatever it becomes, nothing after it is a file to edit).
  const plainWord = (k: number): boolean => {
    const a = args[k]!;
    if (a.made || mayStartWith(a.source, "-") || braceWords(a.source)?.some((w) => w === "") !== false) return false;
    if (splits(a)) return false;
    // A brace makes several words, each with its own tilde (`~{,+/hk}` is `$HOME $PWD/hk`, `{~,hk}` is `$HOME hk`).
    if (a.source.startsWith("~") || braceWords(a.source)?.some((w) => w.startsWith("~")) !== false) return k === args.length - 1 && braceWords(a.source)?.length === 1;
    const next = args[k + 1];
    return !hasGlob(a.source) || next === undefined || (literal(next) ? !mayStartWith(next.source, "-") : plainWord(k + 1));
  };
  // A value word (after a bare -e, -E, -I) led by a tilde with a `/` after it and nothing else bash works out:
  // one word that never vanishes (`~/lib` is at least `/lib`), whatever HOME holds (`perl -I ~/perl5/lib/perl5 x.pl`).
  const tildeValue = (a: Arg | undefined) => a !== undefined && !a.made && /^~[^/]*\//.test(a.source) && !mayExpandPastTilde(a.source);
  // A double-quoted word whose literal head is a switch: one word, read letter by letter up to its first expansion.
  const quotedSwitch = (a: Arg) => a.single === true && !a.made && /^\u0001?-/.test(a.source);
  // An unquoted expansion's fields split, and a glob before them may vanish (nullglob): `zz*$X` may be `-pi hk`.
  const splits = (a: Arg) => a.single !== true && unmarked(a.source, "$`") >= 0;
  // `why`: what Orchid can't read; the checks judge the files, and show it in place of their own text.
  const unsure = (why: string, from = k, fix = "Write perl's switches and script out plainly.") => ({
    inPlace: UNSURE_SUFFIX,
    files: args.slice(from).filter((a) => !literal(a) || !a.text.startsWith("-")),
    why: `${why}${PERL_UNSURE}${fix}`,
  });
  // The word in double quotes, past a leading `~…/`, which quotes would make a letter.
  const quoted = (t: string) => (/^~[^/"]*\//.test(t) ? t.replace(/^(~[^/]*\/)(.*)$/, '$1"$2"') : `"${t}"`);
  // Double quotes give back the word bash reads: none of its `$` or backticks quoted already, no quote or backslash,
  // nothing that names `@` (still several words), and no glob or brace (quotes would turn it off).
  const quotable = (a: Arg) => !/["\\]/.test(a.text) && !a.source.includes(LIT + "$") && !a.source.includes(LIT + "`") && !MAY_NAME_AT.test(a.text) && !hasGlob(a.source) && braceWords(a.source)?.length === 1;
  // A glob, a brace or `$@` keeps Word.single false even where the `$` is quoted (`"./$d"/*.pl`): only without them is it surely unquoted.
  const splitWhy = (a: Arg, kind: string) =>
    !hasGlob(a.source) && !MAY_NAME_AT.test(a.text) && braceWords(a.source)?.length === 1 ? [`has an unquoted ${kind}`, "bash may split it into switches"] : [`has a ${kind}`, "Orchid can't tell which words bash makes of it"];
  // A word bash works out where perl still reads switches; a leading `~` has its own cause and fix. Read as the
  // path it most likely is, an in-place switch before it still edits the later words (`sure`): their own refusals hold.
  const unknownWord = (a: Arg) => {
    const sure = inPlace !== undefined ? { sure: { inPlace, files: args.slice(script ? k : k + 1) } } : {};
    const kind = splits(a) ? (a.source[unmarked(a.source, "$`")] === "$" ? "`$`" : "backtick") : "";
    const [has, then] = splitWhy(a, kind);
    // Where quotes would change the word, only -- (before a file word) is a fixed form that works; a script word has none.
    const unquotable = script ? "Put -- before it." : undefined;
    // Double quotes keep it one word; past a leading `~…/` (a tilde word counts only as the last word).
    if (kind && !a.made && (a.source.startsWith("~") ? k === args.length - 1 && /^~[^/"]*\//.test(a.text) : !mayStartWith(a.source, "-")))
      return { ...unsure(`\`${a.text}\` ${has} where perl still reads switches, and ${then}`, k, quotable(a) ? `Put it in double quotes (${quoted(a.text)})${script ? " or put -- before it" : ""}.` : unquotable), ...sure };
    if (a.source.startsWith("~")) {
      const why = `\`${a.text}\` stands where perl still reads switches, and bash makes it from HOME, PWD or OLDPWD, which the line may set to a switch or to nothing`;
      const home = /^~[^/"]*/.exec(a.text)![0];
      // `~` is the home folder the hook reads it as; another user's (`~name`) or `~+`/`~-` Orchid doesn't show.
      return kind && /^~[^/"]*\//.test(a.text)
        ? { ...unsure(`${why}; it also ${has}, and ${then}`, k, quotable(a) ? `Write the path out in place of \`${home}\`, with the rest in double quotes (${quoted(a.text).replace(home, () => home === "~" ? quote(homedir()) : "…")}).` : unquotable), ...sure }
        : { ...unsure(why, k, "Write the path out."), ...sure };
    }
    if (script && !a.made && a.single === true) return { ...unsure(`\`${a.text}\` is known only when the line runs, and may start with \`-\`, which perl reads as a switch`, k, "Put -- before it."), ...sure };
    const what = a.text === "<stdin>" ? "the files xargs adds are" : `\`${a.text}\` is`;
    const why = `${what} known only when the line runs, and may be or hide one of perl's switches`;
    // A file word ends the switches after --; the script word (where -- isn't read as ending them) after a leading ./.
    if (script) return { ...unsure(why, k, a.made ? "Put -- at the end of perl's words (xargs adds the files after it)." : "Put -- before it."), ...sure };
    const dotted = a.made ? undefined : hasGlob(a.source) ? (kind ? undefined : `./${a.text}`) : quotable(a) ? `"./${a.text}"` : undefined;
    return { ...unsure(why, k, dotted ? `For a relative script path, put ./ at its start (${dotted}). For an absolute path, write out the full path in quotes.` : undefined), ...sure };
  };
  let inPlace: Arg | undefined;
  let script = false;
  let k = 0;
  for (; k < args.length; k++) {
    const a = args[k]!;
    if (!literal(a) && !quotedSwitch(a)) {
      if (plainWord(k)) break;
      return unknownWord(a);
    }
    if (a.text === "--" && literal(a)) {
      k++;
      break;
    }
    if (!a.text.startsWith("-") || a.text === "-") break;
    const t = a.text;
    for (let j = 1; j < t.length; j++) {
      const c = t[j]!;
      const rest = t.slice(j + 1);
      if (c === "0") j += /^(?:x[0-9a-fA-F]*|[0-7]*)/.exec(rest)![0].length;
      else if (c === "l") j += /^[0-7]*/.exec(rest)![0].length;
      else if (c === "i") {
        // The suffix's glob source: past the source characters of `-...i`, each a letter or a marked one.
        let at = 0;
        for (let n = 0; n <= j; n++) at += a.source[at] === LIT ? 2 : 1;
        const source = a.source.slice(at);
        if (mayExpand(source)) return unsure(`\`${t}\` holds perl's backup suffix, and bash may rewrite it`);
        inPlace = { text: rest, source };
        break;
      } else if (c === "V" || c === "d") {
        if (c === "V" ? rest.startsWith(":") : /^t?[:=]/.test(rest)) break;
      } else if (c === "x") break;
      else if ("CDF".includes(c)) {
        if (!literal(a) || /\s/.test(rest)) return unsure(`\`-${c}\` takes its word only up to whitespace, and perl reads the rest as switches`);
        break;
      } else if (c === "M" || c === "m") {
        if (rest === "") return unsure(`\`-${c}\` takes its module from its own word`);
        break;
      } else if (c === "e" || c === "E" || c === "I") {
        if (c !== "I") script = true;
        if (rest === "") {
          const value = args[++k];
          if (!literal(value) && !(value?.single === true && !value.made && braceWords(value.source)?.length === 1) && !tildeValue(value)) return unsure(`the word after \`${t}\` is known only when the line runs`, k + 1);
        }
        break;
      } else if (!PERL_FLAGS.has(c)) return unsure(`Orchid doesn't read perl's switch \`-${c}\` in \`${t}\``);
    }
  }
  // Without -e, the next word is the script: one bash works out may be a switch too.
  if (!script && k < args.length && !literal(args[k]) && !plainWord(k)) return unknownWord(args[k]!);
  return { ...(inPlace !== undefined ? { inPlace } : {}), files: args.slice(script ? k : k + 1) };
}

/** perl -i[SUFFIX]: the files it edits in place, and the backup each keeps (backups). */
function perlInPlace(args: Arg[]): Writes {
  const { inPlace, files, why, sure } = perlSwitches(args);
  if (inPlace === undefined) return [];
  const edits = (suffix: Arg, edited: Arg[]): Written[] => (suffix.text === "" ? edited : edited.flatMap((f) => [f, ...backups(f, suffix)]));
  const written = edits(inPlace, files);
  return why ? [...written.map((w) => ({ ...w, why })), ...(sure ? edits(sure.inPlace, sure.files) : [])] : written;
}

/** Whether a command edits files in place (sed -i, perl -i): its backups may move a link (line-disk.ts). */
export function inPlaceEdit(name: string, args: Arg[]): boolean {
  if (name === "perl") return perlSwitches(args).inPlace !== undefined;
  return name === "sed" && readings("sed", args).some((r) => given(r.options, ["-i", "-I", "--in-place"]).length > 0);
}

function sedWrites(args: Arg[]): Writes {
  const out: Written[] = [];
  for (const read of readings("sed", args)) {
    const scripts = given(read.options, ["-e", "--expression"]).map(valueArg);
    const files = given(read.options, ["-f", "--file"]);
    let operands: Arg[] = read.operandWords;
    if (!scripts.length && !files.length && operands.length) {
      scripts.push(operands[0]!);
      operands = operands.slice(1);
    }
    const sandbox = given(read.options, ["--sandbox"]).length > 0;
    if (!sandbox) {
      if (files.length) return `\`sed ${files[0]!.could[0]}\` reads its script from a file Orchid can't see, and a script may write files (w). Write the script out with -e.`;
      const unseen = scripts.find((x) => mayExpand(x.source) && !sedRefusesStart(x.source));
      if (unseen) return `\`${unseen.text}\` is where sed reads its script, and bash may rewrite it, so Orchid can't tell whether it writes files (w). Write the script out in quotes.`;
      const script = scripts.map((x) => x.text).join("\n");
      if (!sedOnlyPrints(script)) {
        const named = sedScriptWrites(script);
        if (named === undefined && /[wWe]/.test(script)) return "Orchid can't read this sed script reliably, and it may write a file (w, W, s///w) or run a command (e). Write the script plainly, or give the file to write after w on its own line.";
        for (const file of named ?? []) out.push({ text: file, source: globEscape(file) });
      }
    }
    const inPlace = given(read.options, ["-i", "-I", "--in-place"]);
    if (!inPlace.length) continue;
    for (const file of operands) {
      out.push(file);
      for (const o of inPlace) {
        const suffix = valueArg(o);
        if (mayExpand(suffix.source)) return `\`${suffix.text}\` is sed's backup suffix, and bash may rewrite it, so Orchid can't tell where sed writes the backup. Write the suffix out in quotes.`;
        if (suffix.text === "") continue;
        out.push(...backups(file, suffix));
      }
    }
  }
  return out;
}

/**
 * Whether sed refuses every script that starts as `source` does, before bash's first expansion in it
 * (`./*.ts`, which BSD sed reads as the script after `-i s/a/b/`): its first command starts with a
 * character no sed command or address starts with. sed reads the whole script before it runs any of
 * it, so such a script writes nothing.
 */
function sedRefusesStart(source: string): boolean {
  const at = [unmarked(source, "*?[{$`~"), extglobAt(source)].filter((i) => i >= 0);
  const before = globUnescape(source.slice(0, at.length ? Math.min(...at) : source.length));
  return /^[\s;]*[^\s;0-9$/\\{}!#a-zA-Z=:]/.test(before);
}

/**
 * The files a sed script writes with `w`, `W` and the s///w flag, read command by command as GNU sed
 * reads it (round 13); undefined when Orchid can't be sure of the reading (an unusual delimiter, a
 * bracket holding one, the e command or flag, a command it does not know). A file name runs to the end
 * of its line, `;` included, as in sed.
 */
export function sedScriptWrites(script: string): string[] | undefined {
  return sedScriptFiles(script)?.writes;
}

/**
 * The files a sed script names (round 29): what it reads (`r`, `R`) and writes (`w`, `W`, `s///w`), each
 * to the end of its line. Undefined when Orchid can't read the script.
 */
export function sedScriptFiles(script: string): { reads: string[]; writes: string[] } | undefined {
  const files: string[] = [];
  const reads: string[] = [];
  let i = 0;
  const s = script;
  const spaces = () => {
    while (i < s.length && " \t".includes(s[i]!)) i++;
  };
  const toLineEnd = () => {
    const end = s.indexOf("\n", i);
    const text = s.slice(i, end < 0 ? s.length : end);
    i = end < 0 ? s.length : end;
    return text;
  };
  /** The end of a regex or replacement delimited by `d`, from `i`; -1 when unsure. */
  const part = (d: string, regex: boolean): number => {
    for (let j = i; j < s.length; j++) {
      const c = s[j]!;
      if (c === "\n" && !regex) return -1;
      if (c === d) return j;
      if (c === "\\") {
        j++;
        continue;
      }
      if (c === "[" && regex) {
        let k = j + 1;
        if (s[k] === "^") k++;
        if (s[k] === "]") k++;
        while (k < s.length && s[k] !== "]") {
          if (s[k] === d || s[k] === "\n" || s[k] === "\\") return -1;
          k++;
        }
        if (k >= s.length) return -1;
        j = k;
      }
    }
    return -1;
  };
  const address = (): boolean | undefined => {
    const n = /^(\d+(~\d+)?|\$)/.exec(s.slice(i));
    if (n) {
      i += n[0].length;
      return true;
    }
    if (s[i] === "/" || s[i] === "\\") {
      const d = s[i] === "\\" ? s[i + 1] : "/";
      if (d === undefined || d === "\n" || d === "\\") return undefined;
      i += s[i] === "\\" ? 2 : 1;
      const end = part(d, true);
      if (end < 0) return undefined;
      i = end + 1;
      while ("IM".includes(s[i] ?? "-")) i++;
      return true;
    }
    return false;
  };
  for (;;) {
    while (i < s.length && " \t\n;".includes(s[i]!)) i++;
    if (i >= s.length) return { reads, writes: files };
    if (s[i] === "#") {
      toLineEnd();
      continue;
    }
    const first = address();
    if (first === undefined) return undefined;
    spaces();
    if (first && s[i] === ",") {
      i++;
      spaces();
      const step = /^[+~]\d+/.exec(s.slice(i));
      if (step) i += step[0].length;
      else if (address() !== true) return undefined;
    }
    spaces();
    while (s[i] === "!") {
      i++;
      spaces();
    }
    const c = s[i++];
    if (c === undefined) return undefined;
    if (c === "{" || c === "}") continue;
    if ("=dDgGhHnNpPxzF".includes(c)) {
      // No argument.
    } else if ("lqQL".includes(c)) {
      spaces();
      while (/\d/.test(s[i] ?? "")) i++;
    } else if (":btT".includes(c)) {
      while (i < s.length && !"\n;".includes(s[i]!)) i++;
    } else if ("aic".includes(c)) {
      // Text to the end of the line, and on while a line ends with a backslash.
      for (;;) {
        const line = toLineEnd();
        if (!/(^|[^\\])(\\\\)*\\$/.test(line) || i >= s.length) break;
        i++;
      }
    } else if ("rR".includes(c)) {
      spaces();
      reads.push(toLineEnd());
    } else if ("wW".includes(c)) {
      spaces();
      files.push(toLineEnd());
    } else if (c === "s" || c === "y") {
      const d = s[i];
      if (d === undefined || d === "\n" || d === "\\") return undefined;
      i++;
      const pattern = part(d, c === "s");
      if (pattern < 0) return undefined;
      i = pattern + 1;
      const replacement = part(d, false);
      if (replacement < 0) return undefined;
      i = replacement + 1;
      while (c === "s" && i < s.length && /[gpiImM0-9we]/.test(s[i]!)) {
        if (s[i] === "e") return undefined;
        if (s[i] === "w") {
          i++;
          spaces();
          files.push(toLineEnd());
          break;
        }
        i++;
      }
    } else return undefined;
    spaces();
    if (i < s.length && !"\n;}#".includes(s[i]!)) return undefined;
  }
}

/** For the read-only check (src/supervisor/permissions.ts): the first word a program writes, or why it can't tell; undefined when it writes nothing. */
export function firstWrite(name: string, args: Arg[]): string | undefined {
  const writes = programWrites(name, args);
  if (typeof writes === "string") return writes;
  return writes[0]?.text;
}
