/**
 * Git's arguments read the way git reads them (#164 review). Git accepts a unique prefix of a long
 * option (`git init --sepa=<dir>` is --separate-git-dir), bundled short flags (`format-patch
 * -qo <dir>`), attached short values (`clone -ccore.fsmonitor=...`), and an option takes a value
 * in one subcommand and none in another (`--track`). The git check (bash.ts) judges the options
 * and words this returns, once, for git's own options and the subcommand's.
 *
 * Fail closed: a prefix that could be an option the check watches is read as that option (each of
 * them, when it could be several); a prefix git would find ambiguous, or an option not listed,
 * takes no value, so the next word stays a word the check judges. Git's own options (before the
 * subcommand) git reads by exact name only, and so does this; one it does not know is reported, and
 * the check refuses it rather than guess where the subcommand starts.
 */

/** One option as git reads it: its full name (the long one when it has one) and its value, if it took one. */
export interface GitOption {
  name: string;
  value?: string;
}

export interface GitArgs {
  options: GitOption[];
  /** For git's own options: the `-` words git does not know (git refuses them, so the check cannot tell where the subcommand starts). */
  unknown: string[];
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
 * The subcommands' option tables, one string per subcommand, from `git <cmd> -h`: `-s,--long` names one option;
 * a trailing `=` means it takes a value (attached or the next word); a leading `!` means the check
 * watches it. Options with no value need listing only when a prefix must resolve to them.
 */
/**
 * Git's own options, as git.c's handle_options reads them (git 2.55): exact names only (no
 * prefixes, no bundling, no attached short values). `next`: the next word is the value (also
 * `--x=v` for a long one); `attached`: only `--x=v` takes a value; `none`: no value. A test compares
 * this with the installed git. `-h`, `--help`, `-v` and `--version` are the subcommand (help,
 * version), as git reads them.
 */
const GLOBAL: Record<string, "next" | "attached" | "none"> = {
  "-C": "next", "-c": "next", "--config-env": "next", "--git-dir": "next", "--work-tree": "next", "--namespace": "next",
  // `--attr-source <tree>` (#164 review): without it the tree's name was read as the subcommand.
  "--attr-source": "next", "--shallow-file": "next",
  "--exec-path": "attached", "--list-cmds": "attached",
  "--bare": "none", "-p": "none", "--paginate": "none", "-P": "none", "--no-pager": "none", "--no-replace-objects": "none", "--no-lazy-fetch": "none",
  "--no-optional-locks": "none", "--no-advice": "none", "--literal-pathspecs": "none", "--no-literal-pathspecs": "none", "--glob-pathspecs": "none",
  "--noglob-pathspecs": "none", "--icase-pathspecs": "none", "--html-path": "none", "--man-path": "none", "--info-path": "none",
};
/** Git's own options that are the subcommand they name. */
const AS_SUBCOMMAND: Record<string, string> = { "-h": "help", "--help": "help", "-v": "version", "--version": "version" };


/**
 * The commands git runs as `git <name>` (`git --list-cmds=main,deprecated`, git 2.55): built-ins and
 * git's own programs. A test checks the installed git's built-ins are all here. Any other word is
 * an alias or a `git-<name>` program on PATH, which runs what the check cannot read.
 */
export const GIT_COMMANDS: ReadonlySet<string> = new Set(
  ("add am annotate apply archimport archive backfill bisect blame branch bugreport bundle cat-file check-attr check-ignore check-mailmap " +
    "checkout checkout-index checkout--worker check-ref-format cherry cherry-pick citool clean clone column commit commit-graph commit-tree config " +
    "count-objects credential credential-cache credential-cache--daemon credential-libsecret credential-store cvsexportcommit cvsimport cvsserver " +
    "daemon describe diagnose diff diff-files diff-index diff-pairs difftool difftool--helper diff-tree env--helper fast-export fast-import fetch " +
    "fetch-pack filter-branch fmt-merge-msg for-each-ref for-each-repo format-patch format-rev fsck fsck-objects fsmonitor--daemon gc " +
    "get-tar-commit-id grep gui gui--askpass gui--askyesno hash-object help history hook http-backend http-fetch http-push imap-send index-pack " +
    "init init-db instaweb interpret-trailers last-modified log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base " +
    "merge-file merge-index merge-octopus merge-one-file merge-ours merge-recursive merge-recursive-ours merge-recursive-theirs merge-resolve " +
    "merge-subtree mergetool merge-tree mktag mktree multi-pack-index mv name-rev notes p4 pack-objects pack-redundant pack-refs patch-id " +
    "pickaxe prune prune-packed pull push quiltimport range-diff read-tree rebase receive-pack reflog refs remote remote-ext remote-fd " +
    "remote-ftp remote-ftps remote-http remote-https repack replace replay repo request-pull rerere reset restore revert rev-list rev-parse " +
    "rm send-email send-pack shell sh-i18n--envsubst shortlog show show-branch show-index show-ref sparse-checkout stage stash status " +
    "stripspace submodule submodule--helper subtree svn switch symbolic-ref tag unpack-file unpack-objects update-index update-ref " +
    "update-server-info upload-archive upload-archive--writer upload-pack url-parse var verify-commit verify-pack verify-tag version " +
    "web--browse whatchanged worktree write-tree").split(" "),
);

/** Watched in every subcommand: programs git runs and paths it writes, whatever the subcommand. */
// --ext-diff and --textconv run the programs the repository's config names (restricted mode's reads).
const COMMON = "!--ext-diff !--textconv !--output= !--output-directory= !--export-marks= !--config-file= !--separate-git-dir= !--object-dir= !--upload-pack= !--receive-pack= !--exec= !--template= !--extcmd= !--tool= !--open-files-in-pager !--command=";
const SUBCOMMANDS: Record<string, string> = {
  clone: "-j,--jobs= --reference= --reference-if-able= -o,--origin= -b,--branch= --revision= !-u,--upload-pack= --depth= --shallow-since= --shallow-exclude= --ref-format= !-c,--config= --server-option= --filter= --bundle-uri= !--template= !--separate-git-dir=",
  init: "!--template= !--separate-git-dir= -b,--initial-branch= --object-format= --ref-format=",
  worktree: "-b= -B= --reason=",
  remote: "-t,--track= -m,--master=",
  // The git-submodule script reads exact names; `--ref-format <f>` takes a value (#164 review: it shifted `add`'s positionals).
  submodule: "-b,--branch= --name= --reference= --ref-format= --depth= --filter= -j,--jobs= -n,--summary-limit=",
  push: "!--repo= !--receive-pack= !--exec= -o,--push-option= --recurse-submodules=",
  fetch: "-u,--update-head-ok !--upload-pack= -j,--jobs= --depth= --shallow-since= --shallow-exclude= --deepen= --refmap= -o,--server-option= --negotiation-restrict= --negotiation-tip= --negotiation-include= --filter=",
  pull: "--cleanup= -s,--strategy= -X,--strategy-option= !--upload-pack= --depth= --shallow-since= --shallow-exclude= --deepen= --refmap= -o,--server-option= --negotiation-restrict= --negotiation-tip= --negotiation-include=",
  "ls-remote": "!--upload-pack= --sort= -o,--server-option=",
  bundle: "--version=",
  checkout: "-b= -B= --conflict= --orphan= -U,--unified= --inter-hunk-context= !--pathspec-from-file=",
  restore: "-s,--source= --conflict= -U,--unified= --inter-hunk-context= !--pathspec-from-file=",
  rm: "!--pathspec-from-file=",
  clean: "-e,--exclude= -f,--force -n,--dry-run -q,--quiet -i,--interactive",
  "checkout-index": "!--prefix= --temp -a,--all -f,--force --stdin --stage=",
  // A patch names the paths apply and am write: agents only report on one (bash.ts).
  apply: "--exclude= --include= -p= -C= --whitespace= --directory= !--build-fake-ancestor= -R,--reverse --check --stat --numstat --summary --apply --index --cached -3,--3way --reject -N,--intent-to-add",
  am: "--quoted-cr= --whitespace= --directory= --exclude= --include= -C= -p= --patch-format= --resolvemsg= --empty= --continue -r,--resolved --skip --abort --quit --retry --show-current-patch",
  archive: "--format= --prefix= --add-file= --add-virtual-file= !-o,--output= --mtime= --remote= !--exec=",
  "format-patch": "--commit-list-format= --suffix= --start-number= -v,--reroll-count= --filename-max-length= --cover-from-description= --description-file= --subject-prefix= !-o,--output-directory= --add-header= --to= --cc= --in-reply-to= --signature= --base= --signature-file= --interdiff= --range-diff= --creation-factor=",
  bugreport: "!-o,--output-directory= -s,--suffix=",
  diagnose: "!-o,--output-directory= -s,--suffix= --mode=",
  mailsplit: "!-o,--output-directory=",
  "merge-file": "-p,--stdout --diff-algorithm= --marker-size= -L=",
  "index-pack": "!-o,--output=",
  "pack-objects": "--stdout --index-version= --max-pack-size= --window= --window-memory= --depth= --threads= --keep-pack= --compression= --filter= --missing= --uri-protocol= --name-hash-version=",
  mailinfo: "--encoding= --quoted-cr=",
  config: "!-f,--file= !--blob= -t,--type= --default= --comment= --value= --fixed-value -e,--edit -l,--list",
  // The landing guard reads these subcommands' branches (src/streams/landing.ts).
  merge: "-m,--message= -F,--file= -s,--strategy= -X,--strategy-option= --into-name= --cleanup=",
  "cherry-pick": "-m,--mainline= -s,--strategy= -X,--strategy-option= --cleanup=",
  "update-ref": "-m=",
  switch: "-c,--create= -C,--force-create= --orphan= --conflict=",
  branch: "!-u,--set-upstream-to= --unset-upstream -d,--delete --delete-merged= --dry-run --forked= --contains= --no-contains= --merged= --no-merged= --sort= --points-at= --format=",
  rebase: "!-x,--exec= --trailer= -s,--strategy= -X,--strategy-option= --onto= -C= --whitespace= --empty=",
  // git-lfs's subcommands that write (git lfs <name> -h), read as `lfs <name>`: checkout --to writes a file.
  "lfs checkout": "!--to= --ours --theirs --base",
  "lfs fetch": "-I,--include= -X,--exclude= -a,--all -p,--prune -r,--recent --refetch",
  "lfs pull": "-I,--include= -X,--exclude=",
  "lfs track": "--filename -l,--lockable --not-lockable --dry-run -v,--verbose --no-modify-attrs --no-excluded",
  // `store` and `erase` write the credentials file --file names.
  "credential-store": "!--file=",
  grep: "-e= -f= -A,--after-context= -B,--before-context= -C,--context= -m,--max-count= --max-depth= --threads= !-O,--open-files-in-pager",
};

/**
 * git-lfs's subcommands (git-lfs 3, `git lfs help`), which git runs as the git-lfs program (#164):
 * `read` reports, or takes a lock on the server; `tree` writes the working tree, or .gitattributes
 * (track, untrack), and is judged like checkout. Any other (install, uninstall, update, migrate, ext,
 * the hooks and filters git-lfs installs, one it adds later) Orchid refuses: they rewrite hooks,
 * config or history, or run as git's filter.
 */
const LFS: Record<string, "read" | "tree"> = {
  env: "read", "ls-files": "read", status: "read", logs: "read", version: "read", pointer: "read", lock: "read", locks: "read", unlock: "read",
  pull: "tree", fetch: "tree", checkout: "tree", track: "tree", untrack: "tree",
};

/** What `git lfs <words>` does; undefined when Orchid refuses it. `track` with no arguments only lists the patterns. */
export function lfsKind(words: readonly string[]): "read" | "tree" | undefined {
  const sub = words[0];
  if (sub === undefined || !Object.hasOwn(LFS, sub)) return undefined;
  return sub === "track" && words.length === 1 ? "read" : LFS[sub];
}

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
function tableFor(sub: string): Table {
  let t = tables.get(sub);
  if (!t) {
    t = table(`${COMMON} ${Object.hasOwn(SUBCOMMANDS, sub) ? SUBCOMMANDS[sub] : ""}`);
    tables.set(sub, t);
  }
  return t;
}

/** Whether the option `name` (as git-args.ts names it: the long name when there is one) of `sub` is one the check watches. */
export function isWatched(sub: string, name: string): boolean {
  const t = tableFor(sub);
  const s = name.startsWith("--") ? t.long.get(name) : t.short.get(name.slice(1));
  return s?.watched ?? false;
}

/**
 * Git option names that hand git a program to run (`--exec`, `--open-files-in-pager`,
 * `--upload-pack`, `--extcmd`, `--tool`, `--template` with its hooks ...). Matched by name, so a
 * new option of the same kind is refused too. `--filter` (partial clone) and `--diff-filter` only
 * select objects. Names are the full ones parseGitArgs reads (`-x` is rebase's `--exec`).
 */
const EXEC_OPTION = /exec|pager|cmd|command|program|tool|editor|filter|upload-pack|receive-pack|template/;
export const execOption = (name: string) => name !== "--no-pager" && name !== "--filter" && name !== "--diff-filter" && EXEC_OPTION.test(name.toLowerCase());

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
 * Git's own options, up to the subcommand (`end`), as git.c reads them: exact names, and a word
 * git does not know is kept in `unknown` (git refuses it; the check refuses it too, since what
 * follows can no longer be told apart: `--attr-source HEAD` once made `HEAD` the subcommand).
 */
function parseGlobal(words: readonly string[]): GitArgs {
  const out: GitArgs = { options: [], unknown: [], plain: [], dashdash: -1, argv: [], end: words.length };
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (!w.startsWith("-") || Object.hasOwn(AS_SUBCOMMAND, w)) {
      out.end = i;
      break;
    }
    const eq = w.startsWith("--") ? w.indexOf("=") : -1;
    const name = eq < 0 ? w : w.slice(0, eq);
    const how = Object.hasOwn(GLOBAL, name) ? GLOBAL[name] : undefined;
    // `-c` and `-C` take no attached value; `--x=v` is read only for a long option that takes one.
    if (how === undefined || (eq >= 0 && how === "none") || (eq < 0 && how === "attached" && name !== "--exec-path") || (eq >= 0 && !name.startsWith("--"))) {
      out.unknown.push(w);
      out.argv.push(w);
      continue;
    }
    const value = eq >= 0 ? w.slice(eq + 1) : how === "next" ? words[++i] : undefined;
    out.options.push(value === undefined ? { name } : { name, value });
    out.argv.push(...(value === undefined ? [name] : name.startsWith("--") ? [`${name}=${value}`] : [name, value]));
  }
  return out;
}

/** The subcommand at `words[end]` as git runs it: `-h`/`--help` is help, `-v`/`--version` is version. */
export function gitSubcommand(word: string | undefined): string | undefined {
  return word !== undefined && Object.hasOwn(AS_SUBCOMMAND, word) ? AS_SUBCOMMAND[word] : word;
}

/**
 * Read `words` as git does: the subcommand's arguments when `sub` is given, else git's own options
 * up to the subcommand (`end`).
 */
export function parseGitArgs(words: readonly string[], sub?: string): GitArgs {
  if (sub === undefined) return parseGlobal(words);
  const t = tableFor(sub);
  const out: GitArgs = { options: [], unknown: [], plain: [], dashdash: -1, argv: [], end: words.length };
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
      out.dashdash = out.plain.length;
      out.argv.push(w);
      options = false;
      continue;
    }
    if (!options || !w.startsWith("-") || w === "-") {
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

/** What `git clean <words>` does: whether it deletes (without -f too, as clean.requireForce may be off), the folders it is held to, the patterns `-e` gives, and whether -f is given twice (repositories inside go too). */
export function cleanArgs(words: readonly string[]): { deletes: boolean; paths: string[]; patterns: string[]; ignored: "too" | "only" | undefined; twice: boolean } {
  const read = parseGitArgs(words, "clean");
  const has = (name: string) => read.options.some((o) => o.name === name);
  // A prefix that could also be an option of another command took no value: the word after it is no path then.
  const unread = read.options.some((o) => o.name.startsWith("--e") && o.name !== "--exclude");
  return {
    deletes: !has("-h") && !has("--help") && (!has("--dry-run") || read.options.some((o) => o.name.startsWith("--no-d"))),
    paths: unread ? [] : read.plain,
    patterns: read.options.flatMap((o) => (o.name === "--exclude" ? [o.value ?? ""] : [])),
    ignored: has("-x") ? "too" : has("-X") ? "only" : undefined,
    twice: read.options.filter((o) => o.name === "--force").length > 1,
  };
}
