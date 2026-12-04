import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Project settings, read from `orchid.config.json` at the repository root. */
export interface OrchidConfig {
  /** Roadmap file the orchestrator works from, relative to the root. */
  roadmap: string;
  /** Rules files the orchestrator must follow (your existing rules tooling plugs in here). */
  rules: string[];
  /** Clear the orchestrator once context use passes this fraction of the window. */
  contextThreshold: number;
  /**
   * Paths (relative to the root) the orchestrator may edit itself. A path ending in
   * `/` covers everything under it. Everything else must go through a worker.
   */
  orchestratorEditable: string[];
  /** Deny the Agent tool unless its prompt names a queued ledger agent. */
  requireLedgerEntryForAgents: boolean;
  /** Command that runs Orchid, used in the hooks `orchid init` writes. */
  hookCommand: string;
  /** Optional extra text for the orchestrator's role statement. */
  roleNote?: string;
  /**
   * Skip a task-boundary clear while context use is below this fraction, so a
   * nearly empty session is not thrown away after every small round.
   */
  boundaryMinFraction: number;
  /** Passed to the Agent SDK for the orchestrator session, for example "acceptEdits". */
  permissionMode?: string;
  /** Model for the orchestrator session. Default: Claude Code's default. */
  model?: string;
  /** Programs the supervised orchestrator may run with Bash (besides Orchid itself). */
  orchestratorBash: string[];
  /** Programs supervised workers may run with Bash (besides Orchid itself). */
  workerBash: string[];
  /** Extra tools allowed without asking in supervised sessions, in Claude Code rule syntax. */
  allowedTools: string[];
  /**
   * Off by default: the orchestrator runs on your Claude Code subscription login, and
   * API key variables are removed from its environment. True allows API billing.
   */
  allowApiBilling: boolean;
  /** Path to the `claude` CLI. Default: the one on PATH. */
  claudePath?: string;
}

export const CONFIG_FILE = "orchid.config.json";

export const DEFAULT_CONFIG: OrchidConfig = {
  roadmap: "ROADMAP.md",
  rules: ["CLAUDE.md"],
  contextThreshold: 0.6,
  orchestratorEditable: [".orchid/", "ROADMAP.md", "docs/"],
  requireLedgerEntryForAgents: true,
  hookCommand: "orchid",
  boundaryMinFraction: 0.15,
  orchestratorBash: ["git"],
  workerBash: ["git", "npm", "npx", "node", "pnpm", "yarn", "pytest", "python", "python3", "make", "ls", "cat"],
  allowedTools: [],
  allowApiBilling: false,
};

export function loadConfig(root: string): OrchidConfig {
  const file = path.join(root, CONFIG_FILE);
  if (!existsSync(file)) return { ...DEFAULT_CONFIG };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${CONFIG_FILE} is not valid JSON: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${CONFIG_FILE} must hold a JSON object`);
  const config = { ...DEFAULT_CONFIG, ...(raw as Partial<OrchidConfig>) };
  if (!(config.contextThreshold > 0 && config.contextThreshold < 1)) {
    throw new Error(`${CONFIG_FILE}: contextThreshold must be between 0 and 1, got ${config.contextThreshold}`);
  }
  for (const key of ["rules", "orchestratorEditable", "orchestratorBash", "workerBash", "allowedTools"] as const) {
    if (!Array.isArray(config[key])) throw new Error(`${CONFIG_FILE}: ${key} must be a list`);
  }
  return config;
}
