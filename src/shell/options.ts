import path from "node:path";

/**
 * One reader of a program's options, shared by every check that asks what its arguments do (#226
 * round 7): which folder it moves to (workingDirs), whether it recurses and whether it follows
 * links (src/supervisor/permissions.ts). Before it, each check read the words its own way, and
 * they disagreed: `zip -r -n -y` was read as storing links (-y) though -n takes `-y` as its value,
 * and `tar chf o.tar in` as not following links because the old-style bundle `chf` has no dash.
 *
 * Each program's table lists the short options that take a value (from its own help: `zip -so`,
 * `tar --help`, bsdtar(1), `make --help`, `cp --help`, `rsync --help`, `tree --help`), so a value
 * is never read as an option. The reading leans the safe way: an option it cannot place for sure (a
 * letter its table does not list, an abbreviation that fits more than one long option, anything
 * after zip's -i/-x lists) is reported as only maybe given. A check that an option turns something
 * dangerous on counts a maybe as given (mayHave); a check that an option turns it off counts only
 * a sure one (surelyHas).
 */

/** How one program reads its options. */
export interface OptionTable {
  /** Short options that take a value, attached (`-Cdir`; zip also `-b=dir`) or as the next word. One letter, or zip's two. */
  valued: string[];
  /** Short options whose value is optional and only attached (`make -j4`). */
  optional?: string[];
  /** Short options that take no value. Omitted: any letter not in `valued` is one. Listed: any other letter is unknown. */
  flags?: string[];
  /** Short options whose value is a list of words up to the next option (zip -i, -x). */
  list?: string[];
  /** Long options that take a value (`--name=v` or `--name v`). */
  longValued: string[];
  /** Long options whose value is optional and only attached (`--backup=x`). */
  longOptional?: string[];
  /** The other long options, for telling an abbreviation apart. Omitted: only a prefix of a `longValued` name is known. */
  long?: string[];
  /** Whether a long option may be abbreviated to any prefix that fits one option (GNU getopt, zip, bsdtar, npm's nopt). */
  abbreviate: boolean;
  /** tar's old style: a first word without a dash is a bundle of options whose values follow it in order (`tar cfC o.tar d`). */
  oldStyle?: boolean;
  /** zip's: a short option may be two letters (`-tt`, `-ds`), tried before one; a trailing `-` negates (`-X-`). */
  twoLetter?: boolean;
}

/** One option as read: every name it may be (one when sure), and its value. */
export interface ReadOption {
  /** The canonical names it may be: `-x` or `--long-name`. */
  could: string[];
  value?: string;
  /** Read for sure: its name is one, and nothing before it was in doubt. */
  sure: boolean;
}

const ZIP_FLAGS = [
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "A", "c", "d", "db", "dc", "dd", "dg", "du", "dv", "D", "DF", "e", "F", "FF", "FI", "FS", "f",
  "fd", "fz", "g", "h", "H", "?", "h2", "j", "J", "k", "l", "ll", "la", "li", "L", "m", "mm", "MM", "nw", "o", "p", "q", "r", "R", "RE", "sp", "sv",
  "sb", "sc", "sd", "sf", "so", "su", "sU", "T", "u", "U", "v", "ws", "X", "y", "z", "@",
];

/** Info-ZIP 3.0, as `zip -so` lists them. */
const ZIP: OptionTable = {
  valued: ["b", "ds", "lf", "n", "O", "P", "s", "t", "tt", "TT", "UN", "Z"],
  list: ["i", "x"],
  flags: ZIP_FLAGS,
  longValued: ["--temp-path", "--dot-size", "--logfile-path", "--suffixes", "--output-file", "--password", "--split-size", "--from-date", "--before-date", "--unzip-command", "--unicode", "--compression-method", "--include", "--exclude"],
  long: [
    "--store", ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `--compress-${n}`), "--adjust-sfx", "--entry-comments", "--delete", "--display-bytes", "--display-counts",
    "--display-dots", "--display-globaldots", "--display-usize", "--display-volume", "--no-dir-entries", "--difference-archive", "--encrypt", "--fix",
    "--fixfix", "--fifo", "--filesync", "--freshen", "--force-descriptors", "--force-zip64", "--grow", "--help", "--more-help", "--junk-paths",
    "--junk-sfx", "--DOS-names", "--to-crlf", "--from-crlf", "--log-append", "--log-info", "--license", "--move", "--must-match", "--no-wild",
    "--latest-time", "--paths", "--quiet", "--recurse-paths", "--recurse-patterns", "--regex", "--split-pause", "--split-verbose", "--split-bell",
    "--show-command", "--show-debug", "--show-files", "--show-options", "--show-unicode", "--show-just-unicode", "--test", "--update",
    "--copy-entries", "--verbose", "--version", "--wild-stop-dirs", "--strip-extra", "--symlinks", "--archive-comment", "--names-stdin",
  ],
  abbreviate: true,
  twoLetter: true,
};

const GNU_TAR_LONG_VALUED = [
  "--add-file", "--after-date", "--blocking-factor", "--checkpoint-action", "--directory", "--exclude", "--exclude-from", "--exclude-ignore",
  "--exclude-ignore-recursive", "--exclude-tag", "--exclude-tag-all", "--exclude-tag-under", "--file", "--files-from", "--format", "--group",
  "--group-map", "--hole-detection", "--index-file", "--info-script", "--new-volume-script", "--label", "--level", "--listed-incremental", "--mode",
  "--newer", "--newer-mtime", "--no-quote-chars", "--owner", "--owner-map", "--pax-option", "--quote-chars", "--quoting-style",
  "--record-size", "--rmt-command", "--rsh-command", "--sort", "--sparse-version", "--starting-file", "--strip-components", "--tape-length",
  "--to-command", "--transform", "--use-compress-program", "--volno-file", "--warning", "--xattrs-exclude", "--xattrs-include", "--xform",
];

/** GNU tar 1.35, as `tar --help` lists them. */
const GNU_TAR: OptionTable = {
  valued: ["b", "C", "f", "F", "g", "H", "I", "K", "L", "N", "T", "V", "X"],
  longValued: GNU_TAR_LONG_VALUED,
  longOptional: ["--atime-preserve", "--backup", "--checkpoint", "--mtime", "--occurrence", "--one-top-level", "--suffix", "--totals"],
  long: [
    "--absolute-names", "--acls", "--anchored", "--append", "--auto-compress", "--block-number", "--bzip2", "--catenate", "--check-device",
    "--check-links", "--clamp-mtime", "--compare", "--compress", "--concatenate", "--confirmation", "--create", "--delay-directory-restore",
    "--delete", "--dereference", "--diff", "--exclude-backups", "--exclude-caches", "--exclude-caches-all", "--exclude-caches-under", "--exclude-vcs",
    "--exclude-vcs-ignores", "--extract", "--force-local", "--full-time", "--get", "--gunzip", "--gzip", "--hard-dereference", "--help",
    "--ignore-case", "--ignore-command-error", "--ignore-failed-read", "--ignore-zeros", "--incremental", "--interactive", "--keep-directory-symlink",
    "--keep-newer-files", "--keep-old-files", "--list", "--lzip", "--lzma", "--lzop", "--multi-volume", "--no-acls", "--no-anchored",
    "--no-auto-compress", "--no-check-device", "--no-delay-directory-restore", "--no-ignore-case", "--no-ignore-command-error", "--no-null",
    "--no-overwrite-dir", "--no-recursion", "--no-same-owner", "--no-same-permissions", "--no-seek", "--no-selinux", "--no-unquote",
    "--no-verbatim-files-from", "--no-wildcards", "--no-wildcards-match-slash", "--no-xattrs", "--null", "--numeric-owner", "--old-archive",
    "--one-file-system", "--overwrite", "--overwrite-dir", "--portability", "--posix", "--preserve-order", "--preserve-permissions", "--read-full-records",
    "--recursion", "--recursive-unlink", "--remove-files", "--restrict", "--same-order", "--same-owner", "--same-permissions", "--seek", "--selinux",
    "--show-defaults", "--show-omitted-dirs", "--show-snapshot-field-ranges", "--show-stored-names", "--show-transformed-names", "--skip-old-files",
    "--sparse", "--test-label", "--to-stdout", "--touch", "--uncompress", "--ungzip", "--unlink-first", "--unquote", "--update", "--usage", "--utc",
    "--verbatim-files-from", "--verbose", "--verify", "--version", "--wildcards", "--wildcards-match-slash", "--xattrs", "--xz", "--zstd",
  ],
  abbreviate: true,
  oldStyle: true,
};

/** libarchive's bsdtar 3.8, as bsdtar(1) lists them (it takes any prefix that fits one long option). */
const BSDTAR: OptionTable = {
  valued: ["b", "C", "f", "I", "s", "T", "X"],
  longValued: [
    "--block-size", "--cd", "--directory", "--exclude", "--exclude-from", "--file", "--files-from", "--format", "--gid", "--gname", "--include",
    "--mtime", "--newer", "--newer-mtime", "--newer-mtime-than", "--newer-than", "--older", "--older-mtime", "--older-mtime-than", "--older-than",
    "--options", "--passphrase", "--strip-components", "--uid", "--uname", "--use-compress-program",
  ],
  long: [
    "--acls", "--auto-compress", "--b64encode", "--bunzip2", "--bzip", "--bzip2", "--check-links", "--chroot", "--clamp-mtime", "--clear-nochange-fflags",
    "--compress", "--confirmation", "--create", "--dereference", "--disable-copyfile", "--exclude-vcs", "--extract", "--fast-read", "--fflags", "--grzip",
    "--gunzip", "--gzip", "--help", "--hfsCompression", "--ignore-zeros", "--insecure", "--interactive", "--keep-newer-files", "--keep-old-files", "--list",
    "--lrzip", "--lz4", "--lzip", "--lzma", "--lzop", "--mac-metadata", "--modification-time", "--no-acls", "--no-fflags", "--no-mac-metadata",
    "--no-read-sparse", "--no-recursion", "--no-safe-writes", "--no-same-owner", "--no-same-permissions", "--no-xattr", "--no-xattrs", "--nodump",
    "--nopreserveHFSCompression", "--norecurse", "--null", "--numeric-owner", "--one-file-system", "--posix", "--preserve-permissions", "--read-sparse",
    "--safe-writes", "--same-owner", "--same-permissions", "--to-stdout", "--totals", "--unlink", "--unlink-first", "--update", "--uuencode", "--verbose",
    "--version", "--xattrs", "--xz", "--zstd",
  ],
  abbreviate: true,
  oldStyle: true,
};

/** GNU make 4.4. */
const MAKE: OptionTable = {
  valued: ["C", "E", "f", "I", "o", "W"],
  optional: ["j", "l", "O"],
  flags: ["b", "B", "d", "e", "h", "i", "k", "L", "m", "n", "p", "q", "r", "R", "s", "S", "t", "v", "w"],
  longValued: ["--directory", "--eval", "--file", "--makefile", "--include-dir", "--old-file", "--assume-old", "--new-file", "--assume-new", "--what-if", "--jobserver-style"],
  longOptional: ["--debug", "--jobs", "--load-average", "--max-load", "--output-sync", "--shuffle"],
  long: [
    "--always-make", "--environment-overrides", "--help", "--ignore-errors", "--keep-going", "--check-symlink-times", "--just-print", "--dry-run",
    "--recon", "--print-data-base", "--question", "--no-builtin-rules", "--no-builtin-variables", "--silent", "--quiet", "--no-silent", "--stop",
    "--no-keep-going", "--touch", "--trace", "--version", "--print-directory", "--no-print-directory", "--warn-undefined-variables",
  ],
  abbreviate: true,
};

/** GNU cp 9. */
const CP: OptionTable = {
  valued: ["S", "t"],
  longValued: ["--sparse", "--suffix", "--target-directory", "--no-preserve"],
  longOptional: ["--backup", "--reflink", "--preserve", "--update", "--context"],
  long: [
    "--archive", "--attributes-only", "--copy-contents", "--debug", "--force", "--interactive", "--link", "--dereference", "--no-clobber",
    "--no-dereference", "--parents", "--recursive", "--remove-destination", "--strip-trailing-slashes", "--symbolic-link", "--no-target-directory",
    "--verbose", "--keep-directory-symlink", "--one-file-system", "--help", "--version",
  ],
  abbreviate: true,
};

/** rsync 3.4 (popt: long options are exact). */
const RSYNC: OptionTable = {
  valued: ["B", "e", "f", "M", "T", "@"],
  longValued: [
    "--info", "--debug", "--stderr", "--backup-dir", "--suffix", "--chmod", "--checksum-choice", "--cc", "--block-size", "--rsh", "--rsync-path",
    "--max-delete", "--max-size", "--min-size", "--max-alloc", "--partial-dir", "--usermap", "--groupmap", "--chown", "--timeout", "--contimeout",
    "--modify-window", "--temp-dir", "--compare-dest", "--copy-dest", "--link-dest", "--compress-choice", "--zc", "--compress-level", "--zl",
    "--compress-threads", "--zt", "--skip-compress", "--filter", "--exclude", "--exclude-from", "--include", "--include-from", "--files-from",
    "--copy-as", "--address", "--port", "--sockopts", "--outbuf", "--remote-option", "--out-format", "--log-file", "--log-file-format",
    "--password-file", "--early-input", "--bwlimit", "--stop-after", "--stop-at", "--write-batch", "--only-write-batch", "--read-batch",
    "--protocol", "--iconv", "--checksum-seed",
  ],
  abbreviate: false,
};

/** tree 2. */
const TREE: OptionTable = {
  valued: ["L", "P", "I", "o", "H", "T"],
  longValued: ["--filelimit", "--timefmt", "--sort", "--charset", "--fromfile", "--infofile", "--hintro", "--houtro", "--gitfile"],
  abbreviate: false,
};

/** Programs whose only options that matter here move them to a folder (src/shell/walk.ts workingDirs). */
const NPM: OptionTable = { valued: ["C"], longValued: ["--prefix"], abbreviate: true };
const PNPM: OptionTable = { valued: ["C"], longValued: ["--dir"], abbreviate: true };
const YARN: OptionTable = { valued: [], longValued: ["--cwd"], abbreviate: true };
const GO: OptionTable = { valued: ["C"], longValued: [], abbreviate: false };

const TABLES: Record<string, OptionTable> = {
  zip: ZIP,
  tar: GNU_TAR,
  gtar: GNU_TAR,
  bsdtar: BSDTAR,
  make: MAKE,
  gmake: MAKE,
  cp: CP,
  rsync: RSYNC,
  tree: TREE,
  npm: NPM,
  pnpm: PNPM,
  yarn: YARN,
  go: GO,
};

/** A program's name as a command word gives it: its base name, `.exe` dropped, any case. */
export const programName = (word: string) => path.basename(word).replace(/\.exe$/i, "").toLowerCase();

/** The option table for a program, by its command word; undefined when Orchid has none. */
export function optionTable(program: string): OptionTable | undefined {
  const name = programName(program);
  return Object.hasOwn(TABLES, name) ? TABLES[name] : undefined;
}

/**
 * tar's arguments with an old-style first word expanded (#226 round 7): `chf o.tar in` is
 * `-c -h -f o.tar in`, and `cfC o.tar d x` is `-c -f o.tar -C d x`: each letter an option, the
 * ones that take a value taking the words after the bundle in order. Any other arguments, and those
 * of a program without old style, are returned as they are.
 */
export function normalizeArgs(table: OptionTable | undefined, args: readonly string[]): string[] {
  const first = args[0];
  if (!table?.oldStyle || first === undefined || !/^[A-Za-z]+$/.test(first)) return [...args];
  const out: string[] = [];
  let next = 1;
  for (const c of first) {
    out.push(`-${c}`);
    if (table.valued.includes(c) && next < args.length) out.push(args[next++]!);
  }
  return [...out, ...args.slice(next)];
}

/** The long options a given name may be: itself when exact, else each it abbreviates (when the program abbreviates). */
function longCandidates(given: string, table: OptionTable): string[] {
  const all = [...table.longValued, ...(table.longOptional ?? []), ...(table.long ?? [])];
  if (all.includes(given)) return [given];
  if (!table.abbreviate || given.length < 3) return [];
  return all.filter((l) => l.startsWith(given));
}

/**
 * A program's options as it reads them, by its table: each option with every name it may be and
 * its value, and the operands. GNU-style: options after operands count too (zip, tar and GNU tools
 * permute), up to `--`. Undefined when the program has no table.
 */
export function readOptions(program: string, rawArgs: readonly string[]): { options: ReadOption[]; operands: string[] } | undefined {
  const table = optionTable(program);
  if (!table) return undefined;
  const args = normalizeArgs(table, rawArgs);
  const options: ReadOption[] = [];
  const operands: string[] = [];
  // Once an option could not be placed, nothing after it is sure: it may have taken a value.
  let doubt = false;
  const shortKnown = (o: string) => table.valued.includes(o) || (table.optional ?? []).includes(o) || (table.list ?? []).includes(o) || (table.flags ? table.flags.includes(o) : true);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const given = eq < 0 ? a : a.slice(0, eq);
      const could = longCandidates(given, table);
      if (!could.length) {
        doubt = true;
        options.push({ could: [given], sure: false });
        continue;
      }
      const sure = !doubt && could.length === 1;
      if (could.length > 1) doubt = true;
      const takes = could.some((c) => table.longValued.includes(c));
      const list = could.some((c) => c === "--include" || c === "--exclude") && table === ZIP;
      const value = eq >= 0 ? a.slice(eq + 1) : takes ? args[++i] : undefined;
      options.push({ could, ...(value !== undefined ? { value } : {}), sure });
      if (list) doubt = true;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; ) {
        const two = table.twoLetter ? a.slice(j, j + 2) : "";
        const o = two.length === 2 && shortKnown(two) && table.twoLetter ? two : a[j]!;
        j += o.length;
        if (!shortKnown(o)) {
          doubt = true;
          options.push({ could: [`-${o}`], sure: false });
          continue;
        }
        if (table.twoLetter && a[j] === "-") j++;
        if (table.valued.includes(o)) {
          const rest = a.slice(j);
          const value = rest !== "" ? (table.twoLetter && rest.startsWith("=") ? rest.slice(1) : rest) : args[++i];
          options.push({ could: [`-${o}`], ...(value !== undefined ? { value } : {}), sure: !doubt });
          break;
        }
        if ((table.optional ?? []).includes(o)) {
          const rest = a.slice(j);
          options.push({ could: [`-${o}`], ...(rest !== "" ? { value: rest } : {}), sure: !doubt });
          break;
        }
        if ((table.list ?? []).includes(o)) {
          options.push({ could: [`-${o}`], sure: !doubt });
          // zip's list runs to the next option or `@`: where it ends is not sure.
          doubt = true;
          break;
        }
        options.push({ could: [`-${o}`], sure: !doubt });
      }
      continue;
    }
    operands.push(a);
  }
  return { options, operands };
}

/** Whether any of `names` (`-h`, `--dereference`) may be given: a maybe counts (for an option that turns something dangerous on). */
export function mayHave(program: string, args: readonly string[], names: readonly string[]): boolean {
  const read = readOptions(program, args);
  return read !== undefined && read.options.some((o) => o.could.some((c) => names.includes(c)));
}

/** Whether one of `names` is given for sure (for an option that turns something dangerous off, such as zip -y). */
export function surelyHas(program: string, args: readonly string[], names: readonly string[]): boolean {
  const read = readOptions(program, args);
  return read !== undefined && read.options.some((o) => o.sure && o.could.length === 1 && names.includes(o.could[0]!));
}
