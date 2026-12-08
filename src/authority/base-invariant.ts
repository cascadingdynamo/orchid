import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { backupDir, ensureBackup, savedTip } from "../backup/index.js";
import { execGit } from "../git/daemon-git.js";

/**
 * The guarantee behind #89: check the result, not the command. Reading agents' commands for what
 * could move main lost to one bypass after another (symbolic refs, abbreviated options, a renamed
 * main made again by `worktree add`, `fetch --set-upstream`), so the parser in base-source.ts is
 * only an early warning. This module checks the project repository itself, after every agent Bash
 * command (the PostToolUse hook, outside the sandbox) and before Orchid lands or syncs main:
 *
 * - refs/heads/<base> exists, is not a symbolic ref, and did not move during the command except
 *   to an ancestor-or-equal of the remote's real base;
 * - refs/remotes/<remote>/<base> is a plain ref at the remote's real base, as last recorded by
 *   Orchid's own fetch (or, when unrecorded or different, asked of the remote with ls-remote:
 *   never trusted from the tracking ref itself);
 * - refs/remotes/<remote>/HEAD, if there, is a symbolic ref to refs/remotes/<remote>/<base>;
 * - `branch.<base>.remote`, `branch.<base>.merge`, `remote.<remote>.url` and
 *   `remote.<remote>.fetch` equal their recorded values.
 *
 * What fails is put back (main to its tip saved before the command, src/backup; the rest to the
 * recorded values), named in one message, and logged. Nothing is deleted: a ref is moved back, a
 * stray symbolic ref is only reported. The record lives beside the saved tips in
 * .orchid/backup.git, which the sandbox keeps read-only for agents.
 */

export interface BaseNames {
  base: string;
  remote: string;
}

interface BaseRecord {
  /** The remote's base, as Orchid last saw it on the remote. */
  sha?: string;
  /** When ls-remote last failed, so a remote Orchid cannot reach is not asked on every command. */
  unreachableAt?: number;
  config?: Record<string, string[]>;
}

const recordFile = (root: string) => path.join(backupDir(root), "orchid-base.json");

function readRecord(root: string): BaseRecord {
  try {
    return JSON.parse(readFileSync(recordFile(root), "utf8")) as BaseRecord;
  } catch {
    return {};
  }
}

function writeRecord(root: string, rec: BaseRecord): void {
  ensureBackup(root);
  writeFileSync(recordFile(root), JSON.stringify(rec));
}

function git(root: string, args: string[], timeout?: number): string | undefined {
  try {
    return execGit(["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
  } catch {
    return undefined;
  }
}

const configKeys = ({ base, remote }: BaseNames) => [`branch.${base}.remote`, `branch.${base}.merge`, `remote.${remote}.url`, `remote.${remote}.fetch`];

/** The repository's own (local) values of the keys, as git lists them. */
function readConfig(root: string, names: BaseNames): Record<string, string[]> {
  const out: Record<string, string[]> = Object.fromEntries(configKeys(names).map((k) => [k, []]));
  // One call: every local entry as `key\nvalue`, NUL-separated.
  const all = git(root, ["config", "--local", "--null", "--list"]) ?? "";
  for (const entry of all.split("\0")) {
    const nl = entry.indexOf("\n");
    if (nl < 0) continue;
    const key = entry.slice(0, nl);
    const dot = key.indexOf(".");
    const last = key.lastIndexOf(".");
    // Section and variable names have no case; a subsection (the branch or remote name) does.
    const norm = `${key.slice(0, dot).toLowerCase()}${key.slice(dot, last)}${key.slice(last).toLowerCase()}`;
    if (Object.hasOwn(out, norm)) out[norm]!.push(entry.slice(nl + 1));
  }
  return out;
}

/** The remote's real base, asked of the remote. Undefined when it cannot be reached. */
function remoteBase(root: string, { base, remote }: BaseNames): string | undefined {
  const out = git(root, ["ls-remote", "--refs", remote, `refs/heads/${base}`], 20_000);
  return out ? /^([0-9a-f]{40,64})\t/.exec(out)?.[1] : undefined;
}

/**
 * Orchid's own fetch of the base: an explicit refspec into the tracking ref (whatever the fetch
 * config says), then the result recorded as the remote's base. Call it after checkBase, so the
 * remote's URL is the recorded one. Returns git's error text, or undefined when it worked.
 */
export function fetchBase(root: string, names: BaseNames): string | undefined {
  try {
    execGit(["-C", root, "fetch", "-q", "--no-tags", names.remote, `+refs/heads/${names.base}:refs/remotes/${names.remote}/${names.base}`], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  } catch (err) {
    return String((err as { stderr?: Buffer }).stderr ?? (err as Error).message).trim();
  }
  const sha = git(root, ["rev-parse", "--verify", "-q", `refs/remotes/${names.remote}/${names.base}`]);
  if (sha) writeRecord(root, { ...readRecord(root), sha, unreachableAt: undefined });
  return undefined;
}

interface RefState {
  sha?: string;
  symref?: string;
}

function refStates(root: string, refs: string[]): Map<string, RefState> {
  const out = new Map<string, RefState>(refs.map((r) => [r, {}]));
  const lines = git(root, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", ...refs]) ?? "";
  for (const line of lines.split("\n")) {
    const [ref, sha, symref] = line.split("\0");
    if (ref && out.has(ref)) out.set(ref, { sha: sha || undefined, symref: symref || undefined });
  }
  // for-each-ref lists a symbolic ref only when its target exists: ask for the dangling ones.
  for (const ref of refs) {
    if (out.get(ref)!.sha) continue;
    const target = git(root, ["symbolic-ref", "-q", ref]);
    if (target) out.set(ref, { symref: target });
  }
  return out;
}

const isAncestor = (root: string, a: string, b: string) => a === b || git(root, ["merge-base", "--is-ancestor", a, b]) !== undefined;

export interface BaseCheck {
  /** What moved and was put back, one line each. */
  restored: string[];
  /** What moved and Orchid could not put back, or left as it is. */
  problems: string[];
}

export interface CheckOptions {
  /** Ask the remote (ls-remote) when the record is missing or the tracking ref moved. Off where no network is wanted. */
  network?: boolean;
  /** main's tip before the command; default: the tip saved before it (src/backup). */
  before?: string;
}

/** Check the invariant on the project repository at `root`, putting back what moved. */
export function checkBase(root: string, names: BaseNames, opts: CheckOptions = {}): BaseCheck {
  const out: BaseCheck = { restored: [], problems: [] };
  if (!existsSync(path.join(root, ".git"))) return out;
  const { base, remote } = names;
  const rec = readRecord(root);
  let dirty = false;

  // 1. The config main's fast-forward reads: first seen is recorded, any change is put back.
  const config = readConfig(root, names);
  if (!rec.config) {
    rec.config = config;
    dirty = true;
  } else {
    for (const key of configKeys(names)) {
      const want = rec.config[key] ?? [];
      const have = config[key] ?? [];
      if (JSON.stringify(want) === JSON.stringify(have)) continue;
      git(root, ["config", "--local", "--unset-all", key]);
      for (const v of want) git(root, ["config", "--local", "--add", key, v]);
      out.restored.push(`${key} was ${have.length ? have.join(", ") : "unset"}; put back to ${want.length ? want.join(", ") : "unset"}`);
    }
  }

  const ask = () => {
    if (!opts.network || (rec.unreachableAt && Date.now() - rec.unreachableAt < 10 * 60_000)) return undefined;
    const sha = remoteBase(root, names);
    if (sha) {
      rec.sha = sha;
      rec.unreachableAt = undefined;
    } else rec.unreachableAt = Date.now();
    dirty = true;
    return sha;
  };
  if (!rec.sha) ask();

  const mainRef = `refs/heads/${base}`;
  const trackRef = `refs/remotes/${remote}/${base}`;
  const headRef = `refs/remotes/${remote}/HEAD`;
  const refs = refStates(root, [mainRef, trackRef, headRef]);

  // 2. The tracking ref: a plain ref at the remote's real base.
  const track = refs.get(trackRef)!;
  if (rec.sha && (track.symref || track.sha !== rec.sha)) {
    // A plain fetch of new landed work is fine: the remote says so.
    const confirmed = !track.symref && track.sha && ask() === track.sha;
    if (!confirmed) {
      if (git(root, ["update-ref", "--no-deref", trackRef, rec.sha]) !== undefined) {
        out.restored.push(`${trackRef} ${track.symref ? `pointed at ${track.symref}` : track.sha ? `was at ${track.sha.slice(0, 9)}` : "was gone"}; put back to ${remote}'s ${base}, ${rec.sha.slice(0, 9)}`);
      } else out.problems.push(`${trackRef} is not ${remote}'s ${base} (${rec.sha.slice(0, 9)}), and Orchid could not put it back`);
    }
  }

  // 3. The remote's HEAD, if there, names the base.
  const head = refs.get(headRef)!;
  if ((head.sha || head.symref) && head.symref !== trackRef) {
    if (git(root, ["symbolic-ref", headRef, trackRef]) !== undefined) out.restored.push(`${headRef} ${head.symref ? `pointed at ${head.symref}` : `was a plain ref at ${head.sha!.slice(0, 9)}`}; put back to point at ${trackRef}`);
    else out.problems.push(`${headRef} does not point at ${trackRef}, and Orchid could not put it back`);
  }

  // 4. main: a plain ref that moved, if at all, only to landed work.
  const main = refs.get(mainRef)!;
  const before = opts.before ?? savedTip(root, mainRef);
  const landed = (sha: string) => !!rec.sha && isAncestor(root, sha, rec.sha);
  const moved = main.symref ? `pointed at ${main.symref}` : !main.sha ? "was gone" : before && main.sha !== before && !landed(main.sha) ? `moved to ${main.sha.slice(0, 9)}, which is not on ${remote}/${base}` : undefined;
  if (moved) {
    if (!before) out.problems.push(`${base} ${moved}; Orchid has no saved tip to put back`);
    else {
      const files = restoreMain(root, base, before, main.symref ? undefined : main.sha);
      out.restored.push(`${base} ${moved}; put back to ${before.slice(0, 9)}${files}`);
    }
  }

  // Symbolic refs that write through to main or its tracking ref: reported, never deleted.
  const all = git(root, ["for-each-ref", "--format=%(refname)%00%(symref)"]) ?? "";
  const aliases = all
    .split("\n")
    .map((l) => l.split("\0"))
    .filter(([ref, target]) => target && ref !== headRef && (target === mainRef || target === trackRef))
    .map(([ref, target]) => `${ref} -> ${target}`);
  if (aliases.length) out.problems.push(`symbolic refs write through to ${base} or ${remote}/${base}: ${aliases.join(", ")} (left in place; each write through them is put back)`);

  if (dirty) writeRecord(root, rec);
  return out;
}

/**
 * Move main back to `to`. In a checkout that has main out, its files follow when they are the
 * moved commit's (a merge moved them) and stay when they are still `to`'s (only the ref moved);
 * local changes are never touched.
 */
function restoreMain(root: string, base: string, to: string, from: string | undefined): string {
  const mainRef = `refs/heads/${base}`;
  const checkedOut = git(root, ["symbolic-ref", "-q", "HEAD"]) === mainRef;
  if (checkedOut && from) {
    const clean = git(root, ["status", "--porcelain", "--untracked-files=no"]) === "";
    if (clean) {
      if (git(root, ["reset", "-q", "--keep", to]) !== undefined) return "";
    } else if (git(root, ["diff-index", "--quiet", "--cached", to]) !== undefined) {
      git(root, ["update-ref", mainRef, to]);
      return "";
    }
    git(root, ["update-ref", mainRef, to]);
    return " (the main checkout has local changes, so its files were left as they are)";
  }
  git(root, ["update-ref", "--no-deref", mainRef, to]);
  return "";
}

/** One message for the agent and the log. */
export function baseCheckMessage(check: BaseCheck, names: BaseNames): string | undefined {
  if (!check.restored.length && !check.problems.length) return undefined;
  const lines = [...check.restored, ...check.problems];
  return (
    `Orchid: that changed what ${names.base} is or fast-forwards from. ${lines.join("; ")}. ` +
    `${names.base} moves only by landing a PR (orchid stream pr); bring it up to date with \`git fetch ${names.remote} ${names.base}\` and \`git merge --ff-only ${names.remote}/${names.base}\`.`
  );
}
