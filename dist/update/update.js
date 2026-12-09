import { spawnGit } from "../git/daemon-git.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultJobsDbPath } from "../jobs/queue.js";
import { BESIDE_JOBS_DB } from "../setup/user-paths.js";
import { outsideProjects } from "../setup/empty-dir.js";
import { GIT_OUTPUT } from "../text/lines.js";
import { programPath } from "../fs/program.js";
export const realShell = {
    run(cmd, args, cwd, env) {
        const options = { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15 * 60_000 };
        // git goes through the one safe runner (src/git/daemon-git.ts), like every git Orchid starts;
        // anything else by its absolute path (src/fs/program.ts), never one found in `cwd` (#237).
        if (cmd === "git") {
            const r = spawnGit(args, options);
            return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error?.message ?? "") };
        }
        let program;
        try {
            program = programPath(cmd);
        }
        catch (err) {
            return { code: 1, stdout: "", stderr: err.message };
        }
        const r = spawnSync(program, args, options);
        return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error?.message ?? "") };
    },
};
/** The daemon exits with this code to ask its keeper for a restart (75: try again). */
export const RESTART_CODE = 75;
/** Where Orchid itself is checked out: two levels above this file in src/ or dist/. */
export function orchidRoot() {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}
/** Machine-wide Orchid state, next to the jobs queue. */
export function orchidHome(env = process.env) {
    return path.dirname(defaultJobsDbPath(env));
}
export function updateStateFile(env = process.env) {
    return path.join(orchidHome(env), BESIDE_JOBS_DB.update);
}
export function readUpdateState(env = process.env) {
    const file = updateStateFile(env);
    if (!existsSync(file))
        return undefined;
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    }
    catch {
        return undefined;
    }
}
export function writeUpdateState(state, env = process.env) {
    const file = updateStateFile(env);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify(state, null, 2) + "\n");
    renameSync(file + ".tmp", file);
}
function must(shell, cmd, args, cwd, what) {
    const r = shell.run(cmd, args, cwd);
    if (r.code !== 0)
        throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().split(GIT_OUTPUT).slice(-5).join("\n")}`);
    return r.stdout.trim();
}
/** Files that need neither a build nor a restart when they change. */
const NO_RESTART = [/^plugin\//, /^docs\//, /\.md$/, /^\.claude-plugin\//];
/** Fetch and compare. Throws when the checkout has local changes or commits origin does not have. */
export function planUpdate(shell, root, ref = "origin/main") {
    const dirty = must(shell, "git", ["status", "--porcelain", "--untracked-files=no"], root, "git status");
    if (dirty)
        throw new Error(`The Orchid checkout at ${root} has uncommitted changes; commit or stash them first:\n${dirty}`);
    const isTag = !ref.includes("/");
    if (isTag)
        must(shell, "git", ["fetch", "-q", "origin", `refs/tags/${ref}:refs/tags/${ref}`], root, "git fetch");
    else {
        const [remote, ...branch] = ref.split("/");
        must(shell, "git", ["fetch", remote, branch.join("/")], root, "git fetch");
    }
    const from = must(shell, "git", ["rev-parse", "HEAD"], root, "git rev-parse");
    const to = must(shell, "git", ["rev-parse", `${ref}^{commit}`], root, "git rev-parse");
    const tag = isTag ? ref : undefined;
    if (from === to)
        return { kind: "checkout", tag, root, from, to, ref, commits: [], files: [], upToDate: true, schemaChanged: false, pluginOnly: false };
    if (shell.run("git", ["merge-base", "--is-ancestor", from, to], root).code !== 0) {
        throw new Error(`The Orchid checkout has commits that ${ref} does not (${from.slice(0, 7)}). Orchid only fast-forwards; sort the branch out by hand.`);
    }
    const commits = must(shell, "git", ["log", "--oneline", `${from}..${to}`], root, "git log").split(GIT_OUTPUT).filter(Boolean);
    const files = must(shell, "git", ["diff", "--name-only", from, to], root, "git diff").split(GIT_OUTPUT).filter(Boolean);
    return {
        kind: "checkout",
        tag,
        root,
        from,
        to,
        ref,
        commits,
        files,
        upToDate: false,
        schemaChanged: files.includes("src/ledger/schema.ts"),
        pluginOnly: files.length > 0 && files.every((f) => NO_RESTART.some((re) => re.test(f))),
    };
}
/**
 * Install and smoke test the checkout as it is now. Throws on the first failure. There is no build
 * step: dist/ is committed (a `prepare` script would break git installs), and an older commit
 * without a committed dist/ builds it in its own `prepare` during `npm install`.
 */
function installAndSmoke(shell, root, expectSha, log) {
    log.push("npm install");
    must(shell, "npm", ["install", "--no-audit", "--no-fund"], root, "npm install");
    log.push("smoke test: orchid --version");
    const out = must(shell, process.execPath, [path.join(root, "dist", "cli", "main.js"), "--version"], root, "smoke test (orchid --version)");
    if (!out.includes(expectSha.slice(0, 7)))
        throw new Error(`smoke test: the new build reports "${out}", not ${expectSha.slice(0, 7)}`);
}
/** Fast-forward to the plan's target, install and smoke test; on failure go back to where it was. */
export function applyUpdate(shell, plan) {
    if (plan.kind === "npm")
        return applyNpmUpdate(shell, plan.root, plan.from, plan.to);
    const log = [];
    try {
        log.push(`git merge --ff-only ${plan.to.slice(0, 7)}`);
        must(shell, "git", ["merge", "--ff-only", plan.to], plan.root, "git merge --ff-only");
        if (!plan.pluginOnly)
            installAndSmoke(shell, plan.root, plan.to, log);
        return { ok: true, log };
    }
    catch (err) {
        const error = err.message;
        log.push(`failed: ${error}`);
        const back = rollback(shell, plan.root, plan.from, plan.pluginOnly);
        log.push(...back.log);
        return { ok: false, error, rolledBack: back.ok, log };
    }
}
/** A global npm install moves by reinstalling from the repository at the release tag, then checks the version it reports. */
function applyNpmUpdate(shell, root, from, to) {
    const log = [];
    const install = (tag) => {
        log.push(`npm install -g ${ORCHID_SOURCE}#${tag}`);
        must(shell, "npm", ["install", "-g", "--no-audit", "--no-fund", `${ORCHID_SOURCE}#${tag}`], root, "npm install -g");
        log.push("smoke test: orchid --version");
        const out = must(shell, "orchid", ["--version"], root, "smoke test (orchid --version)");
        if (!out.startsWith(tag.replace(/^v/, "")))
            throw new Error(`smoke test: the new install reports "${out}", not ${tag}`);
    };
    try {
        install(to);
        return { ok: true, log };
    }
    catch (err) {
        const error = err.message;
        log.push(`failed: ${error}`);
        try {
            install(from);
            return { ok: false, error, rolledBack: true, log };
        }
        catch (back) {
            log.push(`rollback failed: ${back.message}`);
            return { ok: false, error, rolledBack: false, log };
        }
    }
}
/** Put the checkout back on `sha`, reinstall and smoke test it. */
export function rollback(shell, root, sha, skipBuild = false) {
    const log = [`rollback: git reset --keep ${sha.slice(0, 7)}`];
    try {
        must(shell, "git", ["reset", "--keep", sha], root, "git reset --keep");
        if (!skipBuild)
            installAndSmoke(shell, root, sha, log);
        return { ok: true, log };
    }
    catch (err) {
        log.push(`rollback failed: ${err.message}`);
        return { ok: false, error: err.message, log };
    }
}
/** A short text for `orchid update --check` and the alerts. */
export function describePlan(plan) {
    const short = (x) => (/^v?\d+\.\d+/.test(x) ? x : x.slice(0, 7));
    if (plan.upToDate)
        return `Orchid is up to date (${plan.tag ?? short(plan.from)}).`;
    if (plan.kind === "npm")
        return `Orchid ${plan.from} → ${plan.to} (a global npm install: it reinstalls from ${ORCHID_SOURCE}#${plan.to} and checks the version).`;
    return [
        `Orchid ${plan.from.slice(0, 7)} → ${plan.tag ?? plan.to.slice(0, 7)} (${plan.commits.length} commit(s)):`,
        ...plan.commits.slice(0, 15).map((c) => `  ${c}`),
        ...(plan.commits.length > 15 ? [`  … and ${plan.commits.length - 15} more`] : []),
        plan.pluginOnly ? "Only the plugin or docs change: no build or restart; running sessions reload the plugin when idle." : "",
        plan.schemaChanged ? "The ledger schema changes. The new version backs up each ledger, then migrates it; this needs --allow-migration." : "",
    ]
        .filter(Boolean)
        .join("\n");
}
/** The daemon's keeper, if one is running: { pid } in daemon.json, checked for life. */
export function runningKeeper(env = process.env, alive = isAlive) {
    const file = path.join(orchidHome(env), BESIDE_JOBS_DB.daemon);
    if (!existsSync(file))
        return undefined;
    try {
        const { pid } = JSON.parse(readFileSync(file, "utf8"));
        return Number.isInteger(pid) && alive(pid) ? pid : undefined;
    }
    catch {
        return undefined;
    }
}
export function writeKeeperPid(pid, env = process.env) {
    mkdirSync(orchidHome(env), { recursive: true });
    writeFileSync(path.join(orchidHome(env), BESIDE_JOBS_DB.daemon), JSON.stringify({ pid, startedAt: new Date().toISOString() }) + "\n");
}
function isAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
// ---------------------------------------------------------------------------------------------
// Releases: what to update to, and noticing a new one
/** Where Orchid's releases come from. */
export const ORCHID_SOURCE = "github:cascadingdynamo/orchid";
export const ORCHID_URL = "https://github.com/cascadingdynamo/orchid";
/** A git checkout updates with git; anything else (a global npm install) by reinstalling. */
export function installKind(root) {
    return existsSync(path.join(root, ".git")) ? "checkout" : "npm";
}
/** The version this install reports in its package.json. */
export function installedVersion(root) {
    try {
        return JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
    }
    catch {
        return undefined;
    }
}
const SEMVER = /^v(\d+)\.(\d+)\.(\d+)$/;
export function compareTags(a, b) {
    const x = SEMVER.exec(a).slice(1).map(Number);
    const y = SEMVER.exec(b).slice(1).map(Number);
    for (let i = 0; i < 3; i++)
        if (x[i] !== y[i])
            return x[i] - y[i];
    return 0;
}
/** Final release tags (vX.Y.Z, no prerelease suffix) on Orchid's remote, oldest first. */
export function remoteReleaseTags(shell, root) {
    const kind = installKind(root);
    const remote = kind === "checkout" ? shell.run("git", ["remote", "get-url", "origin"], root).stdout.trim() || `${ORCHID_URL}.git` : `${ORCHID_URL}.git`;
    // An install is not a repository: ls-remote runs outside every project (#184), so no config planted above the temp folder (a credential helper, core.sshCommand) runs.
    const outside = kind === "checkout" ? undefined : outsideProjects();
    const r = outside ? shell.run("git", ["ls-remote", "--tags", "--refs", remote], outside.cwd, outside.env) : shell.run("git", ["ls-remote", "--tags", "--refs", remote], root);
    if (r.code !== 0)
        throw new Error(`Could not list Orchid's releases (${(r.stderr || r.stdout).trim().split(GIT_OUTPUT)[0]}).`);
    return r.stdout
        .split(GIT_OUTPUT)
        .map((l) => l.split("\t")[1]?.replace("refs/tags/", "") ?? "")
        .filter((t) => SEMVER.test(t))
        .sort(compareTags);
}
/** The ref `orchid update` moves to by default: the newest release tag, or origin/main while there are none. */
export function defaultUpdateRef(shell, root) {
    const tags = remoteReleaseTags(shell, root);
    if (tags.length)
        return { ref: tags.at(-1) };
    return { ref: "origin/main", note: "Orchid has no releases yet, so this follows origin/main." };
}
/** An update plan for this install: a git plan for a checkout, a reinstall for an npm install. */
export function planInstallUpdate(shell, root, ref) {
    if (installKind(root) === "checkout")
        return planUpdate(shell, root, ref);
    if (ref.includes("/"))
        throw new Error(`An npm install follows releases only; ${ref} is a branch. Give a release tag (such as v0.2.0), or use a git checkout of Orchid.`);
    const current = `v${installedVersion(root) ?? "0.0.0"}`;
    const upToDate = SEMVER.test(current) && SEMVER.test(ref) && compareTags(current, ref) >= 0;
    return { kind: "npm", tag: ref, root, from: current, to: ref, ref, commits: [], files: [], upToDate, schemaChanged: false, pluginOnly: false };
}
const checkFile = (env) => path.join(orchidHome(env), BESIDE_JOBS_DB.updateCheck);
export function readUpdateCheck(env = process.env) {
    try {
        return JSON.parse(readFileSync(checkFile(env), "utf8"));
    }
    catch {
        return undefined;
    }
}
/** Look for a newer release, at most once per `everyMs` (a day by default); the result is kept machine-wide. */
export function checkForUpdate(shell, root, env = process.env, now = Date.now(), everyMs = 86_400_000) {
    const last = readUpdateCheck(env);
    if (last && now - Date.parse(last.checkedAt) < everyMs)
        return last;
    const current = `v${installedVersion(root) ?? "0.0.0"}`;
    let result;
    try {
        const latest = remoteReleaseTags(shell, root).at(-1);
        const available = Boolean(latest && SEMVER.test(current) && compareTags(latest, current) > 0);
        result = { checkedAt: new Date(now).toISOString(), current, latest, available, url: latest ? `${ORCHID_URL}/releases/tag/${latest}` : undefined };
    }
    catch (err) {
        result = { checkedAt: new Date(now).toISOString(), current, available: false, error: err.message };
    }
    mkdirSync(orchidHome(env), { recursive: true });
    writeFileSync(checkFile(env), JSON.stringify(result, null, 2) + "\n");
    return result;
}
