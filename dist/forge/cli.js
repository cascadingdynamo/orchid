import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { GITHUB_LOGIN_VARS, GITHUB_TOKEN_VAR, orchidEnvFile, readEnvFile } from "../setup/env.js";
import { LINE_BREAK } from "../text/lines.js";
import { urlAccepted } from "../git/remote-url.js";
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
export const execRunner = async (bin, args) => (await exec(bin, args, { maxBuffer: 20 * 1024 * 1024, env: forgeEnv(bin) })).stdout;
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
 */
export function gitCredentialEnv(args, env, remoteUrl) {
    const [subcommand, ...rest] = args;
    if (!subcommand || !NETWORK_GIT.has(subcommand))
        return {};
    const remote = rest.find((a) => !a.startsWith("-"));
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
