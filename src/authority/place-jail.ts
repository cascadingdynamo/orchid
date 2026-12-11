import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { real as realPath, tryReal } from "./real-path.js";
import path from "node:path";
import { tryProgramPath } from "../fs/program.js";
import { copyRegularFile, readRegularBytes } from "../fs/regular-file.js";
import { LINE_BREAK } from "../text/lines.js";
import { ALTERNATES_FILES, REDIRECT_FILES } from "../git/alternates.js";

/**
 * The OS boundary around the daemon's reads of a repository an agent writes (#537 review).
 *
 * Orchid's checks of a clone's git folder (gitFolderProblem) look before git reads, and the agent
 * owns that folder: between the look and git's read it can add a `commondir`, an alternates file or
 * a link, and git (outside the agent's sandbox) would follow it to a repository the agent cannot
 * read. The agent chooses when: its own commands make the daemon sync. So the checks are defence in
 * depth, and the bound is this:
 *
 * - Where the agents' OS sandbox exists (bubblewrap on Linux, Seatbelt on macOS), every process the
 *   daemon runs that reads the agent's git folder (the upload-pack of each fetch from it, and the
 *   reads of its HEAD and index) runs confined to the agent's own place and the system's folders:
 *   no network, nothing else of the owner's. A redirect the agent plants can only lead to what is in
 *   its own place, which it can read already.
 * - Without one (native Windows; Linux without bubblewrap, where agents run unsandboxed in
 *   restricted mode): git never reads the agent's folder. Orchid copies the plain files git needs
 *   (HEAD, packed-refs, refs/, objects/ less objects/info) into a folder of its own, each opened
 *   without following a link at its name, checks the copy, and fetches from the copy. A folder of
 *   the agent's swapped for a link while it copies can still point the copy at a file of the
 *   owner's; but such an agent runs unsandboxed, as the owner, and reads those files itself.
 */

export type JailKind = "bwrap" | "seatbelt";

/** A jail: the program that confines and its kind. */
export interface Jail {
  kind: JailKind;
  program: string;
}

/** What a jailed process may reach: read-only folders, and folders it writes. Real paths. */
export interface JailDirs {
  ro: string[];
  rw?: string[];
}

let forced: Jail | null | undefined;

/**
 * Tests only: run as if this machine had `jail` (null: none, as on native Windows), or detect
 * again (undefined).
 */
export function forceJail(jail: Jail | null | undefined): void {
  forced = jail;
}

/** The jail this machine has, or undefined: bubblewrap on Linux, Seatbelt on macOS, none elsewhere. */
export function placeJail(platform: NodeJS.Platform = process.platform): Jail | undefined {
  if (forced !== undefined) return forced ?? undefined;
  if (platform === "linux") {
    const program = tryProgramPath("bwrap");
    return program ? { kind: "bwrap", program } : undefined;
  }
  if (platform === "darwin") return existsSync("/usr/bin/sandbox-exec") ? { kind: "seatbelt", program: "/usr/bin/sandbox-exec" } : undefined;
  return undefined;
}

/** What the jail says when it is missing, for an owner-facing refusal. */
export const NO_JAIL = "this machine has no OS sandbox to read it in (bubblewrap on Linux, Seatbelt on macOS)";

/** The system's own folders on Linux: the programs and libraries git runs with, and /etc. */
const LINUX_SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/nix"];

/** Whether `p` is `dir` or inside it. */
const inside = (dir: string, p: string) => {
  const rel = path.relative(dir, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Folders git itself lives in when they are not the system's (a git under /opt): its program's
 * folder and the git-core folder beside it, read-only.
 */
function gitDirs(git: string, system: string[]): string[] {
  const real = tryReal(git);
  if (real === undefined) return [];
  if (system.some((s) => inside(s, real))) return [];
  const bin = path.dirname(real);
  const core = [path.join(path.dirname(bin), "libexec", "git-core"), path.join(path.dirname(bin), "lib", "git-core")].filter((d) => existsSync(d));
  return [bin, ...core];
}

/** An SBPL string literal. */
const sbpl = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** Where Homebrew keeps its programs and the libraries its git links: read only when git is Homebrew's. */
const HOMEBREW = ["/opt/homebrew", "/usr/local/Cellar", "/usr/local/opt"];

/**
 * The Seatbelt profile: reads only the system's own folders, git's, and `dirs`; writes only
 * `dirs.rw`, the devices and xcrun's cache file; no network.
 */
function seatbeltProfile(dirs: { ro: string[]; rw: string[] }, git: string): string {
  const real = tryReal(git) ?? git;
  const brew = HOMEBREW.filter((b) => inside(b, real));
  const read = [...dirs.ro, ...dirs.rw, ...brew, ...gitDirs(git, ["/usr", "/bin", "/Library", "/Applications", "/System", ...brew])].map((d) => `(subpath ${sbpl(d)})`).join(" ");
  const write = dirs.rw.map((d) => `(subpath ${sbpl(d)})`).join(" ");
  // xcrun (Apple's /usr/bin/git) keeps its lookup cache in the temp folder: that one file only.
  const xcrun = `(regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db")`;
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-read-data)",
    `(allow file-read-data (literal "/") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/Applications/Xcode.app") (subpath "/private/etc") (subpath "/private/var/db") (subpath "/dev") ${xcrun} ${read})`,
    "(deny file-write*)",
    `(allow file-write* (subpath "/dev") ${xcrun} ${write})`,
  ].join("\n");
}

/** The variables a jailed program gets: none of the daemon's others (tokens, sockets, the agents' settings). */
const KEPT_VARS = /^(PATH|HOME|LANG|LANGUAGE|LC_[A-Z_]+|TZ|XDG_CONFIG_HOME|GIT_[A-Z0-9_]+)$/;

/** `env`, cut to KEPT_VARS: what a jailed program starts with. */
export function jailEnv(env: NodeJS.ProcessEnv | undefined): [string, string][] {
  return Object.entries(env ?? {}).filter((e): e is [string, string] => e[1] !== undefined && KEPT_VARS.test(e[0]) && !e[1].includes("\0"));
}

/** The shell a jailed read runs (it copies each file into a scratch folder with `cat`, in one jail entry), and the one that moves a Seatbelt jail into its folder. */
const SH = "/bin/sh";

/** `/usr/bin/env`, which starts the jailed program with only the variables named. */
const ENV_PROGRAM = "/usr/bin/env";

/**
 * The words that start a program confined by `jail` to `dirs` (each bound at its own real path, so
 * a path given to the program means the same inside): `dirs.ro` read-only, `dirs.rw` writable,
 * nothing else of the owner's. They end with `/usr/bin/env -i` and `env`'s variables, so the program
 * gets those and no other of the daemon's (more assignments may follow); then the program and its
 * arguments. `cwd` is where it runs when that is inside `dirs`, else the first of them.
 */
export function jailWords(jail: Jail, dirs: JailDirs, git: string, env: [string, string][] = [], cwd?: string): string[] {
  const ro = dirs.ro.map((d) => realPath(d));
  const rw = (dirs.rw ?? []).map((d) => realPath(d));
  const vars = [ENV_PROGRAM, "-i", ...env.map(([k, v]) => `${k}=${v}`)];
  const at = cwd === undefined ? undefined : tryReal(cwd);
  const runIn = at !== undefined && [...ro, ...rw].some((d) => inside(d, at)) ? at : (ro[0] ?? rw[0] ?? "/");
  // Seatbelt has no --chdir: a shell moves into a folder it may read first. Started anywhere else,
  // git dies at its first getcwd ("Unable to read current working directory": reading a folder's
  // entries is file-read-data, denied outside `dirs`).
  if (jail.kind === "seatbelt") return [jail.program, "-p", seatbeltProfile({ ro, rw }, git), SH, "-c", 'cd -- "$0" && exec "$@"', runIn, ...vars];
  const system: string[] = [];
  const words: string[] = [jail.program, "--unshare-all", "--die-with-parent", "--new-session"];
  for (const top of LINUX_SYSTEM) {
    // A link (/bin -> usr/bin) is bound as the folder it leads to, at its own name.
    try {
      if (statSync(top).isDirectory()) {
        words.push("--ro-bind", top, top);
        system.push(top);
      }
    } catch {
      // Not on this system.
    }
  }
  words.push("--dev", "/dev", "--proc", "/proc");
  for (const d of gitDirs(git, system)) words.push("--ro-bind", d, d);
  // Outer folders first, so a folder bound inside another (a mirror's index inside the project's .git) stays as bound.
  const binds = [...ro.map((d) => ["--ro-bind", d] as const), ...rw.map((d) => ["--bind", d] as const)].sort((a, b) => a[1].length - b[1].length);
  for (const [how, d] of binds) words.push(how, d, d);
  words.push("--chdir", runIn, "--", ...vars);
  return words;
}

/** Copy each named file into `$1/<n>` (by a temporary name, so a failed copy leaves none). */
const COPY_EACH = 'd=$1; shift; i=0; for f in "$@"; do cat -- "$f" > "$d/t" 2>/dev/null && mv -f "$d/t" "$d/$i"; i=$((i+1)); done; :';

/** How long a jailed read of a few git files may take: a named pipe swapped in waits until then. */
const READ_TIMEOUT_MS = 30_000;

/**
 * The bytes of each of `files` (each at most its `max`), in the agent's place `place` of the
 * project `root`, read in ONE jail entry, or undefined for a file that is not a regular file or
 * can't be read. The jail binds the place read-only and a scratch folder made for this read, into
 * which each file is copied; nothing else of Orchid's. Without a jail, each is read without
 * following a link at its name (see the top of this file).
 */
export function readPlaceFiles(root: string, place: string, files: { file: string; max: number }[]): (Buffer | undefined)[] {
  const plain = files.map(({ file }) => {
    try {
      return lstatSync(file).isFile();
    } catch {
      return false;
    }
  });
  const jail = placeJail();
  if (!jail) {
    return files.map(({ file, max }, i) => {
      if (!plain[i]) return undefined;
      try {
        return readRegularBytes(file, max, { noFollow: true });
      } catch {
        return undefined;
      }
    });
  }
  const scratch = jailScratch(root);
  try {
    const words = [...jailWords(jail, { ro: [place], rw: [scratch] }, SH, [["PATH", "/usr/bin:/bin"]]), SH, "-c", COPY_EACH, "sh", scratch, ...files.map((f) => f.file)];
    const r = spawnSync(words[0]!, words.slice(1), { cwd: "/", stdio: ["ignore", "ignore", "pipe"], timeout: READ_TIMEOUT_MS, killSignal: "SIGKILL", env: { PATH: "/usr/bin:/bin" } });
    const said = String(r.stderr ?? "").split(LINE_BREAK)[0] ?? "";
    // The jail itself failing is no "can't be read": the caller must not go on as if the files were absent.
    if (r.error || r.status !== 0 || /^(bwrap|sandbox-exec):/.test(said)) throw new Error(`Orchid reads an agent's repository only inside an OS sandbox, which could not start: ${said || String(r.error ?? r.signal ?? r.status)}`);
    return files.map(({ max }, i) => {
      if (!plain[i]) return undefined;
      try {
        return readRegularBytes(path.join(scratch, String(i)), max, { noFollow: true });
      } catch {
        return undefined;
      }
    });
  } finally {
    dropJailScratch(scratch);
  }
}

/**
 * The folders made for one jailed git each (#537 re-review): the only folders of Orchid's a place
 * jail binds. Never backup.git, a mirror or any other folder Orchid keeps: a link the agent swaps
 * into its place resolves inside the jail, so anything bound is something the agent can make git
 * read. A scratch folder holds only what that one git writes from the place (and the place's own
 * snapshot index), it lives in .orchid/staging (which no agent reads) under a random name, and it
 * is removed when the git is done.
 */
const scratches = new Set<string>();

/** A new scratch folder under `root`'s .orchid/staging for one jailed git; drop it with dropJailScratch. */
export function jailScratch(root: string): string {
  const dir = path.resolve(root, ".orchid", "staging", `jail-${process.pid}-${randomBytes(9).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  scratches.add(dir);
  return dir;
}

export function dropJailScratch(dir: string): void {
  scratches.delete(path.resolve(dir));
  rmSync(dir, { recursive: true, force: true });
}

/** The scratch folder `p` is in (or is), if any. */
export function jailScratchOf(p: string): string | undefined {
  const r = path.resolve(p);
  return [...scratches].find((s) => r === s || r.startsWith(s + path.sep));
}

/**
 * Copy the folder `from` (Orchid's own) into the place `place` inside the place jail, with `from`
 * read-only and the place the only folder it can write: a link in the place leads nowhere else it
 * can write. A restore's writes on macOS (Linux writes with no race at all, daemon-write.ts
 * writeTreeAt). Throws when the copy fails.
 */
export function copyIntoPlace(jail: Jail, from: string, place: string): void {
  const cp = "/bin/cp";
  const words = [...jailWords(jail, { ro: [from], rw: [place] }, cp, [["PATH", "/usr/bin:/bin"]]), cp, "-pR", `${from}/.`, `${place}/`];
  const r = spawnSync(words[0]!, words.slice(1), { cwd: "/", stdio: ["ignore", "ignore", "pipe"], timeout: COPY_TIMEOUT_MS, killSignal: "SIGKILL", env: { PATH: "/usr/bin:/bin" } });
  if (r.status !== 0 || r.error) throw new Error(`Orchid could not write the snapshot's files into ${place}: ${String(r.stderr ?? r.error ?? "").split(LINE_BREAK)[0]}`);
}

const COPY_TIMEOUT_MS = 300_000;

/** How deep a copy of a git folder goes: objects/<xx>/<file> and refs nested as deep as gitFolderProblem walks. */
const COPY_DEPTH = 32;
/** The largest file of a git folder Orchid copies: a pack file. */
const COPY_MAX = 4 * 1024 * 1024 * 1024;

/**
 * Copy the plain files git reads a repository's history from (HEAD, packed-refs, refs/, objects/
 * without objects/info) from the git folder `from` into the bare repository `to`, which Orchid
 * made: the no-jail path (see the top of this file). Each file is opened without following a link
 * at its name and copied only when it is a regular file; any other kind of entry is refused, never
 * followed. refs/, HEAD and packed-refs are copied afresh each time; an object or pack file already
 * in the copy is kept (they are named by their content). Nothing in objects/info (alternates) and
 * no commondir or grafts is ever copied.
 */
export function copyGitFolder(from: string, to: string): void {
  for (const f of ["HEAD", "packed-refs"]) {
    rmSync(path.join(to, f), { force: true });
    const src = path.join(from, f);
    if (lstatOr(src)) copyRegularFile(src, path.join(to, f), COPY_MAX);
  }
  rmSync(path.join(to, "refs"), { recursive: true, force: true });
  mkdirSync(path.join(to, "refs", "heads"), { recursive: true });
  mkdirSync(path.join(to, "refs", "tags"), { recursive: true });
  copyTree(path.join(from, "refs"), path.join(to, "refs"), 0, true);
  copyTree(path.join(from, "objects"), path.join(to, "objects"), 0, false);
  // The copy borrows nothing and redirects nothing, whatever the source had.
  for (const f of [...ALTERNATES_FILES, ...REDIRECT_FILES]) rmSync(path.join(to, f), { recursive: true, force: true });
}

function lstatOr(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

function copyTree(from: string, to: string, depth: number, fresh: boolean): void {
  if (depth > COPY_DEPTH) throw new Error(`${from} is nested more than ${COPY_DEPTH} folders deep, deeper than Orchid copies a git folder`);
  const st = lstatOr(from);
  if (!st) return;
  if (!st.isDirectory()) throw new Error(`${from} is not a folder, so Orchid copies nothing from it`);
  mkdirSync(to, { recursive: true });
  for (const e of readdirSync(from, { withFileTypes: true })) {
    // objects/info holds alternates: never copied.
    if (depth === 0 && !fresh && e.name === "info") continue;
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) copyTree(src, dst, depth + 1, fresh);
    else if (e.isFile()) {
      if (fresh || !lstatOr(dst)) copyRegularFile(src, dst, COPY_MAX);
    } else throw new Error(`${src} is ${e.isSymbolicLink() ? "a link" : "not a plain file"}, so Orchid copies nothing through it`);
  }
}
