import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { GITHUB_LOGIN_VARS, GITHUB_TOKEN_VAR, orchidEnvFile, readEnvFile } from "../setup/env.js";
import { LINE_BREAK } from "../text/lines.js";
import { urlAccepted } from "../git/remote-url.js";
import { parseGitArgs } from "../authority/git-args.js";
import { programPath } from "../fs/program.js";
import { noAnswer } from "../process/deadline.js";
import { ownGroup, stopLeftovers } from "../shell/process-tree.js";
// The supervisor removes every GitHub login variable from agent sessions (SECRET_VARS); a gh given
// Orchid's token drops the others too, so it cannot fall back on a wider login.
export { GITHUB_LOGIN_VARS, GITHUB_TOKEN_VAR };
/** The narrow GitHub token from the secrets file, or undefined. Read each time, so one added later is used without a restart. */
export function githubToken(env = process.env) {
    return readEnvFile(orchidEnvFile(env))[GITHUB_TOKEN_VAR]?.trim() || undefined;
}
const isGh = (bin) => path.basename(bin).replace(/\.exe$/i, "") === "gh";
/** The environment a forge CLI runs with: gh gets the token as GH_TOKEN when there is one. */
export function forgeEnv(bin, env = process.env) {
    const out = { ...env };
    delete out[GITHUB_TOKEN_VAR];
    const token = isGh(bin) ? githubToken(env) : undefined;
    if (token) {
        for (const k of GITHUB_LOGIN_VARS)
            delete out[k];
        out.GH_TOKEN = token;
    }
    return out;
}
const exec = promisify(execFile);
// By its absolute path (src/fs/program.ts): never a gh found in the folder it runs in (#237).
export const execRunner = async (bin, args) => (await exec(programPath(bin), args, { maxBuffer: 20 * 1024 * 1024, env: forgeEnv(bin) })).stdout;
/**
 * execRunner with a deadline (#526): a CLI that has not answered in `ms` is stopped with SIGKILL
 * (a stuck one may ignore SIGTERM) and the call fails with plain words naming it. What it started
 * goes too (src/shell/process-tree.ts), as with git: on POSIX with no terminal it runs in a process
 * group of its own, stopped whole; in a terminal it stays in Orchid's group, so a Ctrl+C reaches it
 * (a background pass's gh would otherwise hold the stop until its deadline), and what it started is
 * not waited for; on Windows its descendants are found and stopped. The start path's forge calls
 * (startDeadlineMs) and the background passes' (passDeadlineMs, #686) run through this, so a
 * stalled network or a stuck gh never holds the start, nor stops a pass for good.
 */
export const timedRunner = (ms) => (bin, args) => new Promise((resolve, reject) => {
    // spawn, not execFile: execFile drops `detached`, so it can't give the CLI a group of its own.
    const group = ownGroup();
    const startedAt = Date.now();
    const child = spawn(programPath(bin), args, { env: forgeEnv(bin), detached: group, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out = [];
    const err = [];
    let size = 0;
    let stopped;
    const closePipes = () => {
        const left = stopLeftovers(child.pid, startedAt, group);
        if (!left.gone)
            stopped = `${stopped} (${left.note})`;
        // A child left running may hold the output open: the call answers now, not when it ends.
        child.stdout.destroy();
        child.stderr.destroy();
    };
    const stop = (why) => {
        if (stopped)
            return;
        stopped = why;
        // A wrapper may already have exited while a descendant holds its output open. In
        // that case there is no second exit event to wait for. Otherwise reap it first so
        // stopLeftovers can check that the whole group is gone.
        if (child.exitCode !== null || child.signalCode !== null)
            return closePipes();
        child.once("exit", closePipes);
        child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop(`${noAnswer(`${path.basename(bin)} ${args.join(" ")}`, ms)}; Orchid stopped it`), ms);
    const take = (into) => (d) => {
        if (stopped)
            return;
        into.push(d);
        size += d.length;
        if (size > 20 * 1024 * 1024)
            stop(`${path.basename(bin)} ${args.join(" ")} wrote more than 20 MB; Orchid stopped it`);
    };
    child.stdout.on("data", take(out));
    child.stderr.on("data", take(err));
    child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
    });
    child.on("close", (code, signal) => {
        clearTimeout(timer);
        const stdout = Buffer.concat(out).toString("utf8");
        const stderr = Buffer.concat(err).toString("utf8");
        if (stopped)
            return reject(new Error(stopped));
        if (code === 0)
            return resolve(stdout);
        // The shape execFile's error has, which callers read (stderr for a 404).
        reject(Object.assign(new Error(`Command failed: ${bin} ${args.join(" ")}\n${stderr}`), { code, signal, stdout, stderr }));
    });
});
/** Run a forge CLI through a synchronous runner, with the same environment as execRunner. */
export function runForgeSync(shell, bin, args, cwd, env = process.env) {
    return shell.run(bin, args, cwd, forgeEnv(bin, env));
}
/** git subcommands that talk to a remote, and so may need the GitHub login. */
const NETWORK_GIT = new Set(["push", "fetch", "pull", "ls-remote", "clone"]);
/**
 * The credential helper Orchid gives git for github.com: it prints the token from git's own
 * environment, so the token is never in an argument or a config file. It answers only `get`.
 */
export const GIT_CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$${GITHUB_TOKEN_VAR}"; }; f`;
/** Whether `url` is GitHub over https, exactly: https://github.com on the default port. */
export function isGitHubHttps(url) {
    // WHATWG URL drops a tab, CR or LF where git keeps it: the judge refuses those first (#317).
    if (!url || !urlAccepted(url))
        return false;
    // Other readers take `github.com\\@evil` or a percent-encoded or fullwidth host as github.com
    // (#341): a `\\` or `%` anywhere before the path is refused, whatever WHATWG URL makes of it.
    const authority = /^[^:]*:\/\/([^/?#]*)/.exec(url)?.[1] ?? "";
    if (/[\\%]/.test(authority) || /[^\x21-\x7e]/.test(authority))
        return false;
    try {
        const u = new URL(url);
        return u.protocol === "https:" && u.hostname === "github.com" && u.port === "";
    }
    catch {
        return false;
    }
}
/**
 * What git running `args` (from its subcommand on) needs added to `env` to push and fetch over
 * https with Orchid's token: the helper above as command-line config (after any the environment
 * already has, and after an empty value that clears the owner's own helpers for github.com, so no
 * wider login is used or stored), and the token itself. Only for a subcommand that talks to a
 * remote, and only when the remote it names leads to https://github.com, as `remoteUrl` resolves
 * it (git's own answer, insteadOf and the push URL applied): an ssh remote, another host or a
 * local path gets nothing, and so does git that names no remote. Nothing without a token. Only
 * src/git/daemon-git.ts calls this (a test checks).
 *
 * The remote is the first plain word as git reads the subcommand's options (src/authority/git-args.ts),
 * so an option's value (`fetch --depth 1 origin`) is never taken for it (#201). With `--repo`,
 * `--upload-pack`, `--receive-pack` or `--exec`, git would push to or run something other than
 * the word judged: no token.
 */
export function gitCredentialEnv(args, env, remoteUrl) {
    const [subcommand, ...rest] = args;
    if (!subcommand || !NETWORK_GIT.has(subcommand))
        return {};
    const read = parseGitArgs(rest, subcommand);
    // git takes an unambiguous prefix of a long option (`--rep=x` for `--repo=x`): a prefix counts too.
    const elsewhere = (name) => name.startsWith("--") && name.length > 3 && ["--repo", "--upload-pack", "--receive-pack", "--exec"].some((o) => o.startsWith(name));
    if (read.options.some((o) => elsewhere(o.name)))
        return {};
    const remote = read.plain[0];
    if (!remote)
        return {};
    const token = githubToken(env);
    if (!token)
        return {};
    if (!isGitHubHttps(remoteUrl(remote, subcommand === "push")))
        return {};
    const base = Number(env.GIT_CONFIG_COUNT) || 0;
    const key = "credential.https://github.com.helper";
    return {
        [`GIT_CONFIG_KEY_${base}`]: key,
        [`GIT_CONFIG_VALUE_${base}`]: "",
        [`GIT_CONFIG_KEY_${base + 1}`]: key,
        [`GIT_CONFIG_VALUE_${base + 1}`]: GIT_CREDENTIAL_HELPER,
        GIT_CONFIG_COUNT: String(base + 2),
        [GITHUB_TOKEN_VAR]: token,
    };
}
/** The first line of an error, for notes. */
export const firstLine = (err) => String(err?.message ?? err).split(LINE_BREAK)[0];
