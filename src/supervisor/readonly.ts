/**
 * Programs every supervised agent may run without asking, because with the arguments allowed
 * here they only read: they print to stdout and change no file, start no other program and use
 * no network. Agents need them to look around (the first real run spent a turn on each refusal
 * of `ls -la`, `wc -l` or `sed -n`). Each entry says which arguments would break that promise;
 * the refusal names what to use instead.
 *
 * To add a program: it must not write files, run commands or reach the network with any
 * argument, or its check must allow only options known to be safe (`parseOptions`): GNU tools
 * take any prefix of a long option, so refusing named options is walked around by abbreviating
 * them. The programs with `anyArgs` have no option that writes or runs anything, so no
 * abbreviation can reach one. rg's options are not abbreviated by rg, so its refusals are exact.
 *
 * In Claude Code's Bash tool, which supervised agents use, `grep` and `find` are shell functions
 * that run Claude Code's own ugrep (`-G --ignore-files --hidden -I`) and bfs, on Linux, macOS and in
 * Git Bash; elsewhere they are GNU's. So grep's and find's options are allowed only where both
 * readings are known (#226 round 5), and grep counts as always recursing: ugrep reads a folder it
 * is given without -r, and recurses on `-NUM` and with no file at all.
 *
 * Links: no allowed option makes a program follow a symlink it finds inside a folder (grep -R/-S,
 * rg -L, find -L/-follow, ls -L, du -L are refused); a link named on the command line is judged
 * where it leads. GNU diff follows the links in a folder it compares by default, so a folder given
 * to diff without --no-dereference counts as reaching anywhere (`followsLinks`).
 *
 * awk is not here: its program reads any file (`getline < f`), runs commands (`system()`, `| cmd`),
 * writes (`print > f`) and prints the environment (ENVIRON), and gawk adds `@include` and `-f`, so
 * no check on its program text could be sound. sed is, because its check reads the script as sed
 * does and allows only commands that print (sedOnlyPrints).
 */

import { globUnescape, mayExpand, mayExpandPastTilde, mayStartWith, unmarked } from "../shell/glob.js";
import { literalWord, maySet, optionTables, optionText, programName, readings, type OptionWord } from "../shell/options.js";
import { programWrites } from "../authority/writes.js";

/**
 * Undefined when the arguments keep the program read-only; otherwise what to do instead. Each
 * argument comes with its glob source (round 12): a check reads a word's text only once it knows bash
 * leaves the word as written (`asWritten`), so `sed -l 1* p` with a file named `1eid` there, or
 * `jq -n i*` with a file whose name is a jq program, is refused rather than read as `1*`.
 */
type ArgCheck = (args: readonly OptionWord[]) => string | undefined;

const anyArgs: ArgCheck = () => undefined;

/** A word as a check reads it: its text and its glob source (a plain string is a source with nothing quoted). */
interface Arg {
  text: string;
  source: string;
}
const arg = (w: OptionWord): Arg => (typeof w === "string" ? { text: w, source: w } : w);
const texts = (args: readonly OptionWord[]) => args.map(optionText);

/**
 * Where a program reads options and their values (round 12): short letters that take a value, long
 * options that do, and the long ones whose value may be any text without changing what the program
 * reads or runs (grep's `--include=*.ts`), so a `--name=<glob>` there stays allowed: every word bash
 * makes of it is that option again. `gnu`: long names may be abbreviated (GNU getopt).
 */
interface Shape {
  valued: string;
  longValued: readonly string[];
  /** The valued options whose value names a file (round 29; options.ts OptionTable.files). */
  files: readonly string[];
  anyValue?: readonly string[];
  gnu?: boolean;
}

/**
 * THE ONE READING of a read-only program's option positions for words bash may rewrite (round 12,
 * #317 class 1): the first word, up to a literal `--`, that may expand (mayExpand) and stands where
 * the program reads an option (it may start with `-`) or an option's value (attached, or the next
 * word after a valued option). Bash puts each name a glob matches in its place, so `-l 1*` with files
 * `1` and `1eid` there is `-l 1 1eid` and shifts every later word: Orchid cannot tell what the
 * program gets. Undefined when every such word is as written. Operands are the caller's to judge
 * (a script or program operand may not expand; a trailing file operand may).
 */
function expandingOptionWord(args: readonly OptionWord[], shape: Shape): { word: string; place: "option" | "value"; option?: string } | undefined {
  const takesValue = (name: string) => shape.longValued.some((l) => l === name || (shape.gnu === true && gnuLong(name, l)));
  for (let i = 0; i < args.length; i++) {
    const a = arg(args[i]!);
    if (a.text === "--" && !mayExpand(a.source)) return undefined;
    /** The word after `option`, when bash may rewrite it: the option's value. */
    const next = (option: string) => {
      const v = args[++i];
      return v !== undefined && mayExpandPastTilde(arg(v).source) ? { word: optionText(v), place: "value" as const, option } : undefined;
    };
    if (mayExpand(a.source)) {
      if (!mayStartWith(a.source, "-")) continue;
      // `--name=<glob>`: the name is as written, and a glob or brace keeps every word it makes starting
      // with it; only an option whose value may be any text keeps it. A `$` or backtick may split it into more words.
      const eq = a.source.indexOf("=");
      const name = eq < 0 ? "" : a.source.slice(0, eq);
      const anyValue = (shape.anyValue ?? []).some((n) => n === name || (shape.gnu === true && gnuLong(name, n)));
      if (eq < 0 || !/^--[A-Za-z0-9][-A-Za-z0-9]*$/.test(name)) return { word: a.text, place: "option" };
      if (!anyValue || unmarked(a.source, "$`", eq) >= 0) return { word: a.text, place: "value", option: globUnescape(name) };
      continue;
    }
    if (!/^-./.test(a.text)) continue;
    if (/^--./.test(a.text)) {
      if (!a.text.includes("=") && takesValue(a.text)) {
        const v = next(a.text);
        if (v !== undefined) return v;
      }
      continue;
    }
    // A bundle of short letters: flags until one that takes a value, which takes the rest or the next word.
    for (let j = 1; j < a.text.length; j++) {
      if (!shape.valued.includes(a.text[j]!)) continue;
      if (j + 1 === a.text.length) {
        const v = next(`-${a.text[j]}`);
        if (v !== undefined) return v;
      }
      break;
    }
  }
  return undefined;
}

/** Where in a read-only program's words a word bash may rewrite stands (round 12). */
type Place = "option" | "value" | "script" | "program" | "pattern" | "expression";

/**
 * The refusal for a word bash may rewrite where a read-only program reads an option, a value, its
 * script or program, or find's expression (round 12), with the form that keeps it as written. The
 * option one is the same sentence pathHitInCommand gives (src/supervisor/permissions.ts).
 */
export function expandAdvice(program: string, word: string, place: Place, option?: string): string {
  const names = "bash puts the names of the files it matches in its place";
  const reach = "which may reach anything, including the owner's credentials";
  switch (place) {
    case "option":
      return `\`${word}\` in a ${program} command may become an option: ${names}, and ${program} reads a name that starts with - (a file named -R or -L, say) as an option, ${reach}. Write ./${word} instead of ${word}, and put file names after --.`;
    case "value":
      return `\`${word}\` is the value of ${option === undefined ? `a ${program} option` : `${program}'s ${option} option`}: ${names}, so ${program} may take the first name as the value and read the rest as more options or files, ${reach}. Write the value out in quotes.`;
    case "expression":
      return `\`${word}\` is in find's expression: ${names}, so a file named -delete or -exec may become one of find's primaries. Quote it, as in find . -name '*.ts'.`;
    default:
      return `\`${word}\` is where ${program} reads its ${place}: ${names}, so a file's name may become the ${place}, ${reach}. Write the ${place} out in quotes, and put file names after it as ./*, not *.`;
  }
}

/** A check that refuses a word bash may rewrite in an option or value position (expandingOptionWord). */
const optionPositions =
  (program: string, shape: Shape): ArgCheck =>
  (args) => {
    const found = expandingOptionWord(args, shape);
    return found === undefined ? undefined : expandAdvice(program, found.word, found.place, found.option);
  };

/** Refuses any of `flags`, also written `--flag=value` or bundled into short flags (`-ni`). Only after expandingOptionWord found every option word as written (allOf runs that first). */
function refuseFlags(flags: string[], advice: string): ArgCheck {
  const long = flags.filter((f) => f.startsWith("--"));
  const short = flags.filter((f) => /^-[A-Za-z]$/.test(f)).map((f) => f[1]!);
  const words = flags.filter((f) => !f.startsWith("--") && !/^-[A-Za-z]$/.test(f));
  return (args) => {
    for (const a of texts(args)) {
      if (a === "--") break;
      if (words.includes(a)) return advice;
      if (a.startsWith("--") && long.some((f) => a === f || a.startsWith(`${f}=`))) return advice;
      if (/^-[A-Za-z]/.test(a) && !a.startsWith("--") && short.some((s) => a.slice(1).includes(s))) return advice;
    }
    return undefined;
  };
}

/**
 * Which options a program may take, by exact name. GNU tools accept any unambiguous prefix of a
 * long option (`--i` is `--in-place`, `--o=` is `--output=`), so a list of refused options can
 * always be walked around; a list of known-safe ones cannot. Anything else is refused.
 */
interface OptionSpec {
  /** Short options without a value; they may be bundled (`-rn`). */
  flags: string;
  /** Short options that take a value, attached (`-k2`) or as the next word (`-k 2`). */
  valued: string;
  /** Long options without a value. */
  long: string[];
  /** Long options that take a value, as `--name=value` or `--name value`. */
  longValued: string[];
  /** The valued options whose value names a file (round 29; options.ts OptionTable.files). */
  files: readonly string[];
  /** Long options whose value is optional and only written `--name=value`. */
  longOptional?: string[];
  /** Long options whose value may be any text without changing what the program reads (Shape.anyValue). */
  anyValue?: string[];
}

interface ParsedArgs {
  /** The option each value belongs to (`-e`/`--expression` both as written), and the value. */
  values: { option: string; value: string }[];
  /** The operands, each with its glob source: a script or program operand must be as written (a file need not). */
  positional: Arg[];
}

/**
 * The arguments split by `spec`; the first option it does not list (`unknown`); or the first word bash
 * may rewrite where an option or a value stands (`expands`, expandingOptionWord, round 12), before any
 * word's text is read. Long options' values may be any text (`longOptional`, `anyValue`) only as `--name=value`.
 */
function parseOptions(args: readonly OptionWord[], spec: OptionSpec): ParsedArgs | { unknown: string } | { expands: { word: string; place: Place; option?: string } } {
  const expands = expandingOptionWord(args, { valued: spec.valued, longValued: spec.longValued, files: spec.files, anyValue: [...(spec.longOptional ?? []), ...(spec.anyValue ?? [])] });
  if (expands !== undefined) return { expands };
  const out: ParsedArgs = { values: [], positional: [] };
  for (let i = 0; i < args.length; i++) {
    const a = optionText(args[i]!);
    if (a === "--") {
      out.positional.push(...args.slice(i + 1).map(arg));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (spec.longValued.includes(name)) out.values.push({ option: name, value: eq < 0 ? optionText(args[++i] ?? "") : a.slice(eq + 1) });
      else if (spec.longOptional?.includes(name)) continue;
      else if (eq < 0 && spec.long.includes(name)) continue;
      else return { unknown: a };
    } else if (a.startsWith("-") && a !== "-") {
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        if (spec.valued.includes(c)) {
          out.values.push({ option: `-${c}`, value: j + 1 < a.length ? a.slice(j + 1) : optionText(args[++i] ?? "") });
          break;
        }
        if (!spec.flags.includes(c)) return { unknown: `-${c}` };
      }
    } else out.positional.push(arg(args[i]!));
  }
  return out;
}

/**
 * The index of the `/` that ends a regex (`brackets`) or an s replacement starting at `i`, as GNU
 * sed finds it; -1 when Orchid cannot be sure where it ends. GNU sed skips a `/` inside a bracket
 * expression of a regex (`/[/]/`), older seds do not, so a bracket that holds a `/`, a backslash or
 * a newline, or does not close, is refused: then every reading ends the regex at the same `/` (#226).
 */
function sedPartEnd(s: string, i: number, brackets: boolean): number {
  for (; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\n") return -1;
    if (c === "/") return i;
    if (c === "\\") {
      if (i + 1 >= s.length || s[i + 1] === "\n") return -1;
      i++;
    } else if (c === "[" && brackets) {
      let j = i + 1;
      if (s[j] === "^") j++;
      if (s[j] === "]") j++;
      for (; s[j] !== "]"; j++) {
        if (j >= s.length || "/\\\n".includes(s[j]!)) return -1;
        // Only a character class (`[:alpha:]`) may open inside a bracket.
        if (s[j] === "[") {
          const m = /^\[:[a-z]+:\]/.exec(s.slice(j));
          if (!m) return -1;
          j += m[0].length - 1;
        }
      }
      i = j;
    }
  }
  return -1;
}

const SED_ONLY_PRINTS = "p=lqdnN";

/**
 * Whether a sed script only prints, read command by command as sed reads it (not split at every
 * `;`, which a regex may hold: `/[/p;s/]/w ../p` writes ../p). Allowed: an optional address
 * (a line, `$`, `first~step`, `/regex/` with `I`) and second address (also `+N`), `!`, and one of
 * p = l q d n N, or `s/regex/replacement/` with the flags g p i I and a number. Not w/W/r/R
 * (write or read a file), e (runs a command), s's w and e flags, or anything else (#226).
 */
export function sedOnlyPrints(script: string): boolean {
  let i = 0;
  const space = () => {
    while (i < script.length && " \t".includes(script[i]!)) i++;
  };
  const address = (): boolean => {
    const n = /^\d+(?:~\d+)?|^\$/.exec(script.slice(i));
    if (n) {
      i += n[0].length;
      return true;
    }
    if (script[i] !== "/") return false;
    const end = sedPartEnd(script, i + 1, true);
    if (end < 0) return false;
    i = end + 1;
    if (script[i] === "I") i++;
    return true;
  };
  for (;;) {
    while (i < script.length && " \t\n;".includes(script[i]!)) i++;
    if (i >= script.length) return true;
    if (address()) {
      space();
      if (script[i] === ",") {
        i++;
        space();
        const plus = /^\+\d+/.exec(script.slice(i));
        if (plus) i += plus[0].length;
        else if (!address()) return false;
      }
    }
    space();
    if (script[i] === "!") i++;
    space();
    const c = script[i];
    if (c !== undefined && SED_ONLY_PRINTS.includes(c)) i++;
    else if (c === "s" && script[i + 1] === "/") {
      const pattern = sedPartEnd(script, i + 2, true);
      const replacement = pattern < 0 ? -1 : sedPartEnd(script, pattern + 1, false);
      if (replacement < 0) return false;
      i = replacement + 1;
      while (i < script.length && /[gpiI0-9]/.test(script[i]!)) i++;
    } else return false;
    space();
    if (i < script.length && !"\n;".includes(script[i]!)) return false;
  }
}

const SED_ADVICE = "Use sed only to print, such as `sed -n '1,80p' <file>`; edit files with the Edit tool.";

// No -i/--in-place (edits), no -f/--file (a script Orchid cannot read first).
const SED_OPTIONS: OptionSpec = {
  files: [],
  flags: "nErsuz",
  valued: "el",
  long: ["--quiet", "--silent", "--regexp-extended", "--separate", "--unbuffered", "--null-data", "--posix", "--debug", "--sandbox", "--help", "--version"],
  longValued: ["--expression", "--line-length"],
};

function sedCheck(args: readonly OptionWord[]): string | undefined {
  const parsed = parseOptions(args, SED_OPTIONS);
  if ("expands" in parsed) return expandAdvice("sed", parsed.expands.word, parsed.expands.place, parsed.expands.option);
  if ("unknown" in parsed) return SED_ADVICE;
  const scripts = parsed.values.filter((v) => v.option === "-e" || v.option === "--expression").map((v) => v.value);
  // Without -e the first operand is the script, which bash must leave as written; with it, every operand is a file.
  if (!scripts.length && parsed.positional.length) {
    const script = parsed.positional[0]!;
    if (mayExpand(script.source)) return expandAdvice("sed", script.text, "script");
    scripts.push(script.text);
  }
  if (!scripts.length) return SED_ADVICE;
  // sed joins its -e scripts with newlines and reads them as one; each is as written (parseOptions).
  return sedOnlyPrints(scripts.join("\n")) ? undefined : SED_ADVICE;
}

const SORT_ADVICE = "Run sort with its ordering options only (no -o, -T or --compress-program); write files with the Write tool.";

// No -o/--output (writes), -T/--temporary-directory (writes there), --compress-program (runs one).
const SORT_OPTIONS: OptionSpec = {
  files: ["--random-source"],
  flags: "bdfghiMnRrVcCmsuz",
  valued: "ktS",
  long: [
    "--ignore-leading-blanks", "--dictionary-order", "--ignore-case", "--general-numeric-sort", "--human-numeric-sort",
    "--ignore-nonprinting", "--month-sort", "--numeric-sort", "--random-sort", "--reverse", "--version-sort", "--check",
    "--merge", "--stable", "--unique", "--zero-terminated", "--debug", "--help", "--version",
  ],
  // Not --files0-from: it reads the names of the files to sort from a file Orchid does not see (#226).
  longValued: ["--key", "--field-separator", "--buffer-size", "--parallel", "--sort", "--random-source"],
};

const sortCheck: ArgCheck = (args) => {
  const parsed = parseOptions(args, SORT_OPTIONS);
  return "expands" in parsed ? expandAdvice("sort", parsed.expands.word, parsed.expands.place, parsed.expands.option) : "unknown" in parsed ? SORT_ADVICE : undefined;
};

const UNIQ_OPTIONS: OptionSpec = {
  files: [],
  flags: "cdDiuz",
  valued: "fsw",
  long: ["--count", "--repeated", "--ignore-case", "--unique", "--zero-terminated", "--help", "--version"],
  longValued: ["--skip-fields", "--skip-chars", "--check-chars"],
  longOptional: ["--all-repeated", "--group"],
};

/** uniq's options; what it writes (its second operand) is the write table's (readOnlyProblem). */
const uniqCheck: ArgCheck = (args) => {
  const parsed = parseOptions(args, UNIQ_OPTIONS);
  if ("expands" in parsed) return expandAdvice("uniq", parsed.expands.word, parsed.expands.place, parsed.expands.option);
  return "unknown" in parsed ? "Run uniq with its counting and comparing options only." : undefined;
};


/**
 * An option that takes one of a fixed set of values (`--directories=recurse`), some of which make
 * the program recurse.
 */
interface ValuedOption {
  /** Its short letter, if any (`d`), given as `-d recurse`, `-drecurse`, or last in a bundle (`-nd recurse`). */
  short?: string;
  /** Its long name (`--directories`), given as `--name=value` or `--name value`. */
  long: string;
  /** The values that make it recurse. */
  values: string[];
}

/**
 * Whether a program reads every file under a folder it is given (#226), for the credential check,
 * which then judges each folder operand (and the folder it runs in) as a search root: refused when
 * a protected path lies under it. `never`: it reads only the files named. `always`: it recurses
 * by default (rg, find, du). Otherwise the options that make it recurse: short letters (also
 * bundled, `-rq`), long options, and options whose value does (`valued`). Every long name and
 * every value is matched as GNU reads it (gnuLong, gnuValue), so no abbreviation walks around it.
 */
export type Recursion = "never" | "always" | { short: string; long: string[]; valued?: ValuedOption[] };

/**
 * Whether `given` (`--dir`, the part before any `=`) may be GNU getopt's abbreviation of `name`:
 * getopt takes any prefix of at least `--x` that is unambiguous. Ambiguity is not judged: a prefix
 * that could mean another option too counts as a match (the program then refuses it anyway).
 */
export function gnuLong(given: string, name: string): boolean {
  return given.length >= 3 && given.startsWith("--") && name.startsWith(given);
}

/** Whether `given` may be GNU argmatch's abbreviation of one of `values` (`rec` for `recurse`): any non-empty prefix. */
export function gnuValue(given: string, values: string[]): boolean {
  return given !== "" && values.some((v) => v.startsWith(given));
}

/** Whether `args` make a program with `r` recurse. */
export function recurses(args: string[], r: Recursion): boolean {
  if (r === "never") return false;
  if (r === "always") return true;
  const end = args.indexOf("--");
  const opts = end < 0 ? args : args.slice(0, end);
  const valued = r.valued ?? [];
  return opts.some((a, i) => {
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (r.long.some((l) => gnuLong(name, l))) return true;
      return valued.some((v) => gnuLong(name, v.long) && gnuValue(eq < 0 ? (opts[i + 1] ?? "") : a.slice(eq + 1), v.values));
    }
    if (!/^-[^-]/.test(a)) return false;
    // A bundle of short options: flags until the first one that takes a value, which takes the rest (or the next word).
    for (let j = 1; j < a.length; j++) {
      const c = a[j]!;
      if (r.short.includes(c)) return true;
      const v = valued.find((o) => o.short === c);
      if (v) return gnuValue(j + 1 < a.length ? a.slice(j + 1) : (opts[i + 1] ?? ""), v.values);
    }
    return false;
  });
}

/** A program that only reads, with the arguments `check` allows, and whether it recurses into folders. */
interface ReadOnly {
  check: ArgCheck;
  recurses: Recursion;
  /**
   * What it prints of a folder it is given (#226 round 5): `contents`, the files in it, so the
   * credential check judges such a folder by everything under it, recursive or not (grep reads one
   * level, diff the files two folders share; the rest fail on a folder, and lose nothing by it);
   * `names`, only names or sizes (ls, find, du, stat), judged as the folder itself unless it recurses.
   */
  reads: "contents" | "names";
  /**
   * Whether, with these arguments, it follows a link it finds inside a folder it reads: then each
   * folder it is given (and, when it recurses, the one it runs in) counts as reaching anywhere. Its
   * check refuses the options that do so, except diff's default; this still holds the line when a
   * configured list (workerBash, skillBash) runs the program with any arguments.
   */
  followsLinks?: (args: string[]) => boolean;
  /** What to change so it does not follow them, for the refusal (#226 round 6). */
  followsFix?: string;
}

/**
 * GNU's `--files0-from=F` reads the names of the files to read from F, a file Orchid does not see,
 * so the credential check cannot judge them: refused, in any prefix GNU accepts (`--files0`, `--f`).
 */
function refuseFiles0(program: string): ArgCheck {
  return (args) => {
    for (const a of texts(args)) {
      if (a === "--") break;
      const name = a.split("=")[0]!;
      if (a.startsWith("--") && name.length >= 3 && "--files0-from".startsWith(name)) return `Run ${program} on the files themselves, not --files0-from: Orchid cannot see which files a list names.`;
    }
    return undefined;
  };
}

const GREP_ADVICE =
  "Run grep with its common options only (-r -i -n -l -c -v -w -x -o -E -F -e -f -A -B -C -m --include --exclude ...): not -R or -S, which follow links out of the folder, nor -d, -D, --depth or any option Orchid does not list.";

/**
 * The grep options that read the same in GNU grep and in Claude Code's ugrep, and only read. Not
 * -R/--dereference-recursive or ugrep's -S/--dereference-files (follow links), -d/-D/--depth
 * (ugrep's recursion and devices), -z/-Z (ugrep: archives and fuzzy), ugrep's --filter, --pager,
 * --view, --config, --save-config, -Q (run programs or write a file), --from and --include-from
 * (read names from a file Orchid does not see), or anything else. `-NUM` is context in GNU grep
 * and a recursion depth in ugrep: grep counts as always recursing, so either is judged.
 */
const GREP_OPTIONS: OptionSpec = {
  files: ["-f", "--file"],
  flags: "abcEFGHhIiLlnoqsTvwxPr0123456789",
  valued: "efmABC",
  long: [
    "--text", "--count", "--extended-regexp", "--fixed-strings", "--basic-regexp", "--perl-regexp", "--with-filename", "--no-filename",
    "--ignore-case", "--no-ignore-case", "--files-with-matches", "--files-without-match", "--line-number", "--only-matching", "--quiet",
    "--silent", "--no-messages", "--initial-tab", "--invert-match", "--word-regexp", "--line-regexp", "--recursive", "--byte-offset",
    "--null", "--line-buffered", "--color", "--colour", "--help", "--version",
  ],
  longValued: ["--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--include", "--exclude", "--exclude-dir", "--label", "--binary-files"],
  longOptional: ["--color", "--colour"],
  // Patterns of names and a label: any value reads nothing else.
  anyValue: ["--include", "--exclude", "--exclude-dir", "--label", "--binary-files"],
};

const grepCheck: ArgCheck = (args) => {
  const parsed = parseOptions(args, GREP_OPTIONS);
  if ("expands" in parsed) return expandAdvice("grep", parsed.expands.word, parsed.expands.place, parsed.expands.option);
  if ("unknown" in parsed) return GREP_ADVICE;
  return patternExpands("grep", args, GREP_PATTERNS);
};

/**
 * A grep or rg pattern bash may rewrite (round 12): `grep 1* ./a.md` with files `1` and `1eid` there
 * is `grep 1 1eid ./a.md`, which reads 1eid as a file the credential check never judged as one.
 */
function patternExpands(program: string, args: readonly OptionWord[], spec: PatternSpec): string | undefined {
  for (const i of patternIndexes(texts(args), spec)) {
    const a = arg(args[i]!);
    if (mayExpand(a.source)) return expandAdvice(program, a.text, "pattern");
  }
  return undefined;
}

/**
 * How a program's arguments read for telling its pattern from its paths (#226 round 6): grep's and
 * rg's first operand is a pattern unless a pattern came with -e or -f, and an -e value is one.
 */
interface PatternSpec extends OptionSpec {
  /** Options whose value is a pattern. */
  pattern: string[];
  /** Options after which no operand is a pattern (-f FILE gives the patterns; rg --files lists). */
  noOperand: string[];
}

/**
 * The indexes in `args` of the words that are a pattern, not a path: an -e value (or the option
 * word that carries it, `-efoo`, `--regexp=foo`), and the first operand when no pattern option or
 * -f came before the operands. Empty when an option is not in `spec`: then which word is the
 * pattern is not known, and every word stays a path to judge. Option names are exact, as grep and
 * rg's checks allow them; a GNU abbreviation is an unknown option here.
 */
function patternIndexes(args: readonly string[], spec: PatternSpec): Set<number> {
  const out = new Set<number>();
  let given = false;
  let first = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      if (first < 0 && i + 1 < args.length) first = i + 1;
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (spec.noOperand.includes(name)) given = true;
      if (spec.longValued.includes(name)) {
        const at = eq < 0 ? ++i : i;
        if (spec.pattern.includes(name)) {
          given = true;
          if (at < args.length) out.add(at);
        }
      } else if (!(spec.longOptional?.includes(name) || (eq < 0 && spec.long.includes(name)))) return new Set();
      continue;
    }
    if (a.startsWith("-") && a !== "-") {
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        if (spec.valued.includes(c)) {
          const option = `-${c}`;
          if (spec.noOperand.includes(option)) given = true;
          const at = j + 1 < a.length ? i : ++i;
          if (spec.pattern.includes(option)) {
            given = true;
            if (at < args.length) out.add(at);
          }
          break;
        }
        if (!spec.flags.includes(c)) return new Set();
      }
      continue;
    }
    if (first < 0) first = i;
  }
  if (!given && first >= 0) out.add(first);
  return out;
}

const GREP_PATTERNS: PatternSpec = { ...GREP_OPTIONS, pattern: ["-e", "--regexp"], noOperand: ["-f", "--file"] };

/** rg's options (ripgrep 14 and 15), by exact name: rg takes no abbreviations. */
const RG_PATTERNS: PatternSpec = {
  files: ["-f", "--file", "--ignore-file"],
  flags: "zsFivxUPSawL.ubhnN0opqHIclV",
  valued: "efEmjgdtTABCMr",
  long: [
    "--search-zip", "--case-sensitive", "--crlf", "--fixed-strings", "--ignore-case", "--invert-match", "--line-regexp", "--mmap", "--multiline",
    "--multiline-dotall", "--no-unicode", "--null-data", "--pcre2", "--smart-case", "--stop-on-nonmatch", "--text", "--word-regexp",
    "--auto-hybrid-regex", "--no-pcre2-unicode", "--binary", "--follow", "--glob-case-insensitive", "--hidden", "--ignore-file-case-insensitive",
    "--no-ignore", "--no-ignore-dot", "--no-ignore-exclude", "--no-ignore-files", "--no-ignore-global", "--no-ignore-parent", "--no-ignore-vcs",
    "--no-require-git", "--one-file-system", "--unrestricted", "--block-buffered", "--byte-offset", "--column", "--no-context-separator", "--heading",
    "--help", "--include-zero", "--line-buffered", "--line-number", "--no-line-number", "--max-columns-preview", "--null", "--only-matching",
    "--passthru", "--pretty", "--quiet", "--trim", "--vimgrep", "--with-filename", "--no-filename", "--sort-files", "--count", "--count-matches",
    "--files-with-matches", "--files-without-match", "--json", "--debug", "--no-ignore-messages", "--no-messages", "--stats", "--trace", "--files",
    "--no-config", "--pcre2-version", "--type-list", "--version", "--no-heading",
  ],
  longValued: [
    "--regexp", "--file", "--encoding", "--max-count", "--threads", "--glob", "--max-depth", "--type", "--type-not", "--after-context",
    "--before-context", "--context", "--max-columns", "--replace", "--pre", "--pre-glob", "--dfa-size-limit", "--engine", "--regex-size-limit",
    "--iglob", "--ignore-file", "--max-filesize", "--type-add", "--type-clear", "--color", "--colors", "--context-separator",
    "--field-context-separator", "--field-match-separator", "--hostname-bin", "--hyperlink-format", "--path-separator", "--sort", "--sortr", "--generate",
  ],
  pattern: ["-e", "--regexp"],
  noOperand: ["-f", "--file", "--files", "--type-list", "--generate", "--pcre2-version", "--help", "-h", "--version", "-V"],
};

/** rg's option positions; a glob or a type name may be any text as `--name=value`. rg takes no abbreviations. */
const RG_SHAPE: Shape = { valued: RG_PATTERNS.valued, longValued: RG_PATTERNS.longValued, files: RG_PATTERNS.files, anyValue: ["--glob", "--iglob", "--type", "--type-not", "--color", "--sort", "--sortr"] };

const PATTERN_SPECS: Record<string, PatternSpec> = { grep: GREP_PATTERNS, egrep: GREP_PATTERNS, fgrep: GREP_PATTERNS, rg: RG_PATTERNS };

/**
 * The indexes in `words` (the program first) of the words that are a search pattern, not a path:
 * grep's and rg's (#226 round 6). A pattern such as `~/` or `/home` names no file. Empty for any
 * other program, and for one given an option Orchid does not know (a configured list runs grep
 * with any arguments): then every word is judged as a path. A word bash may rewrite (`sources`) is
 * never one (round 12): `grep 1* ./a.md` may make it `1 1eid`, and 1eid is read as a file.
 */
export function patternWords(words: readonly string[], sources?: readonly (string | undefined)[]): Set<number> {
  const name = words[0] ?? "";
  const spec = Object.hasOwn(PATTERN_SPECS, name) ? PATTERN_SPECS[name]! : undefined;
  if (!spec) return new Set();
  return new Set([...patternIndexes(words.slice(1), spec)].map((i) => i + 1).filter((k) => !mayExpand(sources?.[k] ?? words[k] ?? "")));
}

const GREP: ReadOnly = { check: grepCheck, recurses: "always", reads: "contents", followsLinks: (args) => GREP_FOLLOWS(args), followsFix: "use -r, not -R or -S" };

const FIND_ADVICE =
  "Use find only to list, with its tests (-name, -path, -type, -size, -mtime, -newer, ...), -maxdepth, -prune and -print/-print0/-printf/-ls: not -L or -follow, -exec, -ok, -delete, -rm, -fprint, -fls or -files0-from. Read what it finds with the Read tool, and remove files with `orchid archive <paths> --reason \"...\"`.";

/**
 * find's primaries that only test or print to stdout, in GNU find and in bfs (Claude Code's find),
 * by exact name (neither abbreviates). Global options first: -H and -P (links on the command line
 * only, which the credential check judges where they lead), -O<level>, and bfs's -E -X -s -x -d.
 * Not -L or -follow (follow every link), -exec/-execdir/-ok/-okdir (run), -delete/-rm (delete),
 * -fprint/-fprint0/-fprintf/-fls (write a file), -files0-from (names from a file), -D, -exit, or
 * anything else. A primary listed as taking no value never hides the next word; one that takes a
 * value takes exactly the next word, as both programs do.
 */
const FIND_LEADING = /^-(?:[HPEXsxd]|O\d)$/;
const FIND_FLAGS = new Set([
  "!", "(", ")", ",", "-not", "-and", "-or", "-a", "-o", "-depth", "-d", "-xdev", "-mount", "-noleaf", "-ignore_readdir_race", "-noignore_readdir_race",
  "-daystart", "-warn", "-nowarn", "-empty", "-executable", "-readable", "-writable", "-true", "-false", "-nouser", "-nogroup", "-prune", "-quit",
  "-print", "-print0", "-ls", "-printx", "-hidden", "-nohidden", "-sparse", "-xattr", "-noerror", "-status", "-unique", "-color", "-nocolor",
  "-exclude", "-help", "-version", "--help", "--version",
]);
const FIND_VALUED = new Set([
  "-maxdepth", "-mindepth", "-regextype", "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-lname",
  "-ilname", "-type", "-xtype", "-size", "-perm", "-user", "-group", "-uid", "-gid", "-links", "-inum", "-samefile", "-newer", "-anewer",
  "-cnewer", "-Bnewer", "-amin", "-atime", "-cmin", "-ctime", "-mmin", "-mtime", "-Bmin", "-Btime", "-used", "-fstype", "-printf", "-context",
  "-since", "-asince", "-Bsince", "-csince", "-msince", "-xattrname", "-limit",
]);
const FIND_OPERATORS = new Set(["!", "(", ")", ","]);

function findCheck(words: readonly OptionWord[]): string | undefined {
  const args = texts(words);
  // A word bash may rewrite may become a primary, an operator or a value, and moves every word after
  // it (round 12): allowed only as a folder to search that cannot start an expression (`./*`, `src*`).
  for (const w of words.map(arg)) {
    if (mayExpand(w.source) && ["-", "!", "(", ")", ","].some((c) => mayStartWith(w.source, c))) return expandAdvice("find", w.text, "expression");
  }
  let i = 0;
  while (i < args.length && FIND_LEADING.test(args[i]!)) i++;
  // The folders to search: every word before the first that starts the expression.
  while (i < args.length && !args[i]!.startsWith("-") && !FIND_OPERATORS.has(args[i]!)) i++;
  for (; i < args.length; i++) {
    const a = args[i]!;
    // In the expression every word is a primary, an operator or a value: none may be rewritten.
    if (mayExpand(arg(words[i]!).source)) return expandAdvice("find", a, "expression");
    if (FIND_FLAGS.has(a)) continue;
    if (FIND_VALUED.has(a) || /^-newer[aBcmt][aBcmt]$/.test(a)) {
      if (++i >= args.length) return FIND_ADVICE;
      if (mayExpand(arg(words[i]!).source)) return expandAdvice("find", args[i]!, "expression");
      continue;
    }
    return FIND_ADVICE;
  }
  return undefined;
}

/** Refused options: short letters (also bundled) and long names, each in any abbreviation GNU accepts (gnuLong). */
function refuseOptions(options: { short: string; long: string[] }, advice: string): ArgCheck {
  return (args) => (recurses(texts(args), options) ? advice : undefined);
}

/**
 * Where ls, du, wc and printf read values (round 12), GNU's and BSD's letters both (macOS's ls -D,
 * du -I), so a word bash may rewrite there is refused: optionPositions. A value that is only a
 * pattern of names or a format may be any text as `--name=value`.
 */
const LS_SHAPE: Shape = {
  files: [],
  valued: "ITwD",
  longValued: ["--block-size", "--format", "--hide", "--ignore", "--indicator-style", "--quoting-style", "--sort", "--time", "--time-style", "--tabsize", "--width"],
  anyValue: ["--block-size", "--format", "--hide", "--ignore", "--indicator-style", "--quoting-style", "--sort", "--time", "--time-style", "--tabsize", "--width", "--color", "--hyperlink", "--classify"],
  gnu: true,
};
const DU_SHAPE: Shape = {
  files: ["-X", "--exclude-from", "--files0-from"],
  valued: "BdtXI",
  longValued: ["--block-size", "--max-depth", "--threshold", "--exclude", "--exclude-from", "--files0-from", "--time-style"],
  anyValue: ["--block-size", "--max-depth", "--threshold", "--exclude", "--time", "--time-style"],
  gnu: true,
};
const WC_SHAPE: Shape = { valued: "", longValued: ["--files0-from", "--total"], files: ["--files0-from"], anyValue: ["--total"], gnu: true };
const PRINTF_SHAPE: Shape = { valued: "v", longValued: [], files: [] };

/** Every check in turn; the first refusal. The first should be the option-position one, so the later ones read words bash leaves as written. */
function allOf(...checks: ArgCheck[]): ArgCheck {
  return (args) => checks.map((c) => c(args)).find((r) => r !== undefined);
}

/** GNU diff compares a link it finds in a folder as the file it leads to, unless --no-dereference (any abbreviation). */
const diffFollows = (args: string[]): boolean => {
  const end = args.indexOf("--");
  return !(end < 0 ? args : args.slice(0, end)).some((a) => gnuLong(a.split("=")[0]!, "--no-dereference"));
};

/** The options that make a program follow every link it finds (GNU abbreviations included), as a followsLinks test. */
const followsWith = (options: { short: string; long: string[] }) => (args: string[]) => recurses(args, options);

const GREP_FOLLOWS = followsWith({ short: "RS", long: ["--dereference-recursive", "--dereference-files"] });
const RG_FOLLOWS = followsWith({ short: "L", long: ["--follow"] });
/** ls -L and du -L: -H and --dereference-command-line follow only the links named, which are judged where they lead. */
const LS_FOLLOWS = { short: "L", long: ["--dereference"] };
/** find -L (the last of -H, -L and -P: options.ts settingValues) or -follow. Its words as read here, letter for letter, as before. */
const findFollows = (args: string[]) => maySet("find", args.map(literalWord), "links", "follow") || args.includes("-follow");

/**
 * jq reads files its program names, not only its operands (#226): `import "x" as $m` and
 * `include "x"` load a module from the library path (-L, and ~/.jq by default), so `-L ~` with
 * `import ".docker/config" as $c` prints that file; `"x" | modulemeta` loads one too, and a parse
 * error prints its lines. `env` and `$ENV` print the environment (jq 1.6 also reads `$ ENV`, with
 * space or a comment between). -f/--from-file takes the program from a file Orchid does not read,
 * and --run-tests runs one. `$__loc__`, `input_filename` and `getpath` only print where the program
 * is and the data it was given, so they stay.
 *
 * Like sort's, jq's options are allowed by exact name (jq takes no abbreviations), anything else is
 * refused: an option Orchid did not list may take values, and then the word it takes for the
 * program is not jq's. The files --rawfile, --slurpfile and --argfile read are words of the
 * command, judged by the credential check like any operand.
 */
const JQ_ADVICE = "Run jq with its program written out and its common options only: no -L/--library-path, -f/--from-file, import, include, modulemeta, env or $ENV.";
/** jq's short options, none of which takes a value; they may be bundled (`-rc`). */
const JQ_SHORT = "nRscrjaSCMeVhb";
/** jq's long options by how many words follow them. */
const JQ_LONG: Record<string, number> = {
  ...Object.fromEntries(
    ["--seq", "--stream", "--stream-errors", "--slurp", "--raw-input", "--null-input", "--compact-output", "--tab", "--color-output", "--monochrome-output", "--ascii-output", "--unbuffered", "--sort-keys", "--raw-output", "--raw-output0", "--join-output", "--exit-status", "--args", "--jsonargs", "--binary", "--help", "--version", "--build-configuration"].map((o) => [o, 0]),
  ),
  "--indent": 1,
  "--arg": 2,
  "--argjson": 2,
  "--slurpfile": 2,
  "--rawfile": 2,
  "--argfile": 2,
};
/** What in a jq program loads a file or prints the environment. */
const JQ_REACHES = /\b(?:import|include|modulemeta|env)\b|\$(?:\s|#[^\n]*)*ENV\b/;
const jqCheck: ArgCheck = (words) => {
  let program: Arg | undefined;
  // Each word that takes a place jq reads by position must be as written (round 12): an option, its
  // values, and the program. `jq -n i*` with a file named `import "config" as $c ...; $c` there, or
  // `jq --arg a i* -n 1`, whose glob shifts which word is the program, are refused.
  const fixed = (w: OptionWord | undefined, place: Place, option?: string) => {
    if (w === undefined) return undefined;
    const source = arg(w).source;
    return (place === "value" ? mayExpandPastTilde(source) : mayExpand(source)) ? expandAdvice("jq", optionText(w), place, option) : undefined;
  };
  for (let i = 0; i < words.length; i++) {
    const w = arg(words[i]!);
    if (w.text === "--" && !mayExpand(w.source)) {
      if (program === undefined) {
        const late = fixed(words[i + 1], "program");
        if (late) return late;
        program = words[i + 1] === undefined ? undefined : arg(words[i + 1]!);
      }
      break;
    }
    if (mayExpand(w.source) && (program === undefined || mayStartWith(w.source, "-"))) return expandAdvice("jq", w.text, mayStartWith(w.source, "-") ? "option" : "program");
    const a = w.text;
    // jq 1.6 and 1.7 skip a lone `-`, 1.8 takes it as the program: refused, so the program is the same word in each.
    if (a === "-") return JQ_ADVICE;
    if (a.startsWith("--")) {
      const takes = Object.hasOwn(JQ_LONG, a) ? JQ_LONG[a]! : undefined;
      if (takes === undefined) return JQ_ADVICE;
      for (let k = 1; k <= takes; k++) {
        const v = fixed(words[i + k], "value", a);
        if (v) return v;
      }
      i += takes;
      continue;
    }
    if (a.startsWith("-")) {
      if (![...a.slice(1)].every((c) => JQ_SHORT.includes(c))) return JQ_ADVICE;
      continue;
    }
    // The first operand is the program; the rest are input files (or $ARGS after --args), judged as paths by the credential check.
    program ??= w;
  }
  // The program is as written here (checked above), so its text is what jq reads.
  return program !== undefined && JQ_REACHES.test(program.text) ? JQ_ADVICE : undefined;
};

/**
 * Every read-only program. Each says whether it recurses (`recurses`), so a new one cannot be added
 * without that answer; test/authority/protected-paths.test.ts refuses each recursing one over the
 * home folder.
 */
export const READ_ONLY: Record<string, ReadOnly> = {
  cat: { check: anyArgs, recurses: "never", reads: "contents" },
  head: { check: anyArgs, recurses: "never", reads: "contents" },
  tail: { check: anyArgs, recurses: "never", reads: "contents" },
  wc: { check: allOf(optionPositions("wc", WC_SHAPE), refuseFiles0("wc")), recurses: "never", reads: "contents" },
  ls: { check: allOf(optionPositions("ls", LS_SHAPE), refuseOptions(LS_FOLLOWS, "Run ls without -L or --dereference, which follow links out of the folder.")), recurses: { short: "R", long: ["--recursive"] }, reads: "names", followsLinks: followsWith(LS_FOLLOWS), followsFix: "drop -L/--dereference" },
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  // --pre runs a program on every file it searches, --hostname-bin runs a program to name the host
  // for hyperlinks, and -L/--follow follow links out of the folder. rg does not abbreviate options.
  rg: { check: allOf(optionPositions("rg", RG_SHAPE), refuseFlags(["--pre", "--hostname-bin", "-L", "--follow"], "Run rg without --pre, --hostname-bin or -L/--follow."), (args) => patternExpands("rg", args, RG_PATTERNS)), recurses: "always", reads: "contents", followsLinks: RG_FOLLOWS, followsFix: "drop -L/--follow" },
  find: { check: findCheck, recurses: "always", reads: "names", followsLinks: findFollows, followsFix: "drop -L/-follow" },
  // diff -r compares two folders file by file and prints what differs: their contents. Without -r
  // it compares the files two folders share, and it follows the links in them unless --no-dereference.
  diff: { check: anyArgs, recurses: { short: "r", long: ["--recursive"] }, reads: "contents", followsLinks: diffFollows, followsFix: "add --no-dereference to compare folders without following links" },
  cmp: { check: anyArgs, recurses: "never", reads: "contents" },
  comm: { check: anyArgs, recurses: "never", reads: "contents" },
  jq: { check: jqCheck, recurses: "never", reads: "contents" },
  sort: { check: sortCheck, recurses: "never", reads: "contents" },
  uniq: { check: uniqCheck, recurses: "never", reads: "contents" },
  sed: { check: sedCheck, recurses: "never", reads: "contents" },
  cut: { check: anyArgs, recurses: "never", reads: "contents" },
  tr: { check: anyArgs, recurses: "never", reads: "names" },
  nl: { check: anyArgs, recurses: "never", reads: "contents" },
  column: { check: anyArgs, recurses: "never", reads: "contents" },
  stat: { check: anyArgs, recurses: "never", reads: "names" },
  du: { check: allOf(optionPositions("du", DU_SHAPE), refuseFiles0("du"), refuseOptions(LS_FOLLOWS, "Run du without -L or --dereference, which follow links out of the folder.")), recurses: "always", reads: "names", followsLinks: followsWith(LS_FOLLOWS), followsFix: "drop -L/--dereference" },
  df: { check: anyArgs, recurses: "never", reads: "names" },
  realpath: { check: anyArgs, recurses: "never", reads: "names" },
  readlink: { check: anyArgs, recurses: "never", reads: "names" },
  basename: { check: anyArgs, recurses: "never", reads: "names" },
  dirname: { check: anyArgs, recurses: "never", reads: "names" },
  pwd: { check: anyArgs, recurses: "never", reads: "names" },
  which: { check: anyArgs, recurses: "never", reads: "names" },
  echo: { check: anyArgs, recurses: "never", reads: "names" },
  printf: { check: allOf(optionPositions("printf", PRINTF_SHAPE), refuseFlags(["-v"], "Run printf without -v.")), recurses: "never", reads: "names" },
  true: { check: anyArgs, recurses: "never", reads: "names" },
};

export const READ_ONLY_NAMES = Object.keys(READ_ONLY);

/**
 * Whether some option of a read-only program changes what it reads or does (round 11): it has an
 * argument check, recurses or follows links. Not for the `anyArgs` programs (cat, head, cut ...),
 * whose every option was judged harmless: a word bash turns into one of their options reaches no
 * further, so `cat *.md` needs no `./`.
 */
export function optionsMatter(name: string): boolean {
  const r = Object.hasOwn(READ_ONLY, name) ? READ_ONLY[name]! : undefined;
  return r !== undefined && (r.check !== anyArgs || r.recurses !== "never" || r.followsLinks !== undefined);
}

/**
 * Undefined when `words` is a read-only program with safe arguments; else why not, or null when it is
 * no read-only program. `sources` are the words' glob sources (src/shell/glob.ts), the program's
 * first; without them each word is read as one with nothing quoted, so a quoted `*` counts as a glob
 * (an over-refusal, never a let-through).
 */
export function readOnlyProblem(words: readonly string[], sources?: readonly (string | undefined)[]): string | undefined | null {
  const check = Object.hasOwn(READ_ONLY, words[0] ?? "") ? READ_ONLY[words[0]!]!.check : undefined;
  if (!check) return null;
  const args = words.slice(1).map((text, k) => ({ text, source: sources?.[k + 1] ?? text }));
  return check(args) ?? writesProblem(words[0]!, args);
}

/**
 * A read-only program only prints: what it would write, by the one table of what programs write
 * (src/authority/writes.ts, round 14), which the hook judges protected writes by too. So uniq's second
 * operand, sort -o and find -fprint are known in one place. A word bash may rewrite into several
 * names counts as one it may write (`uniq ./*.txt` with two files there writes the second).
 */
function writesProblem(name: string, args: { text: string; source: string }[]): string | undefined {
  const writes = programWrites(name, args);
  if (typeof writes === "string") return writes;
  const w = writes[0];
  if (w === undefined) return undefined;
  const many = mayExpand(w.source) ? " (bash may expand it into several names, and the program writes one of them)" : "";
  return `\`${name}\` would write ${w.text}${many}. Read-only programs only print: give ${name} its input written out, and write files with the Write tool.`;
}

/** The read-only programs' own option readings, by name (round 12; round 29 for flagOnlyWord and optionFiles). */
export const SPECS: Record<string, Shape | OptionSpec> = { sed: SED_OPTIONS, sort: SORT_OPTIONS, uniq: UNIQ_OPTIONS, grep: GREP_OPTIONS, egrep: GREP_OPTIONS, fgrep: GREP_OPTIONS, rg: RG_SHAPE, ls: LS_SHAPE, du: DU_SHAPE, wc: WC_SHAPE, printf: PRINTF_SHAPE };

/**
 * Whether an option word takes no value in EVERY reading Orchid has of the program (round 29), given the
 * words `before` it (round 30: none after `--` or after an operand is a flag): the
 * option tables (options.ts) and the read-only specs (SPECS). A bundle passes only when each letter is a
 * flag; a valued option, attached or not, an unknown one, an abbreviation, `--name=` or a word the
 * tables can't classify does not. A program with no table: none does. For a command run from each found
 * file's folder (writes.ts foundFolderWord), where a value may name a file relative to a folder Orchid
 * can't name.
 */
export function flagOnlyWord(program: string, text: string, before: readonly string[] = []): boolean {
  const name = programName(program);
  const tables = optionTables(name);
  const spec = Object.hasOwn(SPECS, name) ? SPECS[name]! : undefined;
  if (!tables.length && !spec) return false;
  // Round 30: `--` ends options, so every word after it is an operand (`sort -- -u` reads the file -u). And
  // after an operand a dash word is an option only where the program permutes (GNU), an operand where it
  // stops at the first operand (BSD, POSIXLY_CORRECT): Orchid can't tell which, so it is no flag either.
  if (before.some((w) => w === "--" || !w.startsWith("-"))) return false;
  if (text === "--") return true;
  if (!/^-[^-]|^--[^=]+$/.test(text)) return false;
  const readings: { valued: Set<string>; flags?: Set<string>; long: Set<string>; twoLetter: boolean }[] = tables.map((t) => ({
    valued: new Set([...t.valued, ...(t.optional ?? []), ...(t.list ?? [])]),
    ...(t.flags ? { flags: new Set(t.flags) } : {}),
    long: new Set(t.long ?? []),
    twoLetter: t.twoLetter === true,
  }));
  if (spec) readings.push({ valued: new Set(spec.valued), ...("flags" in spec ? { flags: new Set(spec.flags) } : {}), long: new Set("long" in spec ? spec.long : []), twoLetter: false });
  return readings.every((r) => {
    if (text.startsWith("--")) return r.long.has(text);
    if (r.twoLetter) return false;
    return [...text.slice(1)].every((c) => /[A-Za-z0-9]/.test(c) && !r.valued.has(c) && (r.flags ? r.flags.has(c) : true));
  });
}

/**
 * The values of a program's file options (round 29: OptionTable.files, SPECS' files), in every reading:
 * `grep -f k`, `--file=k`, `-fk`. For the callback, which judges each as a path.
 */
export function optionFiles(program: string, args: readonly OptionWord[]): string[] {
  const name = programName(program);
  const out: string[] = [];
  for (const read of readings(name, args)) for (const o of read.options) if (o.value !== undefined && o.could.some((c) => read.table.files.includes(c))) out.push(o.value.replace(/^=/, ""));
  const spec = Object.hasOwn(SPECS, name) ? SPECS[name]! : undefined;
  if (spec && "flags" in spec) {
    const parsed = parseOptions(args, spec);
    if ("values" in parsed) for (const v of parsed.values) if (spec.files.includes(v.option)) out.push(v.value);
  }
  return out;
}

/**
 * Each read-only program's valued options (round 12), for the guard test that hands each one a glob:
 * a word in any of these places that bash may rewrite must be refused. Long ones as `--name`.
 */
export function valuedOptions(name: string): string[] {
  const short = (letters: string) => [...letters].map((c) => `-${c}`);
  const shapes = SPECS;
  if (name === "find") return [...FIND_VALUED];
  if (name === "jq") return Object.keys(JQ_LONG).filter((o) => JQ_LONG[o]! > 0);
  const shape = Object.hasOwn(shapes, name) ? shapes[name]! : undefined;
  return shape ? [...short(shape.valued), ...shape.longValued] : [];
}

/** The read-only programs whose first operand is a script, program or pattern (round 12): it may not be a glob. */
export const SCRIPT_OPERAND: ReadonlySet<string> = new Set(["sed", "jq", "grep", "egrep", "fgrep", "rg"]);

/** Whether a read-only program has an argument check (not `anyArgs`), for the guard test. */
export const hasArgCheck = (name: string): boolean => Object.hasOwn(READ_ONLY, name) && READ_ONLY[name]!.check !== anyArgs;
