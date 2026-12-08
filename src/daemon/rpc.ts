import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { localExec, type ProjectExec } from "../jobs/exec.js";

/**
 * Agents act through the daemon (docs/decisions/2026-12-05-agents-act-through-the-daemon.md).
 * Agents' shells run in an OS sandbox that cannot write the ledger or read the owner's
 * credentials, so an agent's `orchid` command is not carried out in its shell: the CLI sends it
 * over this Unix socket and the daemon runs it, as that agent, and streams the output back.
 *
 * Protocol: newline-delimited JSON, one command per connection. The client sends one `call`; the
 * daemon answers with `out`/`err` lines and ends with `exit`. During a call the daemon may ask the
 * client for its stdin (`stdin`) or to run project code in the agent's own shell (`exec`, answered
 * by `exec.data` chunks and `exec.exit`): tests, builds and setup never run in the daemon.
 *
 * Whoever connects gets an agent's authority, never the owner's. Who the agent is depends on the
 * socket (#106, ServeOptions): a bound socket belongs to one session and every call on it is that
 * session's, whatever the call names; the shared agent.sock (`sharedClaims`, until every session
 * has its own) takes the identity a call names as a label, like the variables it replaces; any other
 * socket runs a call as a nameless worker.
 */

export const RPC_VERSION = 1;
/** Set in every agent session's environment: where the daemon listens for its `orchid` commands. */
export const SOCKET_VAR = "ORCHID_DAEMON_SOCKET";
export const DAEMON_DOWN = "Orchid's daemon is not running; agents can't act.";
/** EX_UNAVAILABLE: the daemon could not be reached. */
export const EXIT_DAEMON_DOWN = 69;
/** The longest line either side accepts (a call, a chunk of output, stdin). */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
/** Longest piece of output one `exec.data` line carries, before base64. */
const CHUNK_BYTES = 64 * 1024;

/** Where the daemon listens for a project's agents: `<root>/.orchid/run/agent.sock` (a named pipe on Windows). */
export function agentSocketPath(root: string): string {
  if (process.platform === "win32") return `\\\\.\\pipe\\orchid-agent-${createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16)}`;
  return path.join(root, ".orchid", "run", "agent.sock");
}

/**
 * Where the daemon listens for one worker session (#106): `<root>/.orchid/run/w-<agent>.sock`, bound
 * to that worker, and the only socket its sandbox shows. On Windows a named pipe per worker, which
 * is not a boundary: any process of the owner's user can open any pipe (docs/guide/sandbox.md).
 */
export function workerSocketPath(root: string, agent: string): string {
  const name = agent.replace(/[^A-Za-z0-9_.-]/g, "_");
  if (process.platform === "win32") return `${agentSocketPath(root)}-${name}`;
  return path.join(root, ".orchid", "run", `w-${name}.sock`);
}

/** Who the call says it is, from the agent's variables: a label, never a grant. */
export interface CallIdentity {
  role?: string;
  session?: string;
  agent?: string;
  task?: string;
  /** Inside another `orchid run` (ORCHID_JOB_HELD): it already holds a queue slot. */
  jobHeld?: boolean;
}

/**
 * Who calls on a socket, decided by the daemon: the session's identity, or a function that looks it
 * up at each call (undefined when the session is gone or unknown, which runs as a nameless worker).
 */
export type BoundIdentity = CallIdentity | (() => CallIdentity | undefined);

/** A worker with no name: the most an unbound socket, or a bound one whose session is unknown, grants. */
const NAMELESS_WORKER: CallIdentity = { role: "worker" };

/**
 * The identity a call runs as. On a bound socket, the bound one: what the client sent is ignored,
 * except `jobHeld`, which says the client already holds a queue slot (not who it is). With shared
 * claims, the client's labels as before. Otherwise a nameless worker, never the orchestrator.
 *
 * Known gap, for #106 step 7: `jobHeld` is the client's claim even on a bound socket, so a worker
 * that sets ORCHID_JOB_HELD=1 skips the job queue and its memory admission. The daemon should know
 * which calls hold a slot instead.
 */
export function callIdentity(claimed: CallIdentity, socket: Pick<ServeOptions, "bound" | "sharedClaims">): CallIdentity {
  const held = claimed.jobHeld ? { jobHeld: true } : {};
  if (socket.bound !== undefined) {
    let bound: CallIdentity | undefined;
    try {
      bound = typeof socket.bound === "function" ? socket.bound() : socket.bound;
    } catch {
      // A lookup that fails (a ledger read error) fails closed: a nameless worker, and the daemon keeps serving.
      bound = undefined;
    }
    return { ...(bound ? { role: bound.role, session: bound.session, agent: bound.agent, task: bound.task } : NAMELESS_WORKER), ...held };
  }
  if (socket.sharedClaims) return claimed;
  return { ...NAMELESS_WORKER, ...held };
}

export interface CallRequest {
  v: number;
  type: "call";
  argv: string[];
  cwd: string;
  identity: CallIdentity;
}

type ServerMessage =
  | { type: "out" | "err"; text: string }
  | { type: "stdin" }
  | { type: "exec"; id: number; command: string; cwd: string; env: Record<string, string>; echo: boolean }
  | { type: "exit"; code: number };

type ClientMessage = { type: "stdin"; text: string } | { type: "exec.data"; id: number; stream: "out" | "err"; data: string } | { type: "exec.exit"; id: number; code: number };

/** The agent's variables, as a call names them. */
export function identityFromEnv(env: NodeJS.ProcessEnv): CallIdentity {
  return {
    role: env.ORCHID_ROLE || undefined,
    session: env.ORCHID_SESSION_ID || undefined,
    agent: env.ORCHID_AGENT_ID || undefined,
    task: env.ORCHID_TASK_ID || undefined,
    jobHeld: env.ORCHID_JOB_HELD === "1" || undefined,
  };
}

/** Split a stream into lines, refusing one longer than `max` bytes. */
function lineReader(socket: net.Socket, max: number, onLine: (line: string) => void, onTooLong: () => void): void {
  let buf = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) onLine(line);
      if (socket.destroyed) return;
    }
    if (Buffer.byteLength(buf) > max) {
      buf = "";
      onTooLong();
    }
  });
}

const send = (socket: net.Socket, msg: ServerMessage | ClientMessage | CallRequest) => {
  if (!socket.destroyed && socket.writable) socket.write(JSON.stringify(msg) + "\n");
};

const isStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;

/** Why `raw` is not a call this daemon takes, or undefined. */
export function callProblem(raw: unknown): string | undefined {
  const r = raw as Partial<CallRequest> | null;
  if (!r || typeof r !== "object" || r.type !== "call") return "The first message must be a call.";
  if (r.v !== RPC_VERSION) return `This daemon speaks protocol version ${RPC_VERSION}, the call used ${String(r.v)}: Orchid's CLI and daemon are different versions. Restart Orchid.`;
  if (!Array.isArray(r.argv) || r.argv.length > 1000 || !r.argv.every((a) => isStr(a, 256 * 1024))) return "argv must be a list of strings.";
  if (!isStr(r.cwd, 4096) || !path.isAbsolute(r.cwd)) return "cwd must be an absolute path.";
  const id = r.identity;
  if (!id || typeof id !== "object") return "identity is missing.";
  for (const k of ["role", "session", "agent", "task"] as const) if (id[k] !== undefined && !isStr(id[k], 256)) return `identity.${k} must be a short string.`;
  return undefined;
}

/** One agent command, as the daemon's handler sees it. */
export interface AgentCall {
  argv: string[];
  cwd: string;
  identity: CallIdentity;
  out(text: string): void;
  err(text: string): void;
  /** The agent's stdin, read only when the command asks for it. */
  stdin(): Promise<string>;
  /** Runs project code in the agent's own shell. */
  exec: ProjectExec;
}

export type AgentHandler = (call: AgentCall) => Promise<number>;

export interface ServeOptions {
  log?: (line: string) => void;
  /** How long a new connection has to send its call. */
  requestTimeoutMs?: number;
  /** The longest one command may take, project code included (an `orchid run` waiting for a slot, then a build). */
  callTimeoutMs?: number;
  /** One session's socket (#106): every call on it is this session's, whatever the call names. */
  bound?: BoundIdentity;
  /**
   * The shared agent.sock every session reaches today: a call's identity is the label it names, as
   * the variables were. Retired when every session has its own bound socket (#106).
   */
  sharedClaims?: boolean;
}

export interface AgentServer {
  path: string;
  close(): Promise<void>;
}

/** Exit code of project code whose agent hung up before it finished. */
const HUNG_UP = 129;

type ConnectionOptions = Required<Omit<ServeOptions, "bound" | "sharedClaims">> & Pick<ServeOptions, "bound" | "sharedClaims">;

function serveConnection(socket: net.Socket, handler: AgentHandler, o: ConnectionOptions): void {
  let call: CallRequest | undefined;
  let finished = false;
  const stdinWaiters: ((text: string) => void)[] = [];
  const execs = new Map<number, { out(d: Buffer): void; err(d: Buffer): void; exit(code: number): void }>();
  let nextExec = 1;
  const finish = (code: number) => {
    if (finished) return;
    finished = true;
    clearTimeout(requestTimer);
    clearTimeout(callTimer);
    send(socket, { type: "exit", code });
    socket.end();
  };
  const fail = (text: string, code = 2) => {
    send(socket, { type: "err", text: `orchid: ${text}` });
    finish(code);
  };
  const hangUp = () => {
    for (const w of stdinWaiters.splice(0)) w("");
    for (const [id, e] of execs) {
      execs.delete(id);
      e.exit(HUNG_UP);
    }
  };
  const requestTimer = setTimeout(() => fail("No call arrived in time."), o.requestTimeoutMs);
  let callTimer: ReturnType<typeof setTimeout> | undefined;
  socket.on("error", () => hangUp());
  socket.on("close", () => hangUp());

  const exec: ProjectExec = {
    where: "the agent's shell",
    run(command, eo) {
      if (socket.destroyed) return Promise.resolve(HUNG_UP);
      const id = nextExec++;
      return new Promise<number>((resolve) => {
        execs.set(id, { out: eo.onStdout, err: eo.onStderr, exit: resolve });
        send(socket, { type: "exec", id, command, cwd: eo.cwd, env: eo.extraEnv, echo: eo.echo });
      });
    },
  };

  lineReader(
    socket,
    MAX_LINE_BYTES,
    (line) => {
      // Told the client it is over (a refusal, a timeout): nothing it sends after that acts.
      if (finished) return;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return fail("A message was not JSON.");
      }
      if (!call) {
        clearTimeout(requestTimer);
        const problem = callProblem(msg);
        if (problem) return fail(problem);
        call = msg as CallRequest;
        callTimer = setTimeout(() => fail(`The command took longer than ${Math.round(o.callTimeoutMs / 60_000)} minutes.`), o.callTimeoutMs);
        const c = call;
        handler({
          argv: c.argv,
          cwd: c.cwd,
          identity: callIdentity(c.identity, o),
          out: (text) => send(socket, { type: "out", text }),
          err: (text) => send(socket, { type: "err", text }),
          stdin: () =>
            new Promise<string>((resolve) => {
              if (socket.destroyed) return resolve("");
              stdinWaiters.push(resolve);
              send(socket, { type: "stdin" });
            }),
          exec,
        })
          .then((code) => finish(code))
          .catch((err: Error) => fail(err.message, 1));
        return;
      }
      const m = msg as ClientMessage;
      if (m.type === "stdin" && typeof m.text === "string") stdinWaiters.shift()?.(m.text);
      else if (m.type === "exec.data" && typeof m.data === "string") execs.get(m.id)?.[m.stream === "err" ? "err" : "out"](Buffer.from(m.data, "base64"));
      else if (m.type === "exec.exit" && typeof m.code === "number") {
        const e = execs.get(m.id);
        execs.delete(m.id);
        e?.exit(m.code);
      }
    },
    () => fail(`A message was longer than ${MAX_LINE_BYTES} bytes.`),
  );
}

/**
 * Listen for agents' commands at `socketPath`. The folder is made private to the owner (0700) and
 * the socket 0600; a stale socket from a daemon that died is replaced, a live one is an error.
 * Who calls is `options.bound`, else the call's own labels with `sharedClaims`, else a nameless
 * worker (callIdentity).
 */
export async function serveAgents(socketPath: string, handler: AgentHandler, options: ServeOptions = {}): Promise<AgentServer> {
  if (options.bound !== undefined && options.sharedClaims) throw new Error("A socket is either bound to one session or shared, not both.");
  const o: ConnectionOptions = {
    log: options.log ?? (() => {}),
    requestTimeoutMs: options.requestTimeoutMs ?? 10_000,
    callTimeoutMs: options.callTimeoutMs ?? 6 * 3_600_000,
    bound: options.bound,
    sharedClaims: options.sharedClaims,
  };
  const unix = process.platform !== "win32";
  if (unix) {
    // sun_path holds 107 bytes on Linux (103 on macOS): a deeper project cannot have the socket.
    if (Buffer.byteLength(socketPath) > 103) throw new Error(`The agent socket path is too long for a Unix socket (${Buffer.byteLength(socketPath)} bytes, at most 103): ${socketPath}. Move the project to a shorter path.`);
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    chmodSync(path.dirname(socketPath), 0o700);
    if (existsSync(socketPath)) {
      if (await answers(socketPath)) {
        // A bound socket is one worker's. Within one pool a restart waits for the previous start's socket,
        // so what answers is that start still closing, or another Orchid daemon on the same project.
        throw new Error(options.bound !== undefined ? `Something still serves this worker's socket at ${socketPath} (its previous start, or another Orchid daemon); start it again once that has ended.` : `Another Orchid daemon already listens at ${socketPath}.`);
      }
      // Gone already when something else removed the stale file meanwhile.
      rmSync(socketPath, { force: true });
    }
  }
  const server = net.createServer((socket) => serveConnection(socket, handler, o));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  if (unix) chmodSync(socketPath, 0o600);
  server.on("error", (err) => o.log(`agent socket: ${err.message}`));
  return {
    path: socketPath,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        // libuv removes a listening socket's file as it closes, whoever's file it is by then: one
        // worker's starts therefore take turns on its path (WorkerPool waits for a stopped start).
        if (unix) rmSync(socketPath, { force: true });
      }),
  };
}

function answers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(socketPath);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}

export interface ClientIo {
  out(text: string): void;
  err(text: string): void;
  /** This process's stdin, read only when the daemon asks for it. */
  stdin(): Promise<string>;
  /** Where the daemon's `exec` requests run: this shell (the agent's sandbox). */
  exec?: ProjectExec;
  /** This process's environment, which project code it runs gets. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Send an agent's command to the daemon and carry out what it asks for here: print its output,
 * hand over stdin, run project code in this shell. Resolves with the command's exit code.
 */
export function callDaemon(socketPath: string, request: Omit<CallRequest, "v" | "type">, io: ClientIo, options: { connectTimeoutMs?: number } = {}): Promise<number> {
  const exec = io.exec ?? localExec;
  return new Promise<number>((resolve) => {
    let done = false;
    let connected = false;
    const end = (code: number) => {
      if (done) return;
      done = true;
      clearTimeout(connectTimer);
      socket.destroy();
      resolve(code);
    };
    const socket = net.connect(socketPath);
    const connectTimer = setTimeout(() => {
      if (connected) return;
      io.err(DAEMON_DOWN);
      end(EXIT_DAEMON_DOWN);
    }, options.connectTimeoutMs ?? 5_000);
    socket.once("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      send(socket, { v: RPC_VERSION, type: "call", ...request });
    });
    socket.on("error", (err: NodeJS.ErrnoException) => {
      if (!connected) io.err(/ENOENT|ECONNREFUSED|ENOTSOCK/.test(err.code ?? "") ? DAEMON_DOWN : `${DAEMON_DOWN} (${err.message})`);
      else io.err(`orchid: lost the connection to Orchid's daemon: ${err.message}`);
      end(connected ? 1 : EXIT_DAEMON_DOWN);
    });
    socket.on("close", () => {
      if (!done) {
        io.err("orchid: Orchid's daemon closed the connection before the command finished.");
        end(1);
      }
    });
    lineReader(
      socket,
      MAX_LINE_BYTES,
      (line) => {
        let m: ServerMessage;
        try {
          m = JSON.parse(line) as ServerMessage;
        } catch {
          return;
        }
        if (m.type === "out") io.out(m.text);
        else if (m.type === "err") io.err(m.text);
        else if (m.type === "exit") end(m.code);
        else if (m.type === "stdin") {
          io.stdin().then(
            // Under the line cap even when every character is escaped: 1 MiB of text is plenty for a log.
            (text) => send(socket, { type: "stdin", text: text.slice(0, MAX_LINE_BYTES / 8) }),
            () => send(socket, { type: "stdin", text: "" }),
          );
        } else if (m.type === "exec") {
          const chunked = (stream: "out" | "err") => (d: Buffer) => {
            for (let i = 0; i < d.length; i += CHUNK_BYTES) send(socket, { type: "exec.data", id: m.id, stream, data: d.subarray(i, i + CHUNK_BYTES).toString("base64") });
          };
          exec
            .run(m.command, { cwd: m.cwd, baseEnv: io.env ?? process.env, extraEnv: m.env ?? {}, echo: m.echo, onStdout: chunked("out"), onStderr: chunked("err") })
            .catch((err: Error) => {
              chunked("err")(Buffer.from(`orchid: could not run the command here: ${err.message}\n`));
              return 127;
            })
            .then((code) => send(socket, { type: "exec.exit", id: m.id, code }));
        }
      },
      () => {
        io.err("orchid: the daemon sent a message too long to read.");
        end(1);
      },
    );
  });
}
