import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { posixShell, shellArgs } from "../shell/posix.js";
import { passthrough } from "../output/report.js";

/**
 * Where project code runs: tests, builds, worktree setup and health metric commands. Everything
 * Orchid runs from a project goes through `projectExec()`, so one switch decides where it runs.
 *
 * In the owner's terminal and in tests it runs here, in this process's shell (`localExec`). When
 * an agent's `orchid` command is carried out by the daemon (src/daemon/rpc.ts), it runs back in
 * the agent's own shell instead, inside the agent's sandbox: the daemon holds the owner's
 * credentials and the ledger, so project code (which an agent can write) never runs in it
 * (docs/decisions/2026-12-05-agents-act-through-the-daemon.md).
 */
export interface ExecOptions {
  cwd: string;
  /** This process's environment, for a local run; never sent anywhere. */
  baseEnv: NodeJS.ProcessEnv;
  /** Variables Orchid adds for the command (ORCHID_JOB_HELD, ORCHID_TASK_ID): all a remote run receives. */
  extraEnv: Record<string, string>;
  /** Pass the output through to the person or agent watching. */
  echo: boolean;
  onStdout(data: Buffer): void;
  onStderr(data: Buffer): void;
  /** The child's process id, when it runs here. */
  onStart?(pid: number): void;
}

export interface ProjectExec {
  /** Where it runs, for messages: "here" or "the agent's shell". */
  readonly where: string;
  /** Run a shell command; resolves with its exit code (127 when it could not start). */
  run(command: string, options: ExecOptions): Promise<number>;
}

function signalNumber(signal: NodeJS.Signals): number {
  return ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 1;
}

export const exitCodeOf = (code: number | null, signal: NodeJS.Signals | null): number => code ?? (signal ? 128 + signalNumber(signal) : 1);

/** Run it in this process's POSIX shell (src/shell/posix.ts), in its own process group so Ctrl-C reaches all of it. */
export const localExec: ProjectExec = {
  where: "here",
  run(command, o) {
    const refused = remoteOnly.getStore();
    if (refused) return Promise.reject(new Error(refused));
    return new Promise<number>((resolve) => {
      const env = { ...o.baseEnv, ...o.extraEnv };
      const child = spawn(posixShell(), shellArgs(command), {
        cwd: o.cwd,
        detached: process.platform !== "win32",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (child.pid) o.onStart?.(child.pid);
      const forward = (sig: NodeJS.Signals) => {
        if (!child.pid) return;
        try {
          process.kill(process.platform === "win32" ? child.pid : -child.pid, sig);
        } catch {
          // Already gone.
        }
      };
      process.on("SIGINT", forward);
      process.on("SIGTERM", forward);
      child.stdout!.on("data", (d: Buffer) => {
        o.onStdout(d);
        if (o.echo) passthrough("out", d);
      });
      child.stderr!.on("data", (d: Buffer) => {
        o.onStderr(d);
        if (o.echo) passthrough("err", d);
      });
      let settled = false;
      const done = (code: number) => {
        if (settled) return;
        settled = true;
        process.off("SIGINT", forward);
        process.off("SIGTERM", forward);
        resolve(code);
      };
      child.on("error", (err) => {
        o.onStderr(Buffer.from(`orchid run: could not start the command: ${err.message}\n`));
        done(127);
      });
      child.on("close", (code, signal) => done(exitCodeOf(code, signal)));
    });
  },
};

const current = new AsyncLocalStorage<ProjectExec>();
/** Set while the daemon carries out an agent's command: a local run would be project code in the daemon. */
const remoteOnly = new AsyncLocalStorage<string>();

/** Run `fn` with project code going to `exec` (the agent's shell), and refused here. */
export function withProjectExec<T>(exec: ProjectExec, fn: () => T): T {
  return remoteOnly.run("Project code never runs in Orchid's daemon; this command has no way to run it in the agent's shell.", () => current.run(exec, fn));
}

/** Where project code runs for the current command. */
export function projectExec(): ProjectExec {
  return current.getStore() ?? localExec;
}

/** Why project code may not run in this process right now, or undefined when it may. */
export function localRunRefused(): string | undefined {
  return remoteOnly.getStore();
}

/** Run a command and return what it printed (stdout, then stderr), for metric commands. */
export async function captureOutput(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  await projectExec().run(command, { cwd, baseEnv: env, extraEnv: {}, echo: false, onStdout: (d) => out.push(d), onStderr: (d) => err.push(d) });
  return `${Buffer.concat(out).toString("utf8")}\n${Buffer.concat(err).toString("utf8")}`;
}
