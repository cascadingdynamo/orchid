import { agentPlaceOf, agentRepoGit, cloneProblem, execGit, HARDENED_FETCH, mirrorDir, syncMirror } from "../git/daemon-git.js";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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
/** The ledger event a hook writes when a snapshot fails, told once (src/supervisor/sandboxing.ts snapshotFailed); chat posts it in #alerts. */
export const BACKUP_FAILED = "backup.failed";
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
 * core.autocrlf would change the bytes a snapshot stores and writes back. It runs in the project
 * root, never where the process happens to be (a hook's or the orchestrator's place, PR #283
 * round 5): with GIT_DIR named, the root's own repository is not read, and a path is relative to
 * the work tree's top (GIT_WORK_TREE, the root being outside it).
 */
function bgit(root, args, extra = {}, input, run = execGit) {
    const env = {};
    for (const [k, v] of Object.entries(process.env))
        if (!k.startsWith("GIT_"))
            env[k] = v;
    return run(args, {
        cwd: root,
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
    execGit(["init", "-q", "--bare", dir], { cwd: root, stdio: "ignore" });
    bgit(root, ["config", "core.hooksPath", "/dev/null"]);
    bgit(root, ["config", "gc.auto", "0"]);
}
/** The commit a worktree's HEAD names, read from files (never by running git in the worktree). */
export function worktreeHead(root, worktree) {
    const place = agentPlaceOf(worktree);
    if (place && place.place === path.resolve(worktree)) {
        try {
            if (lstatSync(path.join(worktree, ".git")).isDirectory())
                return execGit(["-C", worktree, "rev-parse", "--verify", "-q", "HEAD^{commit}"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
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
        return execGit(["-C", root, "rev-parse", "--verify", "-q", `${ref}^{commit}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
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
/** The latest snapshot ref of a worktree, with its tree. */
export function latestSnapshot(root, key, before = Infinity) {
    if (!existsSync(backupDir(root)))
        return undefined;
    const out = bgit(root, ["for-each-ref", "--format=%(objectname) %(refname)", `refs/snapshots/${key}/`]);
    const all = (out ? out.split("\n") : [])
        .map((l) => {
        const [commit, ref] = l.split(" ");
        // A second snapshot in the same second is `<stamp>-<n>`: same time, later.
        const [, at, n] = /^(.*?)(?:-(\d+))?$/.exec(ref.split("/").pop());
        return { ref: ref, commit: commit, at: fromStamp(at), n: Number(n ?? 1) };
    })
        .filter((s) => s.at <= before)
        .sort((a, b) => a.at - b.at || a.n - b.n)
        .map(({ ref, commit, at }) => ({ ref, commit, at }));
    return all.at(-1);
}
/**
 * Snapshot a worktree's files into backup.git: its HEAD commit (fetched in) as the parent, the
 * working tree, untracked files that are not ignored included, as the tree. Skipped when the tree
 * is the same as the last snapshot's, unless `force` (an undo point always gets its own ref).
 */
export function snapshotWorktree(root, worktree, options = {}) {
    if (!existsSync(worktree))
        return undefined;
    ensureBackup(root);
    const now = options.now ?? new Date();
    const key = worktreeKey(worktree);
    // saveTips copies every branch tip in first; a detached HEAD on a commit no branch holds has no parent here.
    let head = worktreeHead(root, worktree);
    if (head) {
        try {
            bgit(root, ["cat-file", "-e", `${head}^{commit}`]);
        }
        catch {
            head = undefined;
        }
    }
    // A persistent index per worktree keeps `add -A` fast (git reuses the stat data of unchanged files).
    const indexDir = path.join(backupDir(root), "orchid-index");
    mkdirSync(indexDir, { recursive: true });
    const work = { GIT_WORK_TREE: worktree, GIT_INDEX_FILE: path.join(indexDir, key) };
    const max = (options.maxFileMb ?? DEFAULT_BACKUPS.maxFileMb) * 1024 * 1024;
    // Gitlinks are dropped from Orchid's own index first, read again on every snapshot (PR #283 round
    // 5): git compares none, an ignored one cannot make `add` fail on its exclusion, and a nested
    // repository replaced by plain files is snapshotted again.
    dropGitlinks(root, work);
    const candidates = bgit(root, ["ls-files", "-z", "--full-name", "--others", "--modified", "--exclude-standard", "--", ":(top)"], work)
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
    // The worktree's own .git file is not work to keep, nor is a nested repository (ls-files lists
    // one as `dir/`): its files are its own repository's, and git would keep only a gitlink, which
    // later snapshots leave out (Orchid's git compares no gitlink, src/git/daemon-git.ts noNestedRepos).
    const nested = candidates.filter((f) => f.endsWith("/")).map((f) => f.slice(0, -1));
    const add = () => {
        bgit(root, ["add", "-A", "--", ":(top)", ":(top,exclude,literal).git", ...[...skipped, ...nested].map((f) => `:(top,exclude,literal)${f}`)], work);
        return bgit(root, ["write-tree"], work);
    };
    let tree;
    try {
        tree = add();
    }
    catch {
        // The index is only a cache of file stats: one that names objects a prune or a failed snapshot
        // left behind would fail every snapshot from now on, so it is made again from the files.
        rmSync(work.GIT_INDEX_FILE, { force: true });
        tree = add();
    }
    const last = latestSnapshot(root, key);
    if (last && !options.force && bgit(root, ["rev-parse", `${last.commit}^{tree}`]) === tree) {
        return { ref: last.ref, commit: last.commit, tree, skipped, stored: false };
    }
    const message = [`snapshot ${worktree} ${now.toISOString()}${options.label ? ` (${options.label})` : ""}`, ...(skipped.length ? ["", `Left out (over ${options.maxFileMb ?? DEFAULT_BACKUPS.maxFileMb} MB): ${skipped.join(", ")}`] : [])].join("\n");
    const commit = bgit(root, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message], { GIT_AUTHOR_NAME: "Orchid", GIT_AUTHOR_EMAIL: "orchid@localhost", GIT_COMMITTER_NAME: "Orchid", GIT_COMMITTER_EMAIL: "orchid@localhost" });
    let at = stamp(now);
    let ref = `refs/snapshots/${key}/${at}`;
    for (let n = 2; refExists(root, ref); n++)
        ref = `refs/snapshots/${key}/${at}-${n}`;
    bgit(root, ["update-ref", ref, commit]);
    return { ref, commit, tree, skipped, stored: true };
}
/**
 * Take every gitlink out of a snapshot index (`work`'s GIT_INDEX_FILE). Read and written as data,
 * with no work tree: `ls-files --stage` and `update-index --index-info` compare nothing, so no git
 * starts in a nested repository.
 */
function dropGitlinks(root, work) {
    if (!existsSync(work.GIT_INDEX_FILE))
        return;
    const index = { GIT_INDEX_FILE: work.GIT_INDEX_FILE };
    // "160000 <id> <stage>\t<path>": removed by mode 0 with a null id of the same length.
    const gitlinks = bgit(root, ["ls-files", "-z", "--stage"], index)
        .split("\0")
        .filter((e) => e.startsWith("160000 "));
    if (!gitlinks.length)
        return;
    const removals = gitlinks.map((e) => `0 ${"0".repeat(e.split(" ")[1].length)}\t${e.slice(e.indexOf("\t") + 1)}\0`);
    bgit(root, ["update-index", "-z", "--index-info"], index, removals.join(""));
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
    // A worktree with no snapshot left keeps no index: its objects are gone with them.
    const left = bgit(root, ["for-each-ref", "--format=%(refname)", "refs/snapshots/"]);
    const kept = new Set((left ? left.split("\n") : []).map((r) => r.split("/")[2]));
    const indexDir = path.join(backupDir(root), "orchid-index");
    for (const key of existsSync(indexDir) ? readdirSync(indexDir) : [])
        if (!key.startsWith("restore-") && !kept.has(key))
            rmSync(path.join(indexDir, key), { force: true });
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
        // Into the clone, through the one hardened entry (#317): its receive-pack runs no hook, gc or maintenance of the clone's.
        bgit(root, [...HARDENED_FETCH, "push", "-q", "--no-verify", path.join(place, ".git"), `+${commit}:refs/heads/${m[2]}`], {}, undefined, agentRepoGit);
        return;
    }
    execGit(["-C", root, "fetch", "-q", "--no-tags", "--no-write-fetch-head", backupDir(root), `+${commit}:refs/orchid/restored`], { cwd: root, stdio: "ignore" });
    execGit(["-C", root, "update-ref", ref, commit], { cwd: root, stdio: "ignore" });
    execGit(["-C", root, "update-ref", "-d", "refs/orchid/restored"], { cwd: root, stdio: "ignore" });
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
    let parent = "";
    try {
        parent = bgit(root, ["rev-parse", "--verify", "-q", `${commit}^`]);
    }
    catch {
        parent = "";
    }
    const out = parent
        ? bgit(root, ["diff-tree", "-r", "--no-renames", "--name-status", parent, commit])
        : bgit(root, ["ls-tree", "-r", "--name-only", commit])
            .split("\n")
            .filter(Boolean)
            .map((p) => `A\t${p}`)
            .join("\n");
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
    const lines = execGit(["--git-dir", mirror, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"], { cwd: root, encoding: "utf8" }).trim();
    return Object.fromEntries((lines ? lines.split("\n") : []).map((l) => l.split(" ")).map(([sha, ref]) => [`refs/places/${key}/${ref.slice(5)}`, sha]));
}
/** Every branch and tag tip of the main repository now, and every branch of the agents' clones. */
export function currentTips(root) {
    const lines = execGit(["-C", root, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags"], { cwd: root, encoding: "utf8" }).trim();
    const out = Object.fromEntries((lines ? lines.split("\n") : []).map((l) => l.split(" ")).map(([sha, ref]) => [ref, sha]));
    for (const [key, place] of clonePlaces(root))
        Object.assign(out, cloneTips(root, key, place));
    return out;
}
