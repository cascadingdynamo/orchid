import { execGit } from "./daemon-git.js";
import { GIT_OUTPUT } from "../text/lines.js";
const ok = (out) => ({ ok: true, out });
const failed = (why, fix) => ({ ok: false, why, fix });
/** What to do when git's objects can't be read: a dropped object, or a branch fetched in part. */
export const REFETCH = "Run `git fsck` to see what is missing, or fetch the branch again; Orchid tries again on its own.";
/** The most of one file, or of one listing, Orchid reads into memory. */
export const GATE_READ_LIMIT = 64 * 1024 * 1024;
/** Every gate read: names unquoted, pathspecs literal. */
const READ = ["-c", "core.quotePath=false", "--literal-pathspecs"];
function run(root, args) {
    try {
        return execGit([...READ, "-C", root, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: GATE_READ_LIMIT });
    }
    catch {
        return undefined;
    }
}
const short = (rev) => (/^[0-9a-f]{40}/.test(rev) ? rev.slice(0, 7) : rev);
/**
 * The files that differ between `from` and `to`, no renames, by name as git stores it. With
 * `diff-tree`, not `diff`: Orchid's `git diff` runs with `--ignore-submodules=all` (NO_PROGRAMS in
 * src/git/safe.ts), which leaves a submodule link out of even a commit-to-commit listing, so a
 * branch adding one at `.claude` would list nothing. `diff-tree` compares the two trees' entries
 * only, never a submodule's insides, and lists every gitlink it changes.
 */
export function changedFiles(root, from, to) {
    const out = run(root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, to, "--"]);
    if (out === undefined)
        return failed(`git could not list the files ${short(to)} changes since ${short(from)}`, REFETCH);
    return ok(out.split("\0").filter(Boolean));
}
/**
 * Whether `a` and `b` hold the same tree, by the tree objects' ids: every entry, a submodule link
 * included. The one way a decision asks "same files?" (a release takeover, a hold): Orchid's
 * `git diff` runs with `--ignore-submodules=all`, so `git diff --quiet` calls a tree plus a
 * gitlink at `.claude` equal (#317; guard in test/git/gate-read-guard.test.ts).
 */
export function sameTree(root, a, b) {
    const tree = (rev) => run(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{tree}`])?.split(GIT_OUTPUT)[0];
    const [ta, tb] = [tree(a), tree(b)];
    if (!ta || !tb)
        return failed(`git could not read the trees of ${short(a)} and ${short(b)}`, REFETCH);
    return ok(ta === tb);
}
const KINDS = { "160000": "a submodule link", "040000": "a folder", "120000": "a symlink" };
/**
 * The entry at `file` in `rev`: absent only when git lists `rev` and confirms no such entry; a
 * regular file (mode 100644 or 100755) with its text; any other mode (a submodule link, a folder,
 * a symlink) by what it is, unread. Not ok when git can't list or show it, or it is too big to read.
 * `side` says whether `rev` is the branch or the base it would land on: the advice for a file too
 * big to read differs, since the branch can't shrink the base's copy.
 */
export function blobAt(root, rev, file, side = "branch") {
    const listed = run(root, ["ls-tree", "-z", "-l", `${rev}^{commit}`, "--", file]);
    if (listed === undefined)
        return failed(`git could not list ${short(rev)}`, REFETCH);
    // `<mode> SP <type> SP <object> SP+ <size>\t<name>`, NUL-ended: only the exact name counts.
    const line = listed.split("\0").find((l) => l.slice(l.indexOf("\t") + 1) === file);
    if (!line)
        return ok({ kind: "absent" });
    const [mode, , oid, size] = line.slice(0, line.indexOf("\t")).split(/ +/);
    if (mode !== "100644" && mode !== "100755")
        return ok({ kind: "other", what: KINDS[mode ?? ""] ?? `an entry of mode ${mode}` });
    if (Number(size) > GATE_READ_LIMIT) {
        const fix = side === "base"
            ? `${file} is that big on the base, so the branch can't change it: make it smaller on the base, or merge the PR yourself with \`orchid stream merge\`.`
            : `Take ${file} out of the branch or make it smaller; Orchid tries again on its own.`;
        return failed(`${file} at ${short(rev)} is larger than Orchid reads (64 MB)`, fix);
    }
    // By the object id just listed: the name is never parsed again.
    const text = run(root, ["cat-file", "blob", oid]);
    if (text === undefined)
        return failed(`git could not show ${file} at ${short(rev)}`, REFETCH);
    return ok({ kind: "file", text });
}
