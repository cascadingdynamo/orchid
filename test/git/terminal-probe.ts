/**
 * The terminal probe's child (test/git/checked-git.test.ts, #382 review): runs one git through the
 * runner, with its real choice of process group (src/shell/process-tree.ts ownGroup), whose alias
 * prints its shell's process group and whether it can open a terminal. Prints one JSON line: this
 * process's own group and what git's shell saw.
 *
 * Usage: terminal-probe.ts <repo>
 */
import { spawnSync } from "node:child_process";
import { runGit } from "../../src/git/daemon-git.js";

const [repo] = process.argv.slice(2) as [string];
const pgidOf = (pid: number) => Number(spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
const r = runGit(["-c", "alias.where=!echo \"group $(ps -o pgid= -p $$)\"; (: </dev/tty) 2>/dev/null && echo tty || echo no-tty", "where"], { cwd: repo });
const out = r.ok ? r.out : "";
console.log(JSON.stringify({ own: pgidOf(process.pid), git: Number(/group\s+(\d+)/.exec(out)?.[1]), tty: /^tty$/m.test(out), ok: r.ok }));
