/**
 * Git's arguments read the way git reads them (#164 review). Git accepts a unique prefix of a long
 * option (`git init --sepa=<dir>` is --separate-git-dir), bundled short flags (`format-patch
 * -qo <dir>`), attached short values (`clone -ccore.fsmonitor=...`), and an option takes a value
 * in one subcommand and none in another (`--track`). The git check (bash.ts) judges the options
 * and words this returns, once, for git's own options and the subcommand's.
 *
 * Fail closed: a prefix that could be an option the check watches is read as that option (each of
 * them, when it could be several); a prefix git would find ambiguous, or an option not listed,
 * takes no value, so the next word stays a word the check judges.
 */

/** One option as git reads it: its full name (the long one when it has one) and its value, if it took one. */
export interface GitOption {
  name: string;
  value?: string;
}

export interface GitArgs {
  options: GitOption[];
  /** The words that are not options, in order. */
  plain: string[];
  /** How many of `plain` came before `--`; -1 when there was none. */
  dashdash: number;
  /** The words with every option under its full name (`--name=value`, or `-x value` for a short-only one): for checks that match options by name. */
  argv: string[];
  /** For git's own options: the index of the subcommand. */
  end: number;
}

interface Spec {
  name: string;
  valued: boolean;
  /** An option the git check acts on (a program, a path git writes, a repository, a config setting). */
  watched: boolean;
}

/**
 * Option tables, one string per subcommand, from `git <cmd> -h`: `-s,--long` names one option;
 * a trailing `=` means it takes a value (attached or the next word); a leading `!` means the check
 * watches it. Options with no value need listing only when a prefix must resolve to them.
 */
const GLOBAL = "!-C= !-c= !--config-env= !--git-dir= !--work-tree= --namespace= --super-prefix= --list-cmds= !--exec-path";
/** Watched in every subcommand: programs git runs and paths it writes, whatever the subcommand. */
const COMMON = "!--output= !--output-directory= !--export-marks= !--config-file= !--separate-git-dir= !--object-dir= !--upload-pack= !--receive-pack= !--exec= !--template= !--extcmd= !--tool= !--open-files-in-pager !--command=";
const SUBCOMMANDS: Record<string, string> = {
  clone: "-j,--jobs= --reference= --reference-if-able= -o,--origin= -b,--branch= --revision= !-u,--upload-pack= --depth= --shallow-since= --shallow-exclude= --ref-format= !-c,--config= --server-option= --filter= --bundle-uri= !--template= !--separate-git-dir=",
  init: "!--template= !--separate-git-dir= -b,--initial-branch= --object-format= --ref-format=",
  worktree: "-b= -B= --reason=",
  remote: "-t,--track= -m,--master=",
  submodule: "-b,--branch= --name= --reference= --depth= --filter= -j,--jobs= --summary-limit=",
  push: "!--repo= !--receive-pack= !--exec= -o,--push-option=",
  fetch: "-u,--update-head-ok !--upload-pack= -j,--jobs= --depth= --shallow-since= --shallow-exclude= --deepen= --refmap= -o,--server-option= --negotiation-restrict= --negotiation-tip= --negotiation-include= --filter=",
  pull: "--cleanup= -s,--strategy= -X,--strategy-option= !--upload-pack= --depth= --shallow-since= --shallow-exclude= --deepen= --refmap= -o,--server-option= --negotiation-restrict= --negotiation-tip= --negotiation-include=",
  "ls-remote": "!--upload-pack= --sort= -o,--server-option=",
  bundle: "--version=",
  checkout: "-b= -B= --conflict= --orphan= -U,--unified= --inter-hunk-context= !--pathspec-from-file=",
  restore: "-s,--source= --conflict= -U,--unified= --inter-hunk-context= !--pathspec-from-file=",
  rm: "!--pathspec-from-file=",
  "checkout-index": "!--prefix= --temp",
  archive: "--format= --prefix= --add-file= --add-virtual-file= !-o,--output= --mtime= --remote= !--exec=",
  "format-patch": "--commit-list-format= --suffix= --start-number= -v,--reroll-count= --filename-max-length= --cover-from-description= --description-file= --subject-prefix= !-o,--output-directory= --add-header= --to= --cc= --in-reply-to= --signature= --base= --signature-file= --interdiff= --range-diff= --creation-factor=",
  bugreport: "!-o,--output-directory= -s,--suffix=",
  diagnose: "!-o,--output-directory= -s,--suffix=",
  mailsplit: "!-o,--output-directory=",
  "merge-file": "-p,--stdout --diff-algorithm= --marker-size= -L=",
  "index-pack": "!-o,--output=",
  "pack-objects": "--stdout --index-version= --max-pack-size= --window= --window-memory= --depth= --threads= --keep-pack= --compression= --filter= --missing= --uri-protocol= --name-hash-version=",
  mailinfo: "--encoding= --quoted-cr=",
  config: "!-f,--file= !--blob= -t,--type= --default= --comment= --value= --fixed-value -e,--edit -l,--list",
  branch: "!-u,--set-upstream-to= --unset-upstream --contains= --no-contains= --merged= --no-merged= --sort= --points-at= --format=",
  rebase: "!-x,--exec= --trailer= -s,--strategy= -X,--strategy-option= --onto= -C= --whitespace=",
  grep: "-e= -f= -A,--after-context= -B,--before-context= -C,--context= -m,--max-count= --max-depth= --threads= !-O,--open-files-in-pager",
};

interface Table {
  long: Map<string, Spec>;
  short: Map<string, Spec>;
}

function table(spec: string): Table {
  const t: Table = { long: new Map(), short: new Map() };
  for (const entry of spec.split(" ").filter(Boolean)) {
    const names = entry.replace(/^!/, "").replace(/=$/, "").split(",");
    const s: Spec = { name: names.at(-1)!, valued: entry.endsWith("="), watched: entry.startsWith("!") };
    for (const n of names) {
      if (n.startsWith("--")) t.long.set(n, s);
      else t.short.set(n.slice(1), s);
    }
  }
  return t;
}

const tables = new Map<string, Table>();
function tableFor(sub: string | undefined): Table {
  const key = sub === undefined ? "" : `sub:${sub}`;
  let t = tables.get(key);
  if (!t) {
    t = table(sub === undefined ? GLOBAL : `${COMMON} ${Object.hasOwn(SUBCOMMANDS, sub) ? SUBCOMMANDS[sub] : ""}`);
    tables.set(key, t);
  }
  return t;
}

const unknown = (name: string): Spec => ({ name, valued: false, watched: false });

/** What a long option word names: itself, the one option it abbreviates, or every watched option it could abbreviate. */
function longOption(t: Table, word: string): Spec[] {
  const exact = t.long.get(word);
  if (exact) return [exact];
  // `--no-<option>` turns one off and takes no value.
  if (word.startsWith("--no-")) return [unknown(word)];
  const could = [...new Set([...t.long].filter(([n]) => n.startsWith(word)).map(([, s]) => s))];
  const watched = could.filter((s) => s.watched);
  if (watched.length) return watched;
  return could.length === 1 ? could : [unknown(word)];
}

/**
 * Read `words` as git does: the subcommand's arguments when `sub` is given, else git's own options
 * up to the subcommand (`end`).
 */
export function parseGitArgs(words: readonly string[], sub?: string): GitArgs {
  const own = sub === undefined;
  const t = tableFor(sub);
  const out: GitArgs = { options: [], plain: [], dashdash: -1, argv: [], end: words.length };
  const add = (s: Spec, value: string | undefined) => {
    out.options.push(value === undefined ? { name: s.name } : { name: s.name, value });
    if (value === undefined) out.argv.push(s.name);
    else if (s.name.startsWith("--")) out.argv.push(`${s.name}=${value}`);
    else out.argv.push(s.name, value);
  };
  let options = true;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--" && out.dashdash < 0) {
      if (own) {
        out.end = i + 1;
        break;
      }
      out.dashdash = out.plain.length;
      out.argv.push(w);
      options = false;
      continue;
    }
    if (!options || !w.startsWith("-") || w === "-") {
      if (own) {
        out.end = i;
        break;
      }
      out.plain.push(w);
      out.argv.push(w);
      continue;
    }
    if (w === "--end-of-options") {
      out.argv.push(w);
      options = false;
      continue;
    }
    if (w.startsWith("--")) {
      const eq = w.indexOf("=");
      const name = eq < 0 ? w : w.slice(0, eq);
      const specs = longOption(t, name);
      const value = eq >= 0 ? w.slice(eq + 1) : specs.some((s) => s.valued) ? words[++i] : undefined;
      for (const s of specs) add(s, value);
      continue;
    }
    // Short flags, bundled: a flag that takes a value takes the rest of the word, or the next word.
    for (let j = 1; j < w.length; j++) {
      const s = t.short.get(w[j]!) ?? unknown(`-${w[j]}`);
      if (s.valued) {
        add(s, j + 1 < w.length ? w.slice(j + 1) : words[++i]);
        break;
      }
      add(s, undefined);
    }
  }
  return out;
}
