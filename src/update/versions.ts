import { execFileSync } from "node:child_process";
import { programPath } from "../fs/program.js";

/**
 * Claude Code CLI versions. A running session keeps the CLI it started with, so a CLI update
 * reaches new sessions only: Orchid logs the version each session reports, says when it changes,
 * and can hold new sessions to a minimum or a pinned version (config `claudeCode`).
 */

export interface ClaudeCodeConfig {
  /** Refuse to start a session on an older CLI, for example "2.1.300". */
  minVersion?: string;
  /** Start sessions only on exactly this CLI version; move it on your say-so. */
  pinVersion?: string;
}

/** The first x.y.z in `claude --version` output, such as "2.1.211 (Claude Code)". */
export function parseClaudeVersion(output: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(output)?.[1];
}

/** -1, 0 or 1, comparing dotted numbers part by part. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Why `version` may not start a session under `config`, or undefined when it may. */
export function claudeVersionProblem(version: string | undefined, config: ClaudeCodeConfig | undefined): string | undefined {
  if (!config || (!config.minVersion && !config.pinVersion)) return undefined;
  if (!version) return "Orchid could not read the Claude Code version (`claude --version`), and claudeCode sets a minimum or pinned version.";
  if (config.pinVersion && compareVersions(version, config.pinVersion) !== 0) {
    return `Claude Code is ${version}, but orchid.config.json pins ${config.pinVersion} (claudeCode.pinVersion). Install that version, or change the pin.`;
  }
  if (config.minVersion && compareVersions(version, config.minVersion) < 0) {
    return `Claude Code is ${version}, older than the minimum ${config.minVersion} (claudeCode.minVersion). Run \`claude update\`.`;
  }
  return undefined;
}

/** `claude --version`, or undefined when it cannot run. */
export function readClaudeVersion(claudePath = "claude"): string | undefined {
  try {
    return parseClaudeVersion(execFileSync(programPath(claudePath), ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }));
  } catch {
    return undefined;
  }
}
