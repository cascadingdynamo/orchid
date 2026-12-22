import { existsSync, statSync } from "node:fs";
import { asAgentCall } from "../authority/applied.js";
import { OWNER_LABEL_VAR, SESSION_KEY_VAR, UNCONFIRMED_VAR } from "../authority/actor.js";
import { insidePlaces, projectPlaces } from "../authority/index.js";
import type { CliDeps } from "../cli/app.js";
import { withProjectExec } from "../jobs/exec.js";
import { SOCKET_VAR, type AgentCall, type AgentHandler } from "./rpc.js";
import { loadConfig } from "../config.js";
import { Ledger } from "../ledger/ledger.js";
import { projectPaths } from "../ledger/project.js";
import { bringBackStreams } from "../streams/bring-back.js";
import { baseOf } from "../streams/landed.js";
import { GITHUB_LOGIN_VARS } from "../setup/env.js";

/**
 * Commands an agent never runs through the daemon: they start or change Orchid itself, set up a
 * project, or open the dashboard signed in, and are the owner's, from their own terminal. Hooks run in Claude Code's own process,
 * outside the agent's sandbox, and are never sent here.
 */
export const OWNER_TERMINAL_COMMANDS = ["supervise", "update", "init", "setup", "adopt", "discord", "hook", "dashboard", "preference"] as const;

/** Variables that say who calls or where: taken from the call (as labels), never from the daemon's own environment. */
const CALLER_VARS = ["ORCHID_ROLE", "ORCHID_SESSION_ID", "ORCHID_AGENT_ID", "ORCHID_TASK_ID", "ORCHID_SUPERVISED", OWNER_LABEL_VAR, SESSION_KEY_VAR, "ORCHID_JOB_HELD", UNCONFIRMED_VAR, "ORCHID_ROOT", "ORCHID_PLUGIN_DIR", SOCKET_VAR];

/** The first word of the command, skipping options (`orchid --json status` is `status`). */
export function commandOf(argv: string[]): string | undefined {
  return argv.find((a) => !a.startsWith("-"));
}

/**
 * The environment an agent's command runs with in the daemon: the daemon's own (PATH) less any
 * GitHub login, the project's root, and the agent's identity. It always carries an agent's markers, so
 * the authority check (src/authority/actor.ts) can never take it for the owner. Who the agent is
 * comes from `call.identity`, the session the daemon bound the socket to; actor() reads that
 * binding (CliDeps.bound), not these variables, which only carry it for code that runs project
 * commands.
 */
export function agentEnv(root: string, call: Pick<AgentCall, "identity">, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of CALLER_VARS) delete env[k];
  // No GitHub login: the forge helper (src/forge/cli.ts) gives gh and git theirs from the daemon's
  // own environment and the secrets file, so nothing an agent's command starts (a test run) gets one.
  for (const k of GITHUB_LOGIN_VARS) delete env[k];
  const id = call.identity;
  return {
    ...env,
    ORCHID_ROOT: root,
    ORCHID_SUPERVISED: "daemon",
    ORCHID_ROLE: id.role === "orchestrator" ? "orchestrator" : "worker",
    ...(id.session ? { ORCHID_SESSION_ID: id.session } : {}),
    ...(id.agent ? { ORCHID_AGENT_ID: id.agent } : {}),
    ...(id.task ? { ORCHID_TASK_ID: id.task } : {}),
    ...(id.jobHeld ? { ORCHID_JOB_HELD: "1" } : {}),
  };
}

/**
 * Bring every stream's commits into the main repository before an agent's command reads it. A
 * stream that can't come back is said to the orchestrator, who tells the owner, once per cause
 * (#537); a worker's command records nothing and says nothing about other streams.
 */
function syncStreams(root: string, tell?: (line: string) => void): void {
  try {
    const ledger = new Ledger(projectPaths(root, {}).db);
    try {
      bringBackStreams(ledger, root, baseOf(loadConfig(root)), tell);
    } finally {
      ledger.close();
    }
  } catch {
    // No ledger yet, or a config that does not load: the command itself will say so.
  }
}

/**
 * Carry out agents' `orchid` commands for the project at `root`, in this process, as the agent:
 * the CLI (src/cli/app.ts) with an agent's environment, project code sent back to the agent's
 * shell, and nothing it writes counted as the daemon's own (src/authority/applied.ts).
 */
export function agentCliHandler(root: string, extra: Partial<Omit<CliDeps, "cwd" | "env" | "out" | "err" | "stdin" | "ownerGrant" | "processCheck" | "supervision" | "bound" | "caller">> = {}): AgentHandler {
  return async (call) => {
    const name = commandOf(call.argv);
    if (name && (OWNER_TERMINAL_COMMANDS as readonly string[]).includes(name)) {
      call.err(`orchid: \`orchid ${name}\` is for the owner's own terminal; agents cannot run it.`);
      return 1;
    }
    if (!existsSync(call.cwd) || !statSync(call.cwd).isDirectory()) {
      call.err(`orchid: ${call.cwd} is not a folder.`);
      return 1;
    }
    // The command acts where the agent stands; that is inside the project, or nowhere.
    if (!insidePlaces(call.cwd, projectPlaces(root))) {
      call.err(`orchid: ${call.cwd} is outside the project and its worktrees; run orchid from there.`);
      return 1;
    }
    // The main repository learns of agents' commits from their clones before any command reads it.
    syncStreams(root, call.identity.role === "orchestrator" ? (line) => call.err(`orchid: ${line}`) : undefined);
    const { runCli } = await import("../cli/app.js");
    // The binding goes in-process: no variable the command or its project code sets can change it.
    const deps: CliDeps = { ...extra, cwd: call.cwd, env: agentEnv(root, call), bound: call.identity, out: call.out, err: call.err, stdin: call.stdin };
    return asAgentCall(() => withProjectExec(call.exec, () => runCli(call.argv, deps)));
  };
}
