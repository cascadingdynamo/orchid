import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { GITHUB_LOGIN_VARS, GITHUB_TOKEN_VAR, orchidEnvFile, readEnvFile } from "../setup/env.js";

/**
 * The one way Orchid reaches its forge (issue #80): every gh, glab and tea Orchid runs goes through
 * here (a test refuses any other way to start them), and git's pushes and fetches take their GitHub
 * login from here too (src/git/daemon-git.ts). Tests pass a fake CliRunner that records the calls.
 *
 * With no token in the secrets file, each CLI uses its own login (`gh auth login`), as before.
 * With ORCHID_GITHUB_TOKEN set there (a fine-grained token for the one repository), gh gets it as
 * GH_TOKEN and git a credential helper that reads it from git's own environment. The token is read
 * from the secrets file at each call and handed only to the child that needs it: never on a
 * command line, never in the daemon's own environment (which agents' commands and test runs
 * inherit), never in a log.
 */
export type CliRunner = (bin: string, args: string[]) => Promise<string>;

// The supervisor removes every GitHub login variable from agent sessions (SECRET_VARS); a gh given
// Orchid's token drops the others too, so it cannot fall back on a wider login.
export { GITHUB_LOGIN_VARS, GITHUB_TOKEN_VAR };

/** The narrow GitHub token from the secrets file, or undefined. Read each time, so one added later is used without a restart. */
export function githubToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readEnvFile(orchidEnvFile(env))[GITHUB_TOKEN_VAR]?.trim() || undefined;
}

const isGh = (bin: string) => path.basename(bin).replace(/\.exe$/i, "") === "gh";

/** The environment a forge CLI runs with: gh gets the token as GH_TOKEN when there is one. */
export function forgeEnv(bin: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  delete out[GITHUB_TOKEN_VAR];
  const token = isGh(bin) ? githubToken(env) : undefined;
  if (token) {
    for (const k of GITHUB_LOGIN_VARS) delete out[k];
    out.GH_TOKEN = token;
  }
  return out;
}

const exec = promisify(execFile);

export const execRunner: CliRunner = async (bin, args) => (await exec(bin, args, { maxBuffer: 20 * 1024 * 1024, env: forgeEnv(bin) })).stdout;

/** A synchronous runner, as `orchid doctor`'s Shell (src/update/update.ts) is. */
export interface SyncRunner {
  run(cmd: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): { code: number; stdout: string; stderr: string };
}

/** Run a forge CLI through a synchronous runner, with the same environment as execRunner. */
export function runForgeSync(shell: SyncRunner, bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  return shell.run(bin, args, cwd, forgeEnv(bin, env));
}

/** git subcommands that talk to a remote, and so may need the GitHub login. */
const NETWORK_GIT = new Set(["push", "fetch", "pull", "ls-remote", "clone"]);

/**
 * The credential helper Orchid gives git for github.com: it prints the token from git's own
 * environment, so the token is never in an argument or a config file. It answers only `get`.
 */
export const GIT_CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$${GITHUB_TOKEN_VAR}"; }; f`;

/**
 * What git running `subcommand` needs added to `env` to push and fetch over https with Orchid's
 * token: the helper above as command-line config (after any the environment already has, and
 * after an empty value that clears the owner's own helpers for github.com, so no wider login is
 * used or stored), and the token itself. Nothing without a token, or for git that stays local.
 */
export function gitCredentialEnv(subcommand: string | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!subcommand || !NETWORK_GIT.has(subcommand)) return {};
  const token = githubToken(env);
  if (!token) return {};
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
export const firstLine = (err: unknown) => String((err as Error)?.message ?? err).split("\n")[0]!;
