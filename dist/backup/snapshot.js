import { agentPlaceOf, cloneProblem, execGit, HARDENED_FETCH, mirrorDir, RECEIVE_PACK, syncMirror } from "../git/daemon-git.js";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
export const DEFAULT_BACKUPS = { retentionDays: 14, intervalMinutes: 5, maxFileMb: 20 };
export function backupsConfig(raw, file) {
    if (raw === undefined)
        return { ...DEFAULT_BACKUPS };
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error(`${file}: backups must be an object`);
    const out = { ...DEFAULT_BACKUPS, ...raw };
    for (const k of ["retentionDays", "intervalMinutes", "maxFileMb"]) {
        if (!(typeof out[k] === "number" && out[k] > 0))
            throw new Error(`${file}: backups.${k} must be a number above 0`);
    }
    return out;
}
export function backupDir(root) {
    return path.join(root, ".orchid", "backup.git");
}
/** A snapshot's name for a worktree path: its folder name, made safe for a ref. */
export function worktreeKey(worktree) {
    // A ref part may not start with a dot (.orchestrator) or end in .lock.
    return path.basename(worktree).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "_").replace(/\.lock$/, "_lock") || "root";
}
function stamp(now) {
    return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}
function fromStamp(s) {
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
}
/**
 * git in backup.git, with only the environment it needs (no GIT_* an agent's shell set leaks in).
 * No system config and none of the settings Orchid's git carries from it (exact), on Windows too:
 * core.autocrlf would change the bytes a snapshot stores and writes back.
 */
function bgit(root, args, extra = {}, input) {
    const env = {};
    for (const [k, v] of Object.entries(process.env))
        if (!k.startsWith("GIT_"))
            env[k] = v;
    return execGit(args, {
        encoding: "utf8",
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        input,
        maxBuffer: 64 * 1024 * 1024,
        exact: true,
        env: { ...env, GIT_DIR: backupDir(root), GIT_CONFIG_NOSYSTEM: "1", ...extra },
    }).trim();
}
/** Make backup.git (bare, Orchid's own config) when it is missing. */
export function ensureBackup(root) {
    const dir = backupDir(root);
    if (existsSync(path.join(dir, "HEAD")))
        return;
    mkdirSync(dir, { recursive: true });
    execGit(["init", "-q", "--bare", dir], { stdio: "ignore" });
    bgit(root, ["config", "core.hooksPath", "/dev/null"]);
    bgit(root, ["config", "gc.auto", "0"]);
}
/** The commit a worktree's HEAD names, read from files (never by running git in the worktree). */
export function worktreeHead(root, worktree) {
    const place = agentPlaceOf(worktree);
    if (place && place.place === path.resolve(worktree)) {
        try {
            if (lstatSync(path.join(worktree, ".git")).isDirectory())
                return execGit(["-C", worktree, "rev-parse", "--verify", "-q", "HEAD^{commit}"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
        }
        catch {
            return undefined;
        }
    }
    let gitdir;
    const dot = path.join(worktree, ".git");
    try {
        if (lstatSync(dot).isDirectory())
            gitdir = dot;
        else {
            const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, "utf8"));
            if (!m)
                return undefined;
            gitdir = path.resolve(worktree, m[1].trim());
        }
        const head = readFileSync(path.join(gitdir, "HEAD"), "utf8").trim();
        if (/^[0-9a-f]{40,64}$/.test(head))
            return head;
        const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
        if (!ref)
            return undefined;
        // Resolved in the main repository, whose config agents cannot change.
        return execGit(["-C", root, "rev-parse", "--verify", "-q", `${ref}^{commit}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
    }
    catch {
        return undefined;
    }
}
const tipsFile = (root) => path.join(backupDir(root), "orchid-tips.json");
/**
 * Save every branch and tag tip of the main repository that changed since the last save, under
 * refs/tips/<stamp>/..., so a rewritten or deleted branch's old commits stay reachable here.
 */
export function saveTips(root, now = new Date()) {
    ensureBackup(root);
    const current = currentTips(root);
    let saved = {};
    try {
        saved = JSON.parse(readFileSync(tipsFile(root), "utf8"));
    }
    catch {
        saved = {};
    }
    const changed = Object.entries(current).filter(([ref, sha]) => saved[ref] !== sha);
    if (!changed.length)
        return 0;
    const at = stamp(now);
    // From the main repository, and from each clone's mirror (daemon-owned): never from a clone itself.
    const bySource = new Map();
    const places = clonePlaces(root);
    for (const [ref] of changed) {
        const m = /^refs\/places\/([^/]+)\/(heads\/.+)$/.exec(ref);
        const place = m ? places.get(m[1]) : undefined;
        const p = place ? agentPlaceOf(place) : undefined;
        const source = m ? (p ? mirrorDir(p) : undefined) : path.join(root, ".git");
        if (!source)
            continue;
        const spec = `+${m ? `refs/${m[2]}` : ref}:refs/tips/${at}/${ref.slice(5)}`;
        bySource.set(source, [...(bySource.get(source) ?? []), spec]);
    }
    for (const [source, specs] of bySource)
        bgit(root, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", source, ...specs]);
    writeFileSync(tipsFile(root), JSON.stringify({ ...saved, ...current }));
    return changed.length;
}
/** Every worktree's latest snapshot, by key (taken at or before `before`), from one git: what a pass over several places shares. */
export function latestSnapshots(root, before = Infinity, key) {
    const out = new Map();
    if (!existsSync(backupDir(root)))
        return out;
    const lines = bgit(root, ["for-each-ref", "--format=%(objectname) %(tree) %(refname)", key ? `refs/snapshots/${key}/` : "refs/snapshots/"]);
    for (const l of lines ? lines.split("\n") : []) {
        const [commit, tree, ref] = l.split(" ");
        const parts = ref.split("/");
        const at = fromStamp(parts.at(-1).replace(/-\d+$/, ""));
        if (!(at <= before) || parts.length !== 4)
            continue;
        const k = parts[2];
        const seen = out.get(k);
        // Same second: the later -n suffix wins, as the sort by name did.
        if (!seen || at > seen.at || (at === seen.at && suffix(ref) > suffix(seen.ref)))
            out.set(k, { ref: ref, commit: commit, tree: tree, at });
    }
    return out;
}
const suffix = (ref) => Number(/-(\d+)$/.exec(ref)?.[1] ?? 1);
/** The latest snapshot ref of a worktree, with its tree. */
export function latestSnapshot(root, key, before = Infinity) {
    return latestSnapshots(root, before, key).get(key);
}
/**
 * Snapshot a worktree's files into backup.git: its HEAD commit (fetched in) as the parent, the
 * working tree, untracked files that are not ignored included, as the tree. Skipped when the tree
 * is the same as the last snapshot's, unless `force` (an undo point always gets its own ref).
 * An unchanged worktree costs two git (ls-files, add); the head is read only to store a commit.
 */
export function snapshotWorktree(root, worktree, options = {}) {
    if (!existsSync(worktree))
        return undefined;
    ensureBackup(root);
    const now = options.now ?? new Date();
    const key = worktreeKey(worktree);
    // A persistent index per worktree keeps `add -A` fast (git reuses the stat data of unchanged files).
    const indexDir = path.join(backupDir(root), "orchid-index");
    mkdirSync(indexDir, { recursive: true });
    const index = path.join(indexDir, key);
    const work = { GIT_WORK_TREE: worktree, GIT_INDEX_FILE: index };
    const max = (options.maxFileMb ?? DEFAULT_BACKUPS.maxFileMb) * 1024 * 1024;
    const candidates = bgit(root, ["ls-files", "-z", "--others", "--modified", "--exclude-standard"], work)
        .split("\0")
        .filter(Boolean);
    const skipped = candidates.filter((f) => {
        try {
            const s = statSync(path.join(worktree, f));
            return s.isFile() && s.size > max;
        }
        catch {
            return false;
        }
    });
    // The worktree's own .git file and nested repositories' .git are not work to keep.
    bgit(root, ["add", "-A", "--", ".", ":(exclude).git", ...skipped.map((f) => `:(exclude,literal)${f}`)], work);
    const tree = indexTree(root, index, work);
    const last = options.latest ? options.latest.get(key) : latestSnapshot(root, key);
    if (last && !options.force && last.tree === tree) {
        return { ref: last.ref, commit: last.commit, tree, skipped, stored: false };
    }
    // saveTips copies every branch tip in first; a detached HEAD on a commit no branch holds has no parent here.
    let head = options.head ?? worktreeHead(root, worktree);
    if (head) {
        try {
            bgit(root, ["cat-file", "-e", `${head}^{commit}`]);
        }
        catch {
            head = undefined;
        }
    }
    const message = [`snapshot ${worktree} ${now.toISOString()}${options.label ? ` (${options.label})` : ""}`, ...(skipped.length ? ["", `Left out (over ${options.maxFileMb ?? DEFAULT_BACKUPS.maxFileMb} MB): ${skipped.join(", ")}`] : [])].join("\n");
    const commit = bgit(root, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message], { GIT_AUTHOR_NAME: "Orchid", GIT_AUTHOR_EMAIL: "orchid@localhost", GIT_COMMITTER_NAME: "Orchid", GIT_COMMITTER_EMAIL: "orchid@localhost" });
    const at = stamp(now);
    // Created only where no ref is yet (an empty old value): a second snapshot in the same second takes the next -n.
    for (let n = 1;; n++) {
        const ref = n === 1 ? `refs/snapshots/${key}/${at}` : `refs/snapshots/${key}/${at}-${n}`;
        try {
            bgit(root, ["update-ref", ref, commit, ""]);
            return { ref, commit, tree, skipped, stored: true };
        }
        catch (err) {
            if (n >= 50 || !refExists(root, ref))
                throw err;
        }
    }
}
/** The tree of a snapshot index: write-tree, or its last answer while the index file is unchanged (see indexTrees). */
function indexTree(root, index, work) {
    const before = indexStamp(index);
    const hit = indexTrees.get(index);
    if (before && hit?.stamp === before)
        return hit.tree;
    const tree = bgit(root, ["write-tree"], work);
    // write-tree may rewrite the index (its cached trees): stamped after.
    const after = indexStamp(index);
    if (after)
        indexTrees.set(index, { stamp: after, tree });
    else
        indexTrees.delete(index);
    return tree;
}
function refExists(root, ref) {
    try {
        bgit(root, ["rev-parse", "--verify", "-q", ref]);
        return true;
    }
    catch {
        return false;
    }
}
/** Snapshot the worktree and save the tips: what runs before an agent's command and on the timer. */
export function backupNow(root, worktree, options = {}) {
    saveTips(root, options.now);
    return worktree ? snapshotWorktree(root, worktree, options) : undefined;
}
/** Drop snapshots and saved tips older than the retention, then let git drop what nothing names. */
export function pruneBackups(root, retentionDays, now = new Date()) {
    if (!existsSync(backupDir(root)))
        return 0;
    const cutoff = now.getTime() - retentionDays * 86_400_000;
    const out = bgit(root, ["for-each-ref", "--format=%(refname)", "refs/snapshots/", "refs/tips/", "refs/undo/"]);
    const old = (out ? out.split("\n") : []).filter((ref) => {
        const part = ref.startsWith("refs/tips/") || ref.startsWith("refs/undo/") ? ref.split("/")[2] : ref.split("/").pop().replace(/-\d+$/, "");
        const at = fromStamp(part.replace(/-\d+$/, ""));
        return Number.isFinite(at) && at < cutoff;
    });
    if (!old.length)
        return 0;
    bgit(root, ["update-ref", "--stdin"], {}, old.map((r) => `delete ${r}\n`).join(""));
    bgit(root, ["gc", "-q", "--prune=now"]);
    // gc deleted what no ref names: blobs and trees the snapshot indexes may still list for files
    // unchanged since (add skips them by their stat data), so write-tree would fail on them. The
    // indexes start again (the next add of each worktree hashes every file once), and so do the
    // cached trees.
    rmSync(path.join(backupDir(root), "orchid-index"), { recursive: true, force: true });
    indexTrees.clear();
    return old.length;
}
/** Write a snapshot's files back into `worktree` (made again when it was deleted). Files it lacks are left alone. */
export function restoreFiles(root, commit, worktree) {
    mkdirSync(worktree, { recursive: true });
    const index = path.join(backupDir(root), "orchid-index", `restore-${process.pid}`);
    const work = { GIT_WORK_TREE: worktree, GIT_INDEX_FILE: index };
    bgit(root, ["read-tree", commit], work);
    bgit(root, ["checkout-index", "-a", "-f"], work);
    return bgit(root, ["ls-files"], work).split("\n").filter(Boolean).length;
}
/** Saved tips of `ref` (refs/heads/x), oldest first, for restoring a rewritten or deleted branch. */
export function savedTips(root, ref) {
    if (!existsSync(backupDir(root)))
        return [];
    const out = bgit(root, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/tips/"]);
    return (out ? out.split("\n") : [])
        .map((l) => {
        const [commit, saved] = l.split(" ");
        const parts = saved.split("/");
        return { at: fromStamp(parts[2]), commit: commit, saved: saved, name: `refs/${parts.slice(3).join("/")}` };
    })
        .filter((t) => t.name === ref)
        .sort((a, b) => a.at - b.at)
        .map(({ at, commit, saved }) => ({ at, commit, saved }));
}
/**
 * Put a commit from backup.git back as `ref`: in the main repository, or for
 * `refs/places/<key>/heads/<b>` as branch <b> of that agent's clone, pushed with its receive side
 * pinned (no hooks of the clone's run).
 */
export function restoreRef(root, ref, commit) {
    const m = /^refs\/places\/([^/]+)\/heads\/(.+)$/.exec(ref);
    if (m) {
        const place = clonePlaces(root).get(m[1]);
        if (!place)
            throw new Error(`The clone ${m[1]} is gone; its saved commit ${commit.slice(0, 9)} is in .orchid/backup.git.`);
        const problem = cloneProblem(place);
        if (problem)
            throw new Error(`Not restoring into ${place}: ${problem}.`);
        bgit(root, [...HARDENED_FETCH, "push", "-q", "--no-verify", RECEIVE_PACK, path.join(place, ".git"), `+${commit}:refs/heads/${m[2]}`]);
        return;
    }
    execGit(["-C", root, "fetch", "-q", "--no-tags", "--no-write-fetch-head", backupDir(root), `+${commit}:refs/orchid/restored`], { stdio: "ignore" });
    execGit(["-C", root, "update-ref", ref, commit], { stdio: "ignore" });
    execGit(["-C", root, "update-ref", "-d", "refs/orchid/restored"], { stdio: "ignore" });
}
/** Worktrees backed up so far (their keys). */
export function snapshotKeys(root) {
    const dir = path.join(backupDir(root), "refs", "snapshots");
    try {
        return readdirSync(dir);
    }
    catch {
        const out = existsSync(backupDir(root)) ? bgit(root, ["for-each-ref", "--format=%(refname)", "refs/snapshots/"]) : "";
        return [...new Set((out ? out.split("\n") : []).map((r) => r.split("/")[2]))];
    }
}
/** What a snapshot holds that its HEAD does not: modified (M), deleted (D) and new, never committed (A). */
export function snapshotChanges(root, commit) {
    // One git: against its parent, or (--root) every file added when it has none.
    const out = bgit(root, ["diff-tree", "-r", "--no-renames", "--no-commit-id", "--name-status", "--root", commit]);
    return (out ? out.split("\n") : []).map((l) => {
        const [s, p] = l.split("\t");
        return { path: p, status: (s === "D" ? "D" : s === "A" ? "A" : "M") };
    });
}
/** The branch a worktree has checked out, read from its HEAD file. */
export function worktreeBranch(worktree) {
    try {
        const dot = path.join(worktree, ".git");
        const gitdir = lstatSync(dot).isDirectory() ? dot : path.resolve(worktree, /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, "utf8"))[1].trim());
        return /^ref:\s*refs\/heads\/(\S+)$/.exec(readFileSync(path.join(gitdir, "HEAD"), "utf8").trim())?.[1];
    }
    catch {
        return undefined;
    }
}
/** The agents' clones beside the project (src/git/admin.ts), by snapshot key. */
export function clonePlaces(root) {
    const out = new Map();
    for (const area of [`${path.basename(root)}-worktrees`, `${path.basename(root)}-checks`]) {
        const dir = path.join(path.dirname(root), area);
        let names = [];
        try {
            names = readdirSync(dir);
        }
        catch {
            continue;
        }
        for (const n of names) {
            try {
                if (lstatSync(path.join(dir, n, ".git")).isDirectory())
                    out.set(worktreeKey(path.join(dir, n)), path.join(dir, n));
            }
            catch {
                // Not a clone.
            }
        }
    }
    return out;
}
/** A clone's branches, read through its mirror (never git in the clone): `refs/places/<key>/heads/<b>`. */
function cloneTips(root, key, place) {
    const p = agentPlaceOf(place);
    if (!p)
        return {};
    let mirror;
    try {
        mirror = syncMirror(p);
    }
    catch {
        return {};
    }
    const lines = listRefs(mirror, ["refs/heads"], () => execGit(["--git-dir", mirror, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"], { encoding: "utf8" }).trim());
    return Object.fromEntries((lines ? lines.split("\n") : []).map((l) => l.split(" ")).map(([sha, ref]) => [`refs/places/${key}/${ref.slice(5)}`, sha]));
}
/** Every branch and tag tip of the main repository now, and every branch of the agents' clones. */
export function currentTips(root) {
    const lines = listRefs(path.join(root, ".git"), ["refs/heads", "refs/tags"], () => execGit(["-C", root, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags"], { encoding: "utf8" }).trim());
    const out = Object.fromEntries((lines ? lines.split("\n") : []).map((l) => l.split(" ")).map(([sha, ref]) => [ref, sha]));
    for (const [key, place] of clonePlaces(root))
        Object.assign(out, cloneTips(root, key, place));
    return out;
}
/**
 * Git processes are the cost of a snapshot (#284, #193): every agent command snapshots every
 * place, each git a synchronous spawn that blocks the daemon, and slow to start on Windows. Two
 * caches spare the git whose answer cannot have changed. Both live in this process's memory only,
 * and both are checked against the files git itself writes, so a change made by anyone (another
 * Orchid process, the owner's git, an agent's git in its clone) is seen:
 *
 * - `refLists`: a repository's `for-each-ref` output (the main repository's branches and tags, a
 *   mirror's branches), kept with a stamp of its ref files (HEAD, packed-refs, the loose refs
 *   asked for, reftable): size, mtime and inode of each. Git writes a ref by renaming a lock file
 *   over it, so every ref write changes the stamp; any difference asks git again. It feeds only
 *   saveTips and currentTips (what backup.git keeps), never a permission check: the head the
 *   destructive-command checks use is read fresh for each command (src/supervisor/sandboxing.ts).
 * - `indexTrees`: the tree `write-tree` gave for a snapshot index, kept with the index file's
 *   stamp (size, mtime, inode and git's own checksum at its end). `add -A` runs every time and
 *   rewrites the index whenever the worktree differs from it, so an unchanged stamp means the same
 *   tree. Dropped, with the indexes themselves, when pruneBackups lets git delete objects.
 */
const refLists = new Map();
const indexTrees = new Map();
/** A stamp of the ref files in `gitdir` that `prefixes` (refs/heads, refs/tags) can live in. */
function refsStamp(gitdir, prefixes) {
    const parts = [];
    const walk = (p) => {
        try {
            const s = lstatSync(p);
            parts.push(`${p}:${s.mtimeMs}:${s.size}:${s.ino}`);
            if (s.isDirectory())
                for (const n of readdirSync(p).sort())
                    walk(path.join(p, n));
        }
        catch {
            parts.push(`${p}:-`);
        }
    };
    for (const f of ["HEAD", "packed-refs", "reftable", ...prefixes])
        walk(path.join(gitdir, f));
    return parts.join("|");
}
/** `list()` (a for-each-ref of `prefixes` in `gitdir`), or its last answer when no ref file there changed. */
function listRefs(gitdir, prefixes, list) {
    const key = `${gitdir}\0${prefixes.join(" ")}`;
    const stamp = refsStamp(gitdir, prefixes);
    const hit = refLists.get(key);
    if (hit && hit.stamp === stamp)
        return hit.lines;
    const lines = list();
    // Stamped before git ran: a ref written while it ran makes the next call ask again.
    refLists.set(key, { stamp, lines });
    return lines;
}
/** A stamp of an index file: its size, mtime, inode and the checksum git writes at its end. Undefined when there is none to trust. */
function indexStamp(file) {
    let fd;
    try {
        fd = openSync(file, "r");
        const s = fstatSync(fd);
        if (s.size < 64)
            return undefined;
        const tail = Buffer.alloc(32);
        readSync(fd, tail, 0, 32, s.size - 32);
        // index.skipHash (feature.manyFiles) writes no checksum: then the stamp is not enough.
        if (tail.subarray(12).every((b) => b === 0))
            return undefined;
        return `${s.size}:${s.mtimeMs}:${s.ino}:${tail.toString("hex")}`;
    }
    catch {
        return undefined;
    }
    finally {
        if (fd !== undefined)
            closeSync(fd);
    }
}
/** Forget every cached answer (tests; and pruneBackups, which lets git delete objects). */
export function forgetGitCaches() {
    refLists.clear();
    indexTrees.clear();
}
