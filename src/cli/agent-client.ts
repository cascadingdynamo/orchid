import { callDaemon, callClaims, givenSocket, SOCKET_VAR, type ClientIo } from "../daemon/rpc.js";

/**
 * The `orchid` command in an agent's shell: when Orchid gave the session its daemon's socket
 * (ORCHID_DAEMON_SOCKET), the command goes to the daemon instead of running here. Hooks are the
 * exception: Claude Code runs them in its own process, outside the agent's sandbox, and they
 * answer within its hook timeout, so they keep running locally.
 */
export function sendsToDaemon(argv: string[], env: NodeJS.ProcessEnv): boolean {
  return !!env[SOCKET_VAR] && argv.find((a) => !a.startsWith("-")) !== "hook";
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export interface ClientDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  out(text: string): void;
  err(text: string): void;
  stdin?: () => Promise<string>;
  exec?: ClientIo["exec"];
}

export function runThroughDaemon(argv: string[], deps: ClientDeps): Promise<number> {
  return callDaemon(
    givenSocket(deps.env[SOCKET_VAR]!),
    { argv, cwd: deps.cwd, identity: callClaims(deps.env) },
    { out: deps.out, err: deps.err, stdin: deps.stdin ?? readStdin, exec: deps.exec, env: deps.env },
  );
}
