import { spawn, spawnSync } from "node:child_process";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { measureRework } from "../streams/rework.js";
import { programPath } from "../fs/program.js";
import { windowsProgram } from "../shell/system-program.js";
const TAP_COUNT = (name, out) => {
    const all = [...out.matchAll(new RegExp(`^# ${name} (\\d+)\\s*$`, "gm"))];
    return all.length ? Number(all.at(-1)[1]) : null;
};
/** Pass and fail counts from Node's TAP reporter's summary. */
export function tapCounts(out) {
    const passed = TAP_COUNT("pass", out);
    const failed = TAP_COUNT("fail", out);
    const cancelled = TAP_COUNT("cancelled", out) ?? 0;
    return { passed, failed: failed === null ? null : failed + cancelled };
}
/** The environment graded code runs with: PATH and the Node variables, a throwaway home and temp folder. */
export function gradeEnv(parent, home, tmp) {
    const env = { HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
    for (const [k, v] of Object.entries(parent)) {
        if (v === undefined)
            continue;
        if (/^(PATH|NODE_[A-Z0-9_]*)$/i.test(k) && !/TOKEN|SECRET|KEY|AUTH/i.test(k))
            env[k] = v;
        // Windows cannot start processes without these.
        if (process.platform === "win32" && /^(SYSTEMROOT|WINDIR|COMSPEC|PATHEXT)$/i.test(k))
            env[k] = v;
    }
    return env;
}
function killGroup(pid) {
    if (!pid)
        return;
    try {
        if (process.platform === "win32")
            spawnSync(windowsProgram("System32\\taskkill.exe"), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
        else
            process.kill(-pid, "SIGKILL");
    }
    catch {
        // Already gone.
    }
}
/** Run one test command in its own process group; on timeout, and once it ends, the whole group is killed. */
export function runTest(command, cwd, env, timeoutMs) {
    const [cmd, ...args] = command;
    return new Promise((resolve) => {
        let out = "";
        let timedOut = false;
        let settled = false;
        const child = spawn(cmd === "node" ? process.execPath : programPath(cmd), args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        const finish = (exit) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            killGroup(child.pid);
            resolve({ exit: timedOut ? null : exit, ...tapCounts(out), timedOut });
        };
        const timer = setTimeout(() => {
            timedOut = true;
            killGroup(child.pid);
            // A process outside the group may still hold the pipes open: settle without waiting for it.
            setTimeout(() => finish(null), 2000).unref();
        }, timeoutMs);
        child.stdout.setEncoding("utf8").on("data", (d) => {
            if (out.length < 64 * 1024 * 1024)
                out += d;
        });
        child.stderr.resume();
        child.on("error", () => finish(null));
        child.on("close", (code) => finish(code));
    });
}
const SKIP = new Set([".git", ".orchid"]);
function inside(root, p) {
    const rel = path.relative(root, p);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
/**
 * Copy `repo` to `dest`. Links are copied as links, never followed; a link that is absolute or
 * resolves outside the tree is left out, so graded code cannot reach files beside the run through it.
 */
export function copyTree(repo, dest) {
    const root = path.resolve(repo);
    let skippedLinks = 0;
    cpSync(root, dest, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (src) => {
            const abs = path.resolve(src);
            if (abs === root)
                return true;
            if (SKIP.has(path.basename(abs)))
                return false;
            if (!lstatSync(abs).isSymbolicLink())
                return true;
            const target = readlinkSync(abs);
            if (path.isAbsolute(target) || !inside(root, path.resolve(path.dirname(abs), target))) {
                skippedLinks++;
                return false;
            }
            return true;
        },
    });
    return { skippedLinks };
}
export async function gradeRun(task, repo, startCommit, options) {
    const timeoutMs = options.timeoutMs ?? 5 * 60_000;
    const tmp = mkdtempSync(path.join(os.tmpdir(), "orchid-grade-"));
    const tree = path.join(tmp, "tree");
    const home = path.join(tmp, "home");
    const temp = path.join(tmp, "tmp");
    mkdirSync(home);
    mkdirSync(temp);
    const env = gradeEnv(options.env ?? process.env, home, temp);
    try {
        const { skippedLinks } = copyTree(repo, tree);
        const visible = await runTest(task.visibleTest, tree, env, timeoutMs);
        rmSync(path.join(tree, "hidden"), { recursive: true, force: true });
        cpSync(options.hiddenDir, path.join(tree, "hidden"), { recursive: true });
        const hidden = await runTest(task.hiddenTest, tree, env, timeoutMs);
        const regression = task.regressionTest ? await runTest(task.regressionTest, tree, env, timeoutMs) : null;
        const r = startCommit ? measureRework(repo, startCommit, "HEAD") : undefined;
        return {
            verified: hidden.exit === 0 && hidden.failed === 0 && (hidden.passed ?? 0) > 0,
            visible,
            hidden,
            regression,
            rework: r ? { rework: r.rework, total: r.total } : null,
            skippedLinks,
        };
    }
    finally {
        rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
}
