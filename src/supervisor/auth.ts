import { execFileSync } from "node:child_process";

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

/** A problem that should stop the supervisor from starting, or undefined if the login is fine. */
export function authProblem(status: AuthStatus, allowApiBilling: boolean): string | undefined {
  if (!status.loggedIn) return "Claude Code is not logged in. Run `claude` once and log in with your Claude account.";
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
  return parseAuthStatus(execFileSync(claudePath, ["auth", "status"], { encoding: "utf8", env, timeout: 30_000 }));
}

/** The `claude` executable on PATH, so the SDK drives the CLI you installed and logged in with. */
export function findClaude(): string | undefined {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    return execFileSync(cmd, ["claude"], { encoding: "utf8" }).split(/\r?\n/)[0]?.trim() || undefined;
  } catch {
    return undefined;
  }
}
