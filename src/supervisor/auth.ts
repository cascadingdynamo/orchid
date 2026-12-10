import { execFile, execFileSync } from "node:child_process";
import { programPath, tryProgramPath } from "../fs/program.js";

/**
 * Orchid runs on your Claude Code login (your Pro or Max subscription), never on
 * API billing unless you opt in. The Agent SDK starts the same Claude Code CLI as
 * a subprocess, and that CLI picks its credentials in this order: an
 * ANTHROPIC_API_KEY in the environment wins in non-interactive mode, otherwise the
 * subscription login from `claude /login`. So Orchid removes API key variables
 * from the orchestrator's environment and checks the login before starting.
 */

export const API_KEY_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

export interface AuthStatus {
  loggedIn: boolean;
  authMethod?: string;
  apiProvider?: string;
}

/** Auth methods that bill an API account rather than a Claude subscription. */
const API_METHODS = new Set(["api_key", "apiKey", "console", "apiKeyHelper"]);

export function parseAuthStatus(json: string): AuthStatus {
  const raw = JSON.parse(json) as Record<string, unknown>;
  return {
    loggedIn: raw.loggedIn === true,
    authMethod: typeof raw.authMethod === "string" ? raw.authMethod : undefined,
    apiProvider: typeof raw.apiProvider === "string" ? raw.apiProvider : undefined,
  };
}

/** How the login bills: an API account (an API key or a cloud provider) or a Claude subscription. */
export type LoginKind = "api" | "subscription";

export function loginKind(status: AuthStatus): LoginKind {
  if (status.apiProvider && status.apiProvider !== "firstParty") return "api";
  return status.authMethod && API_METHODS.has(status.authMethod) ? "api" : "subscription";
}

/**
 * How the orchestrator's sessions bill (#142): "api" when API billing is allowed and either the
 * login is an API one or an API key variable is in the environment (which then wins over the
 * subscription login). A variable counts only when it is set and non-empty; its value is never printed.
 */
export function billingKind(config: { allowApiBilling: boolean }, login: LoginKind | undefined, env: NodeJS.ProcessEnv | Record<string, string | undefined>): LoginKind {
  if (!config.allowApiBilling) return "subscription";
  if (login === "api") return "api";
  return hasApiKeyVar(env) ? "api" : "subscription";
}

/**
 * Is an API key variable set in `env`? Only a non-empty string counts: an empty variable gives the
 * CLI nothing to use. The value is never printed or passed on from here.
 */
function hasApiKeyVar(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
  return API_KEY_VARS.some((k) => {
    const v = env[k];
    return typeof v === "string" && v.length > 0;
  });
}

/**
 * A problem that should stop the supervisor from starting, or undefined if the login is fine.
 * `status` is read without the API key variables (readAuthStatus), so it shows the subscription
 * login only. With API billing allowed, sessions keep those variables and the CLI uses the key, so
 * a non-empty key in `env` stands in for a missing login (#223).
 */
export function authProblem(status: AuthStatus, allowApiBilling: boolean, env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string | undefined {
  if (!status.loggedIn) {
    if (allowApiBilling && hasApiKeyVar(env)) return undefined;
    return allowApiBilling
      ? "Claude Code is not logged in and no API key is set. Run `claude` once and log in with your Claude account, or set ANTHROPIC_API_KEY for API billing."
      : "Claude Code is not logged in. Run `claude` once and log in with your Claude account.";
  }
  if (allowApiBilling) return undefined;
  if (status.apiProvider && status.apiProvider !== "firstParty") {
    return `Claude Code is set up for ${status.apiProvider}, which bills a cloud account, not your Claude subscription. Set "allowApiBilling": true in orchid.config.json if that is intended.`;
  }
  if (status.authMethod && API_METHODS.has(status.authMethod)) {
    return `Claude Code is logged in with an API key (${status.authMethod}), which bills API usage, not your Claude subscription. Log in with your Claude account (\`claude /login\`), or set "allowApiBilling": true in orchid.config.json.`;
  }
  return undefined;
}

/**
 * Ask the installed CLI how it is logged in, with API key variables removed so
 * the answer matches what the orchestrator session will use.
 */
export function readAuthStatus(claudePath = "claude"): AuthStatus {
  const env = { ...process.env };
  for (const k of API_KEY_VARS) delete env[k];
  try {
    return parseAuthStatus(execFileSync(programPath(claudePath), ["auth", "status"], { encoding: "utf8", env, timeout: 30_000 }));
  } catch (err) {
    return statusFromFailure(err);
  }
}

/**
 * `claude auth status` exits 1 when no one is logged in, with its answer ({"loggedIn": false})
 * still on stdout (2.1.341): that is an answer, read as one, so `orchid supervise` says to log in
 * instead of passing on "Command failed" (#489). A run that ended any other way (a timeout, a
 * signal, the CLI missing) or printed no JSON stays the failure it was.
 */
function statusFromFailure(err: unknown): AuthStatus {
  const e = err as { status?: number | null; signal?: string | null; stdout?: string | Buffer };
  if (typeof e.status === "number" && !e.signal) {
    try {
      return parseAuthStatus(String(e.stdout ?? ""));
    } catch {
      // Not its JSON answer: the failure below.
    }
  }
  throw err;
}

/** readAuthStatus without blocking: the dashboard re-reads the login while it serves. */
export function readAuthStatusAsync(claudePath = "claude"): Promise<AuthStatus> {
  const env = { ...process.env };
  for (const k of API_KEY_VARS) delete env[k];
  return new Promise((resolve, reject) => {
    let program: string;
    try {
      program = programPath(claudePath);
    } catch (err) {
      reject(err);
      return;
    }
    execFile(program, ["auth", "status"], { encoding: "utf8", env, timeout: 30_000 }, (err, stdout) => {
      if (err) {
        // execFile's error carries the exit in `code` (a number) and no stdout: both are added for statusFromFailure.
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        try {
          resolve(statusFromFailure(typeof e.code === "number" && !e.killed ? { status: e.code, signal: e.signal ?? null, stdout } : err));
        } catch {
          reject(err);
        }
      } else {
        try {
          resolve(parseAuthStatus(stdout));
        } catch (e) {
          reject(e);
        }
      }
    });
  });
}

/** How often the dashboard re-reads how Claude Code is logged in. */
export const LOGIN_TTL_MS = 5 * 60_000;

/**
 * The login kind, kept current: answers at once with what it knows and, once that is older than
 * `ttlMs`, reads it again in the background, so the health badges follow a login change within
 * minutes. A read that fails keeps the last answer.
 */
export function followLogin(initial: LoginKind | undefined, read: () => Promise<LoginKind | undefined>, ttlMs = LOGIN_TTL_MS, now: () => number = Date.now): () => LoginKind | undefined {
  let kind = initial;
  let at = now();
  let reading = false;
  return () => {
    if (!reading && now() - at >= ttlMs) {
      reading = true;
      read()
        .then((k) => {
          kind = k ?? kind;
        })
        .catch(() => {})
        .finally(() => {
          at = now();
          reading = false;
        });
    }
    return kind;
  };
}

/**
 * The `claude` executable on PATH, so the SDK drives the CLI you installed and logged in with: by
 * its absolute path from Orchid's own PATH (src/fs/program.ts), never one in the working folder (#237).
 */
export function findClaude(): string | undefined {
  return tryProgramPath("claude");
}
