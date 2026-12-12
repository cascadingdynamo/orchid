import { BASE_ENV } from "../git/base-kept.js";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isBwrapShim, writeBwrapShim } from "../authority/bwrap-shim.js";
import { tryProgramPath } from "../fs/program.js";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import { agentGitEnv } from "../git/safe.js";
import { SOCKET_VAR } from "../daemon/rpc.js";
import { SESSION_KEY_VAR } from "../authority/actor.js";
import { SECRET_VARS } from "../setup/env.js";
import { sessionPath } from "../shell/command-name.js";
import { API_KEY_VARS } from "./auth.js";
import { subagentModelEnv } from "../models/subagent.js";

/**
 * The environment every agent session starts with, the orchestrator's and each worker's (#106):
 * one builder, so a variable hidden from one session is hidden from all of them.
 */
export interface SessionEnvInput {
  config: Pick<OrchidConfig, "allowApiBilling" | "hookCommand" | "models" | "base">;
  /** The project's main checkout. */
  root: string;
  /** Orchid's folder (.orchid), where the `orchid` shim goes. */
  orchidDir: string;
  /** The sandbox plan's environment: the session's own caches (and temp folder). */
  planEnv: Record<string, string>;
  /** The supervisor's extra environment (the account database, say). */
  extra?: Record<string, string | undefined>;
  /** Who the session is: its role, session id, agent and the socket the daemon serves it on. */
  identity: { role: "orchestrator" | "worker"; session: string; agent?: string; task?: string; socket?: string; key?: string };
  /** The Orchid plugin this session loads. */
  pluginDir?: string;
}

export function sessionEnv(input: SessionEnvInput): Record<string, string | undefined> {
  const binDir = writeOrchidShim(input.orchidDir, input.config.hookCommand);
  const id = input.identity;
  return {
    // The daemon's git runs no worktree hooks (src/git/safe.ts); agents' own git keeps them,
    // and finds no bare repository an agent planted (#164).
    ...agentGitEnv(process.env),
    // Agents' own package caches (src/authority/sandbox.ts).
    ...input.planEnv,
    ...input.extra,
    // While Orchid picks models per role, every subagent runs on its session's model: an agent
    // definition's pinned model and an inherited subagent model don't count (#256). Nothing without `models`.
    ...subagentModelEnv(input.config),
    // CDPATH would send a bare `cd src` to any folder it lists, where Orchid's checks cannot follow
    // (#226 rounds 9 and 10, src/shell/walk.ts Where.cdpath). POSIXLY_CORRECT makes GNU programs stop
    // reading options at the first operand, so `grep foo a.md -e ~/.netrc` reads ~/.netrc as a file
    // (round 11), where the read-only checks read GNU's own order. Every session, the orchestrator's
    // and each worker's, restricted ones too, starts without both, after the supervisor's extra
    // environment so nothing puts them back: test/supervisor/session-env-cdpath.test.ts checks it.
    CDPATH: undefined,
    POSIXLY_CORRECT: undefined,
    // Only the daemon names a session's socket, and only its own (src/daemon/rpc.ts).
    [SOCKET_VAR]: id.socket,
    ORCHID_ROLE: id.role,
    ORCHID_SUPERVISED: "1",
    ORCHID_SESSION_ID: id.session,
    ORCHID_AGENT_ID: id.agent,
    ORCHID_TASK_ID: id.task,
    // The key that proves this session's processes (its hooks) are this session (src/authority/session-record.ts).
    [SESSION_KEY_VAR]: id.key,
    ORCHID_ROOT: input.root,
    // The base branch the daemon resolved at its start (#497): the session's hooks land on it too,
    // never resolve their own from refs an agent could move.
    [BASE_ENV]: input.config.base,
    // The plugin copy this session loads; hooks from any other copy stand down.
    ...(input.pluginDir ? { ORCHID_PLUGIN_DIR: input.pluginDir } : {}),
    // A bare `orchid` works in the session even when it is not installed on PATH.
    // Orchid's PATH without relative or empty entries, so a bare `orchid` is never one in the agent's folder.
    PATH: sessionPath(binDir),
    // Run on the Claude Code subscription login, not API billing (see auth.ts).
    ...(input.config.allowApiBilling ? {} : Object.fromEntries(API_KEY_VARS.map((k) => [k, undefined]))),
    // Orchid's own secrets (the bot token, the push URL) never reach an agent.
    ...Object.fromEntries(SECRET_VARS.map((k) => [k, undefined])),
  };
}

/** The real bubblewrap on Orchid's PATH, past any Orchid bwrap (this project's or another's) on it. */
function realBwrap(): string | undefined {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter((d) => d && !isBwrapShim(path.join(d, "bwrap")));
  return tryProgramPath("bwrap", { ...process.env, PATH: dirs.join(path.delimiter) });
}

/**
 * Write `.orchid/bin/orchid`, a shell script that runs the configured command, and on Linux
 * `.orchid/bin/bwrap` (bwrap-shim.ts), and return their folder (under the project's root, which no
 * agent writes). The `orchid` script is skipped when the command is plain `orchid`. On Windows too: agents' commands run in Git
 * for Windows' bash there (src/shell/posix.ts), which runs the script by its #! line.
 */
export function writeOrchidShim(orchidDir: string, command: string): string | undefined {
  const dir = path.join(orchidDir, "bin");
  // Orchid's bwrap goes first on a session's PATH on Linux, where the sandbox runtime looks for it (#629).
  const bwrap = process.platform === "linux" ? realBwrap() : undefined;
  if (command === "orchid" && !bwrap) return undefined;
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "orchid");
  if (command === "orchid") rmSync(file, { force: true });
  else {
    writeFileSync(file, `#!/bin/sh\nexec ${command} "$@"\n`);
    chmodSync(file, 0o755);
  }
  if (bwrap) writeBwrapShim(dir, bwrap);
  return dir;
}
