import path from "node:path";
import { globEscape, globUnescape, LIT, mayExpand, mayStartWith, unmarked } from "./glob.js";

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
 *
 * Round 8: the programs a configured list may run over whole folders (zip, tar, gtar, bsdtar, cp,
 * rsync, tree) also carry an allowlist (`allowed`): the options Orchid understands and has judged
 * safe, or knows how to judge (the ones that follow links, the ones whose value names a file). An
 * option outside it, or one the reader cannot place, means the command is not auto-allowed
 * (unallowedOption). Listing the dangerous options instead missed each one nobody had listed yet
 * (rsync -F, tree --info, bsdtar -W).
 *
 * Round 9: where a program's grammar is irregular or differs by platform, Orchid refuses the risky
 * forms wholesale instead of modelling them exactly. Refusing an unusual form of tar, zip or tree
 * costs the agent a retry; letting one through may cost a credential.
 * - `tar` is GNU tar on most Linux systems and bsdtar (libarchive) on macOS, Windows and some others,
 *   and Orchid cannot see which one runs. So `tar` is read by both tables (TAR_READINGS): an option
 *   is allowed only when both readings allow it, and a link-follow or a list of names counts when
 *   either reading finds it. `gtar` is read as GNU tar and `bsdtar` as bsdtar.
 * - tree takes a valued letter's value from the next word and keeps reading the bundle (`-Il x`
 *   is -I x and -l). A bundle with letters after a valued one is refused, except `-L<digits>`.
 *
 * Round 10: where an option may stand differs by platform too. bsdtar stops reading options at the
 * first operand (`bsdtar -cf o.tar src -X @a.md` reads the archive `@a.md`); GNU cp and rsync (popt)
 * stop there under POSIXLY_CORRECT, as BSD cp and macOS's openrsync always do; GNU tar, zip and tree
 * read an option wherever it stands. So each table says whether its program may stop (`positions`),
 * and one that may is read both ways (readings). tar's old-style first word must be
 * letters only (`czfh:o.tgz` is refused), and any word that starts with `@` in a tar or bsdtar
 * command is an archive bsdtar reads (namesFromList).
 *
 * THE RULE FOR EVERY ALLOWLIST: an option that makes the program start another program whose name or
 * command line it takes from its arguments, a file, an environment variable or a shell is never
 * allowed (zip -T/--test runs `unzip -tqq` through the shell with the archive's name in it, and
 * -TT/--unzip-command names the program; tar -I/--use-compress-program, --to-command,
 * --checkpoint-action, --info-script, --rsh-command, --rmt-command; bsdtar --use-compress-program;
 * rsync -e/--rsh, --rsync-path, and a remote `host:path` (it starts ssh); GNU tar -f `host:file`
 * (it starts rsh)). Each allowlist below was audited against it (round 9). The one kept exception is
 * the fixed compressor tar starts for its compression options (GNU tar -z, -j, -J, -Z, -a by the
 * archive's suffix, --gzip, --bzip2, --xz, --lzip, --lzma, --lzop, --zstd, --compress; bsdtar
 * likewise and -y, --lz4, where libarchive was built without that library), by name on the agent's
 * PATH, with arguments it chooses itself: `tar czf` is tar's common use. The PATH is not wholly
 * Orchid's: it starts sessions with one that has no relative or empty entries
 * (src/supervisor/supervisor.ts sessionPath), and a command that changes PATH is refused
 * (src/authority/bash.ts), but Claude Code runs commands in a snapshot of the owner's shell, which
 * re-exports the PATH their startup files build; one that adds `.` or `./node_modules/.bin` lets
 * a file an agent wrote run as the compressor. `orchid doctor` warns about it (src/setup/doctor.ts
 * agentPathCheck); the OS sandbox is what bounds such a program.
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
  /**
   * The valued options whose value names a file or folder (round 29), as `-f` and `--file`: every table
   * says, an empty list when none does. Their values are judged as paths (permissions.ts), and under a
   * runner run from each found file's folder no valued option is allowed (readonly.ts flagOnlyWord).
   */
  files: readonly string[];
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
  /** bsdtar's: `-W name[=value]` is the long option `--name[=value]`. */
  wLong?: boolean;
  /** tree's: a valued letter takes its value from the next word and the bundle goes on (`-Il x` is `-I x -l`). Such a bundle is not placed: only `-L<digits>` is. */
  valueNextWord?: boolean;
  /** The options that make it follow the links it finds (tar -h, bsdtar -L). */
  follows?: string[];
  /**
   * Options that set ONE thing several ways (round 21, #226): ln -L/-P, cp -L/-P/-H/-d/-a. When more
   * than one is given, which wins is the table's to say, never a reader's: a reader that asked whether
   * -L is there read `ln -LP` (the link itself) as `ln -L` (the file it leads to). Read through
   * settingValues; test/shell/option-settings.test.ts runs every order of every two on disk.
   */
  settings?: Record<string, Setting>;
  /** The options that make it read the names of what it reads from a list (tar -T). */
  namesFrom?: string[];
  /** bsdtar's: any archive it reads (x, t, r, u modes; an `@archive` operand) may be an mtree spec naming files to read. */
  readsArchives?: boolean;
  /**
   * Where it stops reading options (round 10): absent, it reads an option wherever it stands, up to
   * `--` (GNU tar, zip, tree); `both`, it may stop at the first operand, every later word an operand,
   * so it is read both ways: by platform or POSIXLY_CORRECT (GNU and BSD cp, rsync and openrsync,
   * make), or always (bsdtar), where reading on as well keeps every refusal the permuting reading
   * makes, since a check may only over-refuse.
   */
  positions?: "both";
  /**
   * The options Orchid has judged for this program, by canonical name (`-r`, `--recursive`; a
   * negated zip option as `-y-`). Absent: the program is not read by an allowlist.
   */
  allowed?: string[];
}

/**
 * One thing a program's options set (round 21): the value each option sets it to, by canonical name,
 * and the value when none is given. The last one given wins (getopt programs that store as they read:
 * GNU and BSD ln, cp, find, rsync's popt), except `over`, a value that wins wherever it stands (rsync -L
 * copies what a link leads to whatever -l or --no-links say).
 */
export interface Setting {
  by: Record<string, string>;
  none: string;
  over?: string;
}

/** One option as read: every name it may be (one when sure), and its value. */
export interface ReadOption {
  /** The canonical names it may be: `-x` or `--long-name`. */
  could: string[];
  value?: string;
  /** The value's glob source (round 13): what bash may still rewrite in it, for a check that judges it as a path. */
  valueSource?: string;
  /** Read for sure: its name is one, and nothing before it was in doubt. */
  sure: boolean;
  /** zip's trailing `-` (`-y-`): the option is turned off. */
  negated?: boolean;
  /**
   * A word bash may rewrite into any option (round 11): `*`, `?x`, `{-h,a}`, `$X`, or `-*` (a file
   * named `-L` matches). `could` holds the word as written; every check counts it as maybe any option.
   */
  expands?: boolean;
}

/**
 * A word as the option reader takes it (round 11): its text after quote removal, and its glob source
 * (src/shell/glob.ts), which says what bash may still rewrite. A plain string is read as a source
 * with nothing quoted, so a quoted `*` counts as a glob there: callers that have the source pass it.
 */
export type OptionWord = string | { text: string; source: string };

interface Item {
  text: string;
  source: string;
}

/** A word's text as the program gets it when bash leaves it as written. */
export const optionText = (w: OptionWord) => (typeof w === "string" ? w : w.text);

const item = (w: OptionWord): Item => (typeof w === "string" ? { text: w, source: w } : w);
/** Letters only, nothing bash rewrites: the option reader's own words (an old-style bundle's options). */
const plainItem = (text: string): Item => ({ text, source: text });

/** A word as written with nothing in it for bash to rewrite (each such letter escaped): for a reader handed words already expanded. */
export const literalWord = (text: string): OptionWord => ({ text, source: globEscape(text) });

const ZIP_FLAGS = [
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "A", "c", "d", "db", "dc", "dd", "dg", "du", "dv", "D", "DF", "e", "F", "FF", "FI", "FS", "f",
  "fd", "fz", "g", "h", "H", "?", "h2", "j", "J", "k", "l", "ll", "la", "li", "L", "m", "mm", "MM", "nw", "o", "p", "q", "r", "R", "RE", "sp", "sv",
  "sb", "sc", "sd", "sf", "so", "su", "sU", "T", "u", "U", "v", "ws", "X", "y", "z", "@",
];

/** Info-ZIP 3.0, as `zip -so` lists them. */
const ZIP: OptionTable = {
  files: ["-b", "--temp-path", "-lf", "--logfile-path", "-O", "--output-file"],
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
  namesFrom: ["-@", "--names-stdin"],
  // Not: -m/--move (deletes what it stores), -T/--test and -TT/--unzip-command (run a command
  // through the shell, the archive's name in it: round 9), -@/--names-stdin
  // (names from a list), -f/--freshen, -u/--update and -FS/--filesync (re-read the files the archive
  // names, a list Orchid does not see), -U/--copy-entries, -DF, -FI/--fifo (reads pipes),
  // -UN/--unicode, any negation.
  allowed: [
    ..."0123456789".split("").map((n) => `-${n}`), "-A", "-b", "-c", "-d", "-D", "-db", "-dc", "-dd", "-dg", "-ds", "-du", "-dv", "-e", "-F", "-FF",
    "-fd", "-fz", "-g", "-h", "-h2", "-?", "-i", "-j", "-J", "-k", "-l", "-ll", "-L", "-la", "-lf", "-li", "-MM", "-n", "-nw", "-o", "-O", "-p", "-P", "-q", "-r",
    "-R", "-RE", "-s", "-sb", "-sc", "-sd", "-sf", "-so", "-sp", "-su", "-sU", "-sv", "-t", "-tt", "-v", "-ws", "-x", "-X", "-y", "-z", "-Z",
    "--store", ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `--compress-${n}`), "--adjust-sfx", "--entry-comments", "--delete", "--display-bytes",
    "--display-counts", "--display-dots", "--display-globaldots", "--display-usize", "--display-volume", "--no-dir-entries", "--encrypt", "--fix", "--fixfix",
    "--force-descriptors", "--force-zip64", "--grow", "--help", "--more-help", "--junk-paths", "--DOS-names", "--to-crlf",
    "--from-crlf", "--log-append", "--log-info", "--license", "--must-match", "--no-wild", "--latest-time", "--paths", "--quiet", "--recurse-paths",
    "--recurse-patterns", "--regex", "--split-pause", "--split-verbose", "--split-bell", "--show-command", "--show-debug", "--show-files", "--show-options",
    "--show-unicode", "--show-just-unicode", "--verbose", "--version", "--wild-stop-dirs", "--strip-extra", "--symlinks",
    "--archive-comment", "--temp-path", "--dot-size", "--logfile-path", "--suffixes", "--output-file", "--password", "--split-size", "--from-date",
    "--before-date", "--compression-method", "--include", "--exclude",
  ],
};

const GNU_TAR_LONG_VALUED = [
  "--add-file", "--after-date", "--blocking-factor", "--checkpoint-action", "--directory", "--exclude", "--exclude-from", "--exclude-ignore",
  "--exclude-ignore-recursive", "--exclude-tag", "--exclude-tag-all", "--exclude-tag-under", "--file", "--files-from", "--format", "--group",
  "--group-map", "--hole-detection", "--index-file", "--info-script", "--new-volume-script", "--label", "--level", "--listed-incremental", "--mode",
  "--newer", "--newer-mtime", "--no-quote-chars", "--owner", "--owner-map", "--pax-option", "--quote-chars", "--quoting-style",
  "--record-size", "--rmt-command", "--rsh-command", "--sort", "--sparse-version", "--starting-file", "--strip-components", "--tape-length",
  "--to-command", "--transform", "--use-compress-program", "--volno-file", "--warning", "--xattrs-exclude", "--xattrs-include", "--xform",
  "--mtime", "--suffix",
];

/**
 * The GNU tar options Orchid has judged. Not: -I/--use-compress-program, --to-command,
 * --checkpoint-action, -F/--info-script/--new-volume-script, --rsh-command, --rmt-command (each runs
 * a command); -P/--absolute-names (writes anywhere on extract); --remove-files, --unlink-first,
 * --recursive-unlink, --overwrite (delete); -T/--files-from (names from a list); --exclude-ignore*,
 * --exclude-vcs-ignores, --exclude-caches*, --exclude-tag* (read or test a named file in every
 * folder); -M, -L, -g, -G, --index-file, --volno-file, --pax-option.
 */
const GNU_TAR_ALLOWED = [
  "-c", "-t", "-x", "-r", "-u", "-f", "-C", "-v", "-z", "-j", "-J", "-Z", "-a", "-h", "-p", "-k", "-m", "-O", "-S", "-W", "-X", "-N", "-b", "-B", "-i",
  "-l", "-o", "-s", "-w", "-H", "-V", "-K",
  "--create", "--list", "--extract", "--get", "--append", "--update", "--delete", "--file", "--directory", "--verbose", "--gzip", "--gunzip", "--ungzip",
  "--bzip2", "--xz", "--lzip", "--lzma", "--lzop", "--zstd", "--compress", "--uncompress", "--auto-compress", "--no-auto-compress", "--dereference",
  "--hard-dereference", "--preserve-permissions", "--same-permissions", "--no-same-permissions", "--same-owner", "--no-same-owner", "--numeric-owner",
  "--keep-old-files", "--keep-newer-files", "--skip-old-files", "--touch", "--to-stdout", "--sparse", "--sparse-version", "--verify", "--exclude",
  "--exclude-from", "--exclude-backups", "--exclude-vcs", "--anchored", "--no-anchored", "--ignore-case", "--no-ignore-case", "--wildcards",
  "--no-wildcards", "--wildcards-match-slash", "--no-wildcards-match-slash", "--newer", "--after-date", "--newer-mtime", "--blocking-factor",
  "--record-size", "--read-full-records", "--ignore-zeros", "--format", "--label", "--owner", "--group", "--owner-map", "--group-map", "--mode",
  "--mtime", "--clamp-mtime", "--sort", "--totals", "--one-file-system", "--no-recursion", "--recursion", "--transform", "--xform",
  "--strip-components", "--show-transformed-names", "--show-stored-names", "--show-omitted-dirs", "--full-time", "--utc", "--quoting-style",
  "--quote-chars", "--no-quote-chars", "--force-local", "--posix", "--old-archive", "--portability", "--check-links", "--acls", "--no-acls", "--xattrs",
  "--no-xattrs", "--xattrs-include", "--xattrs-exclude", "--selinux", "--no-selinux", "--warning", "--interactive", "--confirmation",
  "--delay-directory-restore", "--no-delay-directory-restore", "--no-overwrite-dir", "--keep-directory-symlink", "--one-top-level", "--backup",
  "--suffix", "--occurrence", "--starting-file", "--preserve-order", "--same-order", "--null", "--no-null", "--unquote", "--no-unquote",
  "--verbatim-files-from", "--no-verbatim-files-from", "--help", "--usage", "--version", "--show-defaults", "--hole-detection", "--check-device",
  "--no-check-device", "--seek", "--no-seek", "--block-number", "--checkpoint", "--ignore-failed-read", "--restrict", "--add-file", "--atime-preserve",
  "--test-label",
];

/** GNU tar 1.35, as `tar --help` lists them. */
const GNU_TAR: OptionTable = {
  files: ["-C", "-f", "-F", "-g", "-N", "-T", "-X", "--directory", "--file", "--info-script", "--new-volume-script", "--listed-incremental", "--files-from", "--exclude-from", "--index-file", "--newer", "--after-date", "--newer-mtime", "--group-map", "--owner-map", "--add-file", "--exclude-ignore", "--exclude-ignore-recursive", "--volno-file"],
  valued: ["b", "C", "f", "F", "g", "H", "I", "K", "L", "N", "T", "V", "X"],
  longValued: GNU_TAR_LONG_VALUED,
  longOptional: ["--atime-preserve", "--backup", "--checkpoint", "--occurrence", "--one-top-level", "--totals"],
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
  follows: ["-h", "--dereference"],
  settings: { links: { by: { "-h": "follow", "--dereference": "follow" }, none: "store" } },
  namesFrom: ["-T", "--files-from"],
  allowed: GNU_TAR_ALLOWED,
};

/** libarchive's bsdtar 3.8, as bsdtar(1) lists them (it takes any prefix that fits one long option). */
const BSDTAR: OptionTable = {
  files: ["-C", "-f", "-I", "-T", "-X", "--cd", "--directory", "--exclude-from", "--file", "--files-from", "--newer-mtime-than", "--newer-than", "--older-mtime-than", "--older-than"],
  valued: ["b", "C", "f", "I", "s", "T", "W", "X"],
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
  wLong: true,
  follows: ["-L", "-h", "--dereference"],
  // -H follows only the links named on the command line.
  settings: { links: { by: { "-L": "follow", "-h": "follow", "--dereference": "follow", "-H": "named" }, none: "store" } },
  namesFrom: ["-T", "-I", "--files-from"],
  readsArchives: true,
  // libarchive's bsdtar stops at the first operand (`bsdtar -cf o.tar src -X @a.md` reads `@a.md`).
  positions: "both",
  // Not: --use-compress-program, --options, --passphrase (opaque or run a command); -P/--insecure,
  // --chroot (write anywhere on extract); -T/-I/--files-from (names from a list); --lrzip, --grzip.
  allowed: [
    "-c", "-t", "-x", "-r", "-u", "-f", "-C", "-v", "-z", "-j", "-J", "-Z", "-y", "-a", "-L", "-h", "-H", "-p", "-k", "-m", "-n", "-O", "-q", "-S", "-w",
    "-X", "-s", "-b", "-o", "-U",
    "--create", "--list", "--extract", "--append", "--update", "--file", "--cd", "--directory", "--verbose", "--gzip", "--gunzip", "--bzip2", "--bunzip2",
    "--bzip", "--xz", "--lzma", "--lzip", "--lzop", "--lz4", "--zstd", "--compress", "--auto-compress", "--dereference", "--exclude", "--include",
    "--exclude-from", "--exclude-vcs", "--format", "--gid", "--gname", "--uid", "--uname", "--numeric-owner", "--keep-newer-files", "--keep-old-files",
    "--mtime", "--clamp-mtime", "--newer", "--newer-mtime", "--newer-than", "--newer-mtime-than", "--older", "--older-mtime", "--older-than",
    "--older-mtime-than", "--no-recursion", "--norecurse", "--null", "--one-file-system", "--preserve-permissions", "--same-permissions",
    "--no-same-permissions", "--same-owner", "--no-same-owner", "--strip-components", "--to-stdout", "--totals", "--unlink", "--unlink-first",
    "--version", "--help", "--acls", "--no-acls", "--xattrs", "--no-xattrs", "--no-xattr", "--fflags", "--no-fflags", "--mac-metadata",
    "--no-mac-metadata", "--read-sparse", "--no-read-sparse", "--safe-writes", "--no-safe-writes", "--check-links", "--fast-read", "--ignore-zeros",
    "--interactive", "--confirmation", "--b64encode", "--uuencode", "--modification-time", "--posix", "--block-size", "--nodump", "--disable-copyfile",
  ],
};

/** GNU make 4.4. */
const MAKE: OptionTable = {
  files: ["-C", "-f", "-I", "-o", "-W", "--directory", "--file", "--makefile", "--include-dir", "--old-file", "--assume-old", "--new-file", "--assume-new", "--what-if"],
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
  positions: "both",
};

/**
 * GNU cp 9, and BSD cp (macOS, FreeBSD) for -r: Apple's and FreeBSD's cp read `-r` as `-RL`, which
 * follows every link (round 10); `-R`, `-a` (`-RpP` there, `-dR --preserve=all` in GNU) and `-RP`
 * copy a link as a link in both.
 */
const CP: OptionTable = {
  files: ["-t", "--target-directory"],
  valued: ["S", "t"],
  longValued: ["--sparse", "--suffix", "--target-directory", "--no-preserve"],
  longOptional: ["--backup", "--reflink", "--preserve", "--update", "--context"],
  long: [
    "--archive", "--attributes-only", "--copy-contents", "--debug", "--force", "--interactive", "--link", "--dereference", "--no-clobber",
    "--no-dereference", "--parents", "--recursive", "--remove-destination", "--strip-trailing-slashes", "--symbolic-link", "--no-target-directory",
    "--verbose", "--keep-directory-symlink", "--one-file-system", "--help", "--version",
  ],
  abbreviate: true,
  positions: "both",
  follows: ["-L", "--dereference", "-r"],
  // "default": a link named is followed, unless it copies folders (-R: GNU and BSD copy links in them as links).
  settings: {
    links: {
      by: { "-L": "follow", "--dereference": "follow", "-H": "named", "-P": "never", "--no-dereference": "never", "-d": "never", "-a": "never", "--archive": "never" },
      none: "default",
    },
  },
  // Not: --copy-contents (reads devices and pipes as files), -Z/--context.
  allowed: [
    "-a", "-b", "-d", "-f", "-H", "-i", "-l", "-L", "-n", "-P", "-p", "-R", "-r", "-s", "-S", "-t", "-T", "-u", "-v", "-x",
    "--archive", "--attributes-only", "--backup", "--debug", "--force", "--interactive", "--link", "--dereference", "--no-clobber", "--no-dereference",
    "--preserve", "--no-preserve", "--parents", "--recursive", "--reflink", "--remove-destination", "--sparse", "--strip-trailing-slashes", "--suffix",
    "--symbolic-link", "--target-directory", "--no-target-directory", "--update", "--verbose", "--keep-directory-symlink", "--one-file-system", "--help",
    "--version",
  ],
};

/**
 * GNU mv, ln and install 9 (round 13): read so the write check (src/authority/bash.ts) finds the
 * folder they write into (`-t dir`, `-tdir`, `--target=dir`) and the files that land there. No
 * allowlist: which of their options Orchid allows is the permission lists' business.
 */
const MV: OptionTable = {
  files: ["-t", "--target-directory"],
  valued: ["S", "t"],
  longValued: ["--suffix", "--target-directory"],
  longOptional: ["--backup", "--update", "--context"],
  long: ["--debug", "--exchange", "--force", "--interactive", "--no-clobber", "--no-copy", "--no-target-directory", "--strip-trailing-slashes", "--verbose", "--help", "--version"],
  abbreviate: true,
  positions: "both",
};
const LN: OptionTable = {
  files: ["-t", "--target-directory"],
  valued: ["S", "t"],
  longValued: ["--suffix", "--target-directory"],
  longOptional: ["--backup"],
  long: ["--directory", "--force", "--interactive", "--logical", "--no-dereference", "--no-target-directory", "--physical", "--relative", "--symbolic", "--verbose", "--help", "--version"],
  abbreviate: true,
  positions: "both",
  // A hard link to a symbolic link: the link itself (-P, GNU's and BSD's default) or the file it leads to (-L).
  settings: { links: { by: { "-L": "follow", "--logical": "follow", "-P": "physical", "--physical": "physical" }, none: "physical" } },
};
const INSTALL: OptionTable = {
  files: ["-t", "--target-directory", "--strip-program"],
  valued: ["g", "m", "o", "S", "t"],
  longValued: ["--group", "--mode", "--owner", "--suffix", "--target-directory", "--strip-program"],
  longOptional: ["--backup", "--context"],
  long: ["--compare", "--directory", "--debug", "--preserve-timestamps", "--preserve-context", "--strip", "--no-target-directory", "--verbose", "--help", "--version"],
  abbreviate: true,
  positions: "both",
};

/**
 * sed (round 13), for the files it writes (src/authority/bash.ts sedWrites): GNU sed 4.9, whose -i
 * takes its suffix only attached (`-i.bak`; `-in` is -i with suffix `n`), and BSD sed (macOS,
 * FreeBSD), whose -i and -I take the next word when none is attached (`-i ''`) and which stops at the
 * first operand. Orchid cannot see which one runs, so `sed` is read both ways (SED_READINGS).
 */
const GNU_SED: OptionTable = {
  files: ["-f", "--file"],
  valued: ["e", "f", "l"],
  optional: ["i"],
  flags: ["n", "E", "r", "s", "u", "z", "b"],
  longValued: ["--expression", "--file", "--line-length"],
  longOptional: ["--in-place"],
  long: ["--quiet", "--silent", "--debug", "--follow-symlinks", "--posix", "--regexp-extended", "--separate", "--sandbox", "--unbuffered", "--null-data", "--zero-terminated", "--binary", "--help", "--version"],
  abbreviate: true,
};
const BSD_SED: OptionTable = {
  files: ["-f"],
  valued: ["e", "f", "i", "I"],
  flags: ["E", "a", "l", "n", "r", "s", "u", "z"],
  longValued: [],
  abbreviate: false,
  positions: "both",
};

/**
 * The rsync flags (no value) Orchid has judged; `--no-<name>` of each is judged too. Not: -e/--rsh,
 * --rsync-path (run a command); -F, -C/--cvs-exclude (read a named file in every folder);
 * --files-from (names from a list); --remove-source-files (deletes); --compare-dest, --copy-dest,
 * --link-dest (read another folder whole); --read-batch, --write-batch, --only-write-batch,
 * --early-input, --password-file, --copy-devices, --write-devices, and the daemon and network options.
 */
const RSYNC_FLAGS = [
  "--verbose", "--quiet", "--no-motd", "--checksum", "--archive", "--recursive", "--relative", "--no-implied-dirs", "--backup", "--update", "--inplace",
  "--append", "--append-verify", "--dirs", "--mkpath", "--links", "--copy-links", "--copy-unsafe-links", "--safe-links", "--munge-links",
  "--copy-dirlinks", "--keep-dirlinks", "--hard-links", "--perms", "--executability", "--acls", "--xattrs", "--owner", "--group", "--devices",
  "--specials", "--times", "--atimes", "--open-noatime", "--crtimes", "--omit-dir-times", "--omit-link-times", "--super", "--fake-super", "--sparse",
  "--preallocate", "--dry-run", "--whole-file", "--one-file-system", "--existing", "--ignore-non-existing", "--ignore-existing", "--delete",
  "--delete-before", "--delete-during", "--delete-delay", "--delete-after", "--delete-excluded", "--ignore-missing-args", "--delete-missing-args",
  "--ignore-errors", "--force", "--partial", "--delay-updates", "--prune-empty-dirs", "--numeric-ids", "--ignore-times", "--size-only", "--fuzzy",
  "--compress", "--from0", "--old-args", "--secluded-args", "--protect-args", "--stats", "--8-bit-output", "--human-readable", "--progress",
  "--itemize-changes", "--list-only", "--fsync", "--help", "--version",
];
const RSYNC_VALUED = [
  "--info", "--debug", "--stderr", "--backup-dir", "--suffix", "--chmod", "--checksum-choice", "--cc", "--block-size", "--rsh", "--rsync-path",
  "--max-delete", "--max-size", "--min-size", "--max-alloc", "--partial-dir", "--usermap", "--groupmap", "--chown", "--timeout", "--contimeout",
  "--modify-window", "--temp-dir", "--compare-dest", "--copy-dest", "--link-dest", "--compress-choice", "--zc", "--compress-level", "--zl",
  "--compress-threads", "--zt", "--skip-compress", "--filter", "--exclude", "--exclude-from", "--include", "--include-from", "--files-from",
  "--copy-as", "--address", "--port", "--sockopts", "--outbuf", "--remote-option", "--out-format", "--log-file", "--log-file-format",
  "--password-file", "--early-input", "--bwlimit", "--stop-after", "--stop-at", "--write-batch", "--only-write-batch", "--read-batch",
  "--protocol", "--iconv", "--checksum-seed",
];

/**
 * rsync 3.4. Its popt takes long options exactly (`--rel` is an error), but macOS's openrsync reads
 * them with getopt_long, which takes any prefix that fits one (round 14: `--rel` is --relative). So
 * they are read as getopt reads them: an abbreviation is the option it may be, which only over-reads.
 */
/** rsync's valued options that name a file or folder (round 29): where it writes, what it reads lists or rules from. */
const RSYNC_FILES = ["-T", "--temp-dir", "--backup-dir", "--partial-dir", "--compare-dest", "--copy-dest", "--link-dest", "--exclude-from", "--include-from", "--files-from", "--log-file", "--password-file", "--early-input", "--write-batch", "--read-batch", "--only-write-batch"];
const RSYNC: OptionTable = {
  files: RSYNC_FILES,
  valued: ["B", "e", "f", "M", "T", "@"],
  longValued: RSYNC_VALUED,
  long: [
    ...RSYNC_FLAGS, ...RSYNC_FLAGS.map((f) => `--no-${f.slice(2)}`), "--remove-source-files", "--cvs-exclude", "--copy-devices", "--write-devices",
    "--blocking-io", "--ipv4", "--ipv6", "--daemon", "--no-detach", "--trust-sender",
  ],
  abbreviate: true,
  positions: "both",
  namesFrom: ["--files-from"],
  // --no-copy-links is no option rsync takes (it stops), so -L can't be turned off.
  settings: {
    links: { by: { "-L": "follow", "--copy-links": "follow", "-l": "keep", "--links": "keep", "-a": "keep", "--archive": "keep", "--no-links": "skip" }, none: "skip", over: "follow" },
  },
  allowed: [
    ..."vqarlLkKHpEXAogDtUNOJSnWxzucbdRihPmys80I".split("").map((c) => `-${c}`), "-f", "-T", "-B", "-@",
    ...RSYNC_FLAGS, ...RSYNC_FLAGS.map((f) => `--no-${f.slice(2)}`),
    "--info", "--debug", "--stderr", "--backup-dir", "--suffix", "--chmod", "--checksum-choice", "--cc", "--block-size", "--max-delete", "--max-size",
    "--min-size", "--max-alloc", "--partial-dir", "--usermap", "--groupmap", "--chown", "--timeout", "--modify-window", "--temp-dir",
    "--compress-choice", "--zc", "--compress-level", "--zl", "--compress-threads", "--zt", "--skip-compress", "--filter", "--exclude", "--exclude-from",
    "--include", "--include-from", "--outbuf", "--out-format", "--log-file", "--log-file-format", "--bwlimit", "--stop-after", "--stop-at", "--iconv",
    "--checksum-seed",
  ],
};

/** tree 2. */
const TREE: OptionTable = {
  files: ["-o", "--infofile", "--gitfile"],
  valued: ["L", "P", "I", "o", "H", "T"],
  longValued: ["--filelimit", "--timefmt", "--sort", "--charset", "--infofile", "--hintro", "--houtro", "--gitfile", "--scheme", "--authority", "--compress"],
  long: [
    "--gitignore", "--matchdirs", "--metafirst", "--ignore-case", "--nolinks", "--inodes", "--device", "--dirsfirst", "--filesfirst", "--si", "--du",
    "--prune", "--fromfile", "--fromtabfile", "--fflinks", "--info", "--noreport", "--hyperlink", "--opt-toggle", "--condense", "--version", "--help",
    "--acl", "--selinux",
  ],
  abbreviate: false,
  valueNextWord: true,
  follows: ["-l"],
  namesFrom: ["--fromfile", "--fromtabfile"],
  // Not: -R (writes a page in every folder), --gitignore and --info (read a named file in every
  // folder), --fromfile/--fromtabfile/--fflinks (names from a list), --opt-toggle (turns options off).
  allowed: [
    ..."adlfxLPIoqNQpugshDFvtcUriASnCXJHT".split("").map((c) => `-${c}`),
    "--filelimit", "--timefmt", "--sort", "--charset", "--infofile", "--hintro", "--houtro", "--gitfile", "--scheme", "--authority", "--compress",
    "--matchdirs", "--metafirst", "--ignore-case", "--nolinks", "--inodes", "--device", "--dirsfirst", "--filesfirst", "--si", "--du", "--prune",
    "--noreport", "--hyperlink", "--condense", "--version", "--help", "--acl", "--selinux",
  ],
};

/** Programs whose only options that matter here move them to a folder (src/shell/walk.ts workingDirs). */
const NPM: OptionTable = { valued: ["C"], longValued: ["--prefix"], files: ["-C", "--prefix"], abbreviate: true };
const PNPM: OptionTable = { valued: ["C"], longValued: ["--dir"], files: ["-C", "--dir"], abbreviate: true };
const YARN: OptionTable = { valued: [], longValued: ["--cwd"], files: ["--cwd"], abbreviate: true };
const GO: OptionTable = { valued: ["C"], longValued: [], files: ["-C"], abbreviate: false };

const TABLES: Record<string, OptionTable> = {
  zip: ZIP,
  tar: GNU_TAR,
  gtar: GNU_TAR,
  bsdtar: BSDTAR,
  make: MAKE,
  gmake: MAKE,
  cp: CP,
  mv: MV,
  ln: LN,
  install: INSTALL,
  rsync: RSYNC,
  tree: TREE,
  npm: NPM,
  pnpm: PNPM,
  yarn: YARN,
  go: GO,
};

/** A program's name as a command word gives it: its base name, `.exe` dropped, any case. */
export const programName = (word: string) => path.basename(word).replace(/\.exe$/i, "").toLowerCase();

/**
 * The ways a program may read its options, when more than one binary answers to its name (round 9):
 * `tar` is GNU tar or bsdtar, and Orchid cannot see which. Every check reads it both ways.
 */
const TAR_READINGS: Record<string, OptionTable[]> = { tar: [GNU_TAR, BSDTAR], sed: [GNU_SED, BSD_SED] };

/** Every program Orchid reads options for (round 27): the callback's tables, for the guard that a runner's command is judged by all of them. */
export const OPTION_PROGRAMS: readonly string[] = [...new Set([...Object.keys(TABLES), ...Object.keys(TAR_READINGS)])];

/** The option table for a program, by its command word; undefined when Orchid has none. For `tar`, GNU tar's (tables gives both). */
export function optionTable(program: string): OptionTable | undefined {
  const name = programName(program);
  return Object.hasOwn(TABLES, name) ? TABLES[name] : undefined;
}

/** Every option table a program may be read by: both of tar's, one for the rest, none when Orchid has none. */
export function optionTables(program: string): OptionTable[] {
  const name = programName(program);
  if (Object.hasOwn(TAR_READINGS, name)) return TAR_READINGS[name]!;
  const table = optionTable(name);
  return table ? [table] : [];
}

/**
 * tar's arguments with an old-style first word expanded (#226 round 7): `chf o.tar in` is
 * `-c -h -f o.tar in`, and `cfC o.tar d x` is `-c -f o.tar -C d x`: each letter an option, the
 * ones that take a value taking the words after the bundle in order. Any other arguments, and those
 * of a program without old style, are returned as they are.
 */
export function normalizeArgs(table: OptionTable | undefined, args: readonly string[]): string[] {
  return normalize(table, args.map(item)).map((a) => a.text);
}

function normalize(table: OptionTable | undefined, args: readonly Item[]): Item[] {
  const first = args[0];
  // The bundle is letters only, and nothing in it is rewritten by bash (mayExpand: a quoted `*` is a letter tar refuses).
  if (!table?.oldStyle || first === undefined || !/^[A-Za-z]+$/.test(first.text) || mayExpand(first.source)) return [...args];
  const out: Item[] = [];
  let next = 1;
  for (const c of first.text) {
    out.push(plainItem(`-${c}`));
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
 * permute), up to `--`. bsdtar's `-W name[=value]` is read as `--name[=value]`, its value the next
 * word when the option takes one and none is attached. Undefined when the program has no table.
 */
export function readOptions(program: string, rawArgs: readonly OptionWord[]): Reading | undefined {
  return readings(program, rawArgs)[0];
}

/** One reading of a command's options, by one table. */
export interface Reading {
  table: OptionTable;
  options: ReadOption[];
  operands: string[];
  /** The operands with their glob sources, in the same order (round 13). */
  operandWords: { text: string; source: string }[];
}

/**
 * A command's options read every way its program may read them: by each table it may be read by
 * (optionTables: two for `tar`), and, for a table that may stop at the first operand (positions),
 * stopping there, every later word an operand, as well as reading on (round 10). None without a table.
 */
export function readings(program: string, rawArgs: readonly OptionWord[]): Reading[] {
  const items = rawArgs.map(item);
  return optionTables(program).flatMap((table) => {
    const stops = table.positions === "both" ? [false, true] : [false];
    return stops.map((stop) => ({ table, ...readBy(table, items, stop) }));
  });
}

/**
 * Whether bash may turn a word that starts with a dash into another option than the one its text
 * spells (round 11): it may when an expansion (mayExpand) comes before what names the option, which
 * for a long option is the `=` (`--exclude=*.o` stays --exclude) and for a short bundle the first
 * letter that takes a value (`-f*` stays -f; `-*` may be `-L`).
 */
function dashMayChange(table: OptionTable, a: Item): boolean {
  const at = unmarked(a.source, "*?[{$`~");
  if (at < 0) return false;
  // The text before the first expansion, as bash leaves it.
  const head = globUnescape(a.source.slice(0, at));
  if (head.startsWith("--")) return !head.includes("=");
  for (let j = 1; j < head.length; j++) {
    const c = head[j]!;
    if (table.valued.includes(c) || (table.optional ?? []).includes(c) || (table.list ?? []).includes(c)) return false;
  }
  return true;
}

/** The rest of a glob source from its text's `from`th character on (an attached value's source). */
function sourceFrom(source: string, from: number): string {
  let t = 0;
  for (let i = 0; i < source.length; i++) {
    if (t === from) return source.slice(i);
    if (source[i] === LIT) i++;
    t++;
  }
  return "";
}

function readBy(table: OptionTable, rawArgs: readonly Item[], stop: boolean): { options: ReadOption[]; operands: string[]; operandWords: Item[] } {
  const options: ReadOption[] = [];
  const operandWords: Item[] = [];
  // Once an option could not be placed, nothing after it is sure: it may have taken a value.
  let doubt = false;
  /** A word bash may rewrite into any option (round 11): maybe any option, and nothing after it is sure. */
  const expanding = (a: Item) => {
    doubt = true;
    options.push({ could: [a.text], sure: false, expands: true });
  };
  // tar's old-style first word is a bundle of letters; anything else there (`czfh:o.tgz`, `*`) is not
  // placed, and is refused (round 10). Its text decides only when bash leaves it as written.
  const first = rawArgs[0];
  const irregular =
    table.oldStyle === true && first !== undefined && first.text !== "" && !mayStartWith(first.source, "-") && (!/^[A-Za-z]+$/.test(first.text) || mayExpand(first.source));
  if (irregular) {
    doubt = true;
    options.push({ could: [first.text], sure: false, ...(mayExpand(first.source) ? { expands: true } : {}) });
  }
  const items = irregular ? rawArgs.slice(1) : normalize(table, rawArgs);
  const args = items.map((a) => a.text);
  let i = 0;
  /** The word valueWord last took, for its source. */
  let taken: Item | undefined;
  /** The next word, taken as a value: one bash may split into more words, some of them options (`-f *`), counts as one too. */
  const valueWord = (): string | undefined => {
    const v = items[++i];
    taken = v;
    if (v !== undefined && mayExpand(v.source) && mayStartWith(v.source, "-")) expanding(v);
    return v?.text;
  };
  const shortKnown = (o: string) => table.valued.includes(o) || (table.optional ?? []).includes(o) || (table.list ?? []).includes(o) || (table.flags ? table.flags.includes(o) : true);
  /** A long option, `--name` or `--name=value`: its value attached, or the next word when it takes one. */
  const readLong = (a: string, word?: Item) => {
    const eq = a.indexOf("=");
    const given = eq < 0 ? a : a.slice(0, eq);
    const could = longCandidates(given, table);
    if (!could.length) {
      doubt = true;
      options.push({ could: [given], sure: false });
      return;
    }
    const sure = !doubt && could.length === 1;
    if (could.length > 1) doubt = true;
    const takes = could.some((c) => table.longValued.includes(c));
    const list = could.some((c) => c === "--include" || c === "--exclude") && table === ZIP;
    const value = eq >= 0 ? a.slice(eq + 1) : takes ? valueWord() : undefined;
    // An attached value's source is the word's own past the `=`; a bsdtar -W value's is its text.
    const valueSource = value === undefined ? undefined : eq >= 0 ? (word ? sourceFrom(word.source, eq + 1) : value) : (taken?.source ?? value);
    options.push({ could, ...(value !== undefined ? { value, valueSource } : {}), sure });
    if (list) doubt = true;
  };
  for (; i < items.length; i++) {
    const a = args[i]!;
    const word = items[i]!;
    // The checks on a word's text below decide only for a word bash leaves as written (round 11):
    // one that may become an option is maybe any option (mayStartWith, dashMayChange).
    if (a.startsWith("-") ? dashMayChange(table, word) : mayStartWith(word.source, "-")) {
      expanding(word);
      operandWords.push(word);
      continue;
    }
    if (a === "--") {
      operandWords.push(...items.slice(i + 1));
      break;
    }
    if (a.startsWith("--") && a.length > 2) {
      readLong(a, word);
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
        if (table.valued.includes(o)) {
          const rest = a.slice(j);
          if (table.valueNextWord && rest !== "" && !(o === "L" && /^\d+$/.test(rest))) {
            // tree: the value is the next word and the letters after it are more options (`-Il x`
            // is -I x and -l). Not placed: the bundle is refused (round 9), and each letter in it
            // counts as maybe given, so a link-follow among them is still seen.
            doubt = true;
            options.push({ could: [a], sure: false });
            for (const c of a.slice(1)) options.push({ could: [`-${c}`], sure: false });
            break;
          }
          const skip = rest !== "" && table.twoLetter === true && rest.startsWith("=") ? 1 : 0;
          const value = rest !== "" ? rest.slice(skip) : valueWord();
          const valueSource = value === undefined ? undefined : rest !== "" ? sourceFrom(word.source, j + skip) : (taken?.source ?? value);
          if (table.wLong && o === "W") {
            if (value === undefined) options.push({ could: ["-W"], sure: false });
            else readLong(`--${value}`);
          } else options.push({ could: [`-${o}`], ...(value !== undefined ? { value, valueSource } : {}), sure: !doubt });
          break;
        }
        if ((table.optional ?? []).includes(o)) {
          const rest = a.slice(j);
          options.push({ could: [`-${o}`], ...(rest !== "" ? { value: rest, valueSource: sourceFrom(word.source, j) } : {}), sure: !doubt });
          break;
        }
        if ((table.list ?? []).includes(o)) {
          options.push({ could: [`-${o}`], sure: !doubt });
          // zip's list runs to the next option or `@`: where it ends is not sure.
          doubt = true;
          break;
        }
        // zip's trailing `-` turns the option off (`-y-`).
        const negated = table.twoLetter === true && a[j] === "-";
        if (negated) j++;
        options.push({ could: [`-${o}`], sure: !doubt, ...(negated ? { negated } : {}) });
      }
      continue;
    }
    if (stop) {
      operandWords.push(...items.slice(i));
      break;
    }
    operandWords.push(word);
  }
  return { options, operands: operandWords.map((w) => w.text), operandWords };
}

/**
 * find's -H, -L and -P (round 21): it has no option table (its operands and expression are read by
 * readonly.ts and writes.ts), so its leading options are read here. The last wins; a bundle (`-LP`,
 * which bfs takes) is its letters in order. -H follows only the links named.
 */
const FIND_LINKS: Setting = { by: { "-L": "follow", "-H": "named", "-P": "physical" }, none: "physical" };

/** find's leading words that take a value (-D debug, bfs's -S strategy, -j threads attached), and those that take none. */
const FIND_VALUED = new Set(["-D", "-S"]);
const FIND_FLAGS = /^-(O\d*|j\d+|E|X|s|x|d)$/;

/** The values find's links setting may have (findSettings), or every one where Orchid can't tell. */
function findSetting(args: readonly OptionWord[]): Set<string> {
  const all = new Set([...Object.values(FIND_LINKS.by), FIND_LINKS.none]);
  const items = args.map(item);
  let value = FIND_LINKS.none;
  let i = 0;
  for (; i < items.length; i++) {
    const w = items[i]!;
    if (mayExpand(w.source)) return all;
    if (/^-[HLP]+$/.test(w.text)) value = FIND_LINKS.by[`-${w.text.at(-1)}`]!;
    else if (FIND_VALUED.has(w.text)) i++;
    else if (!FIND_FLAGS.test(w.text)) break;
  }
  // bfs reads -H, -L and -P in the expression too (`find d -L`): one there may be an option or a value, so Orchid can't tell.
  if (items.slice(i).some((w) => mayExpand(w.source) || /^-[HLP]+$/.test(w.text))) return all;
  return new Set([value]);
}

/**
 * The values a setting of a program's options (OptionTable.settings, round 21) may have, by every
 * reading of its words: one when Orchid is sure, more when the readings differ or it can't tell (a word
 * bash may rewrite into an option, an option not placed for sure, an abbreviation that may be several,
 * a word Orchid made, from xargs' input, which may be any option). Undefined when the program declares
 * no such setting. THE one reading of options that conflict: no reader asks whether one of them is there.
 */
export function settingValues(program: string, args: readonly (OptionWord & { made?: boolean })[] | readonly OptionWord[], name: string): Set<string> | undefined {
  const words = args as readonly OptionWord[];
  const made = words.some((w) => typeof w !== "string" && (w as { made?: boolean }).made === true);
  if (programName(program) === "find" && name === "links") {
    if (!made) return findSetting(words);
    return new Set([...Object.values(FIND_LINKS.by), FIND_LINKS.none]);
  }
  const all = readings(program, words);
  const tables = all.filter((read) => read.table.settings?.[name] !== undefined);
  if (!tables.length) return undefined;
  const out = new Set<string>();
  for (const read of all) {
    const setting = read.table.settings?.[name];
    if (setting === undefined) continue;
    const every = [...Object.values(setting.by), setting.none];
    if (made) {
      every.forEach((v) => out.add(v));
      continue;
    }
    let value = setting.none;
    let over = false;
    for (const o of read.options) {
      const names = o.could.filter((c) => Object.hasOwn(setting.by, c));
      if (o.expands || (names.length && (!o.sure || o.negated || names.length !== o.could.length || new Set(names.map((c) => setting.by[c])).size > 1))) {
        value = "";
        break;
      }
      if (!names.length) continue;
      value = setting.by[names[0]!]!;
      if (value === setting.over) over = true;
    }
    if (value === "") every.forEach((v) => out.add(v));
    else out.add(over ? setting.over! : value);
  }
  return out;
}

/** Every setting declared (round 21), by program and name: for the guard that runs each on disk and the one that keeps readers off its options. */
export function declaredSettings(): { program: string; name: string; setting: Setting }[] {
  const out = [{ program: "find", name: "links", setting: FIND_LINKS }];
  for (const [program, table] of Object.entries(TABLES)) for (const [name, setting] of Object.entries(table.settings ?? {})) out.push({ program, name, setting });
  return out.filter((d, i) => out.findIndex((o) => o.program === d.program && o.setting === d.setting) === i);
}

/** Whether a setting is surely `value` (settingValues): one reading, one answer. */
export function surelySet(program: string, args: readonly OptionWord[], name: string, value: string): boolean {
  const values = settingValues(program, args, name);
  if (values === undefined) throw new Error(`${program} declares no ${name} setting`);
  return values.size === 1 && values.has(value);
}

/** Whether a setting may be `value` (settingValues): a maybe counts. */
export function maySet(program: string, args: readonly OptionWord[], name: string, value: string): boolean {
  const values = settingValues(program, args, name);
  if (values === undefined) throw new Error(`${program} declares no ${name} setting`);
  return values.has(value);
}

/** Whether any of `names` (`-h`, `--dereference`) may be given: a maybe counts (for an option that turns something dangerous on), a word bash may rewrite into any option too. */
export function mayHave(program: string, args: readonly OptionWord[], names: readonly string[]): boolean {
  return readings(program, args).some((read) => read.options.some((o) => o.expands || o.could.some((c) => names.includes(c))));
}

/** Whether a command may follow the links it finds, by any reading's own names for that (OptionTable.follows), or a word bash may rewrite into one. */
export function mayFollowLinks(program: string, args: readonly OptionWord[]): boolean {
  return readings(program, args).some((read) => read.options.some((o) => o.expands || o.could.some((c) => (read.table.follows ?? []).includes(c))));
}

/** The archive-reading modes of bsdtar: in each it reads an archive, which may be an mtree spec. */
const ARCHIVE_READS = ["-x", "-t", "-r", "-u", "--extract", "--list", "--append", "--update"];

/**
 * How a command may read the names of what it reads from a list Orchid does not see, by any reading
 * (round 9): an option in its table's namesFrom (tar -T, zip -@), or, for bsdtar's reading, any archive
 * it reads (an x, t, r or u mode, or an `@archive` operand), since an archive may be an mtree spec
 * whose entries name files to read (`contents=~/.netrc`). The option or word, and which kind of list
 * it is, for the refusal; undefined when none does:
 * - `list`: an option that reads names from a list (tar -T, zip -@, rsync --files-from);
 * - `at`: a word that may start with `@` anywhere in a tar or bsdtar command (round 10), as bash
 *   expands it (round 11: `*`, `?spec`, `[@]spec` and `{@spec,a.md}` may each be `@spec`; mayStartWith).
 *   bsdtar reads one as an archive whenever it stands where bsdtar reads operands, and where that is
 *   depends on the grammar (it stops at the first operand), so every such word counts; `literal` says
 *   whether the word as written starts with `@`, for the refusal's advice;
 * - `archive`: an x, t, r or u mode, where bsdtar reads the archive it is given.
 */
export function namesFromList(program: string, args: readonly OptionWord[]): { what: string; kind: "list" | "at" | "archive"; literal?: boolean } | undefined {
  const all = readings(program, args);
  for (const read of all) {
    const named = read.options.find((o) => o.could.some((c) => (read.table.namesFrom ?? []).includes(c)));
    if (named) return { what: named.could.find((c) => (read.table.namesFrom ?? []).includes(c))!, kind: "list" };
  }
  if (all.some((read) => read.table.readsArchives)) {
    const at = args.map(item).find((w) => mayStartWith(w.source, "@"));
    if (at !== undefined) return { what: at.text, kind: "at", literal: !mayExpand(at.source) };
  }
  for (const read of all) {
    if (!read.table.readsArchives) continue;
    const mode = read.options.find((o) => o.could.some((c) => ARCHIVE_READS.includes(c)));
    if (mode) return { what: mode.could.find((c) => ARCHIVE_READS.includes(c))!, kind: "archive" };
  }
  return undefined;
}

/**
 * Whether one of `names` is given for sure and not turned off (for an option that turns something
 * dangerous off, such as zip -y), and none of `cancels` may be given (zip -k, which stores what
 * links lead to whatever -y says), nor a word bash may rewrite into one.
 */
export function surelyHas(program: string, args: readonly OptionWord[], names: readonly string[], cancels: readonly string[] = []): boolean {
  const all = readings(program, args);
  if (!all.length) return false;
  return all.every((read) => {
    if (read.options.some((o) => o.expands || o.could.some((c) => cancels.includes(c) || (o.negated && names.includes(c))))) return false;
    return read.options.some((o) => o.sure && !o.negated && o.could.length === 1 && names.includes(o.could[0]!));
  });
}

/**
 * The first word of a command that bash may rewrite into an option (ReadOption.expands, round 11):
 * `*`, `?x`, `-*`. Undefined when there is none, or the program has no table.
 */
export function expandingOption(program: string, args: readonly OptionWord[]): string | undefined {
  for (const read of readings(program, args)) {
    const o = read.options.find((x) => x.expands);
    if (o) return o.could[0];
  }
  return undefined;
}

/**
 * The first option of a command that its program's allowlist (OptionTable.allowed) lacks, or that
 * may be one it lacks (an abbreviation that fits one, an option the reader cannot place, a word
 * bash may rewrite into any option), by its canonical name (`-y-` for a negated zip option);
 * undefined when every option is in it, or the program has no allowlist.
 */
export function unallowedOption(program: string, args: readonly OptionWord[]): string | undefined {
  // `tar`: an option is allowed only when both readings allow it.
  for (const read of readings(program, args)) {
    const allowed = read.table.allowed;
    if (!allowed) continue;
    for (const o of read.options) {
      if (o.expands) return o.could[0];
      const bad = o.could.find((c) => !allowed.includes(o.negated ? `${c}-` : c));
      if (bad !== undefined) return o.negated ? `${bad}-` : bad;
    }
  }
  return undefined;
}
