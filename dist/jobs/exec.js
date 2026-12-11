import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { posixShell, shellArgs } from "../shell/posix.js";
import { passthrough } from "../output/report.js";
function signalNumber(signal) {
    return { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 }[signal] ?? 1;
}
export const exitCodeOf = (code, signal) => code ?? (signal ? 128 + signalNumber(signal) : 1);
/** Run it in this process's POSIX shell (src/shell/posix.ts), in its own process group so Ctrl-C reaches all of it. */
export const localExec = {
    where: "here",
    run(command, o) {
        const refused = remoteOnly.getStore();
        if (refused)
            return Promise.reject(new Error(refused));
        return new Promise((resolve) => {
            const env = { ...o.baseEnv, ...o.extraEnv };
            const child = spawn(posixShell(), shellArgs(command), {
                cwd: o.cwd,
                detached: process.platform !== "win32",
                env,
                stdio: ["ignore", "pipe", "pipe"],
            });
            if (child.pid)
                o.onStart?.(child.pid);
            const forward = (sig) => {
                if (!child.pid)
                    return;
                try {
                    process.kill(process.platform === "win32" ? child.pid : -child.pid, sig);
                }
                catch {
                    // Already gone.
                }
            };
            process.on("SIGINT", forward);
            process.on("SIGTERM", forward);
            child.stdout.on("data", (d) => {
                o.onStdout(d);
                if (o.echo)
                    passthrough("out", d);
            });
            child.stderr.on("data", (d) => {
                o.onStderr(d);
                if (o.echo)
                    passthrough("err", d);
            });
            let settled = false;
            const done = (code) => {
                if (settled)
                    return;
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
const current = new AsyncLocalStorage();
/** Set while the daemon carries out an agent's command: a local run would be project code in the daemon. */
const remoteOnly = new AsyncLocalStorage();
/** Run `fn` with project code going to `exec` (the agent's shell), and refused here. */
export function withProjectExec(exec, fn) {
    return remoteOnly.run("Project code never runs in Orchid's daemon; this command has no way to run it in the agent's shell.", () => current.run(exec, fn));
}
/** Where project code runs for the current command. */
export function projectExec() {
    return current.getStore() ?? localExec;
}
/** Why project code may not run in this process right now, or undefined when it may. */
export function localRunRefused() {
    return remoteOnly.getStore();
}
/** Run a command and return what it printed (stdout, then stderr), for metric commands. */
export async function captureOutput(command, cwd, env) {
    const out = [];
    const err = [];
    await projectExec().run(command, { cwd, baseEnv: env, extraEnv: {}, echo: false, onStdout: (d) => out.push(d), onStderr: (d) => err.push(d) });
    return `${Buffer.concat(out).toString("utf8")}\n${Buffer.concat(err).toString("utf8")}`;
}
