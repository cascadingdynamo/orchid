import { execFileSync } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import type { Command } from "commander";
import { formatChecks, GIT_INSTALL, runDoctor } from "../setup/doctor.js";
import { withOrchidEnv } from "../setup/env.js";
import { runWizard, type Ask } from "../setup/wizard.js";
import type { TemplateName } from "../templates.js";
import { orchidRoot, realShell, type Shell } from "../update/update.js";
import type { CliDeps } from "./app.js";

/** A terminal prompt; `secret` answers are not echoed. */
export const terminalAsk: Ask = (question, options) =>
  new Promise((resolve) => {
    let muted = false;
    const output = new Writable({
      write(chunk, _enc, done) {
        if (!muted) process.stdout.write(chunk);
        done();
      },
    });
    const rl = createInterface({ input: process.stdin, output, terminal: true });
    rl.question(question, (answer) => {
      rl.close();
      if (options?.secret) process.stdout.write("\n");
      resolve(answer);
    });
    muted = Boolean(options?.secret);
  });

function gitRoot(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Make `dir` a git repository with a first commit of what is already there (respecting any
 * .gitignore). The branch is main. git's own identity settings are used, never changed: without a
 * user.name and user.email the commit is left for the user, with the commands to set them.
 */
export function initRepository(shell: Shell, dir: string): { message: string; error?: string } {
  const git = (...args: string[]) => shell.run("git", args, dir);
  if (git("--version").code !== 0) return { message: "", error: `git is not installed. ${GIT_INSTALL}` };
  const init = git("init", "-q", "-b", "main");
  if (init.code !== 0) return { message: "", error: `git init failed: ${(init.stderr || init.stdout).trim()}` };
  git("add", "-A");
  const commit = git("commit", "-q", "--allow-empty", "-m", "chore: start the repository");
  if (commit.code !== 0) {
    return {
      message: `Made ${dir} a git repository (branch main). The first commit needs your name and email in git: git config --global user.name "Your Name" and git config --global user.email you@example.com, then git commit -m "chore: start the repository".`,
    };
  }
  return { message: `Made ${dir} a git repository (branch main) with a first commit of what was here.` };
}

export function registerSetupCommands(program: Command, deps: CliDeps & { ask?: Ask }, setExit: (code: number) => void): void {
  program
    .command("setup")
    .description("Set Orchid up for this project in a few answers: prerequisites, a preset, the Claude Code plugin, and Discord if you want it.")
    .option("--template <name>", "the preset (default: detected from the files: node, python or default)")
    .option("--discord", "set up the Discord bot now")
    .option("--no-discord", "skip Discord (use the terminal)")
    .option("--no-plugin-install", "do not install Orchid's Claude Code plugin with the claude CLI")
    .option("-y, --yes", "take every default without asking")
    .action(async (opts: { template?: TemplateName; discord?: boolean; pluginInstall: boolean; yes?: boolean }) => {
      let root = gitRoot(deps.cwd);
      if (!root) {
        const shell = deps.shell ?? realShell;
        const ask = opts.yes ? async () => "y" : (deps.ask ?? terminalAsk);
        const answer = (await ask(`${deps.cwd} is not a git repository yet. Orchid keeps every change on a branch, so it needs git. Make this folder a repository now (git init and a first commit)? [Y/n] `, { default: "y" })).trim();
        if (answer && !/^y(es)?$/i.test(answer)) {
          deps.err("Run `git init` here (or cd into your project), then `orchid setup` again.");
          setExit(1);
          return;
        }
        const r = initRepository(shell, deps.cwd);
        if (r.error) {
          deps.err(r.error);
          setExit(1);
          return;
        }
        deps.out(r.message);
        root = gitRoot(deps.cwd);
        if (!root) {
          setExit(1);
          return;
        }
      }
      const { DiscordJsChatClient } = await import("../discord/discordjs.js");
      const code = await runWizard({
        root,
        env: deps.env,
        shell: deps.shell ?? realShell,
        ask: deps.ask ?? terminalAsk,
        out: deps.out,
        yes: opts.yes,
        template: opts.template,
        discord: opts.discord,
        installPlugin: opts.pluginInstall === false ? false : opts.yes ? true : undefined,
        chat: deps.chat ? () => deps.chat! : (token, guild) => new DiscordJsChatClient(token, guild),
        orchidPlugin: path.join(deps.orchidRoot ?? orchidRoot(), "plugin"),
      });
      setExit(code);
    });

  program
    .command("doctor")
    .description("Check everything Orchid needs on this machine and in this project, with how to fix each problem.")
    .option("--json", "print JSON")
    .action((opts: { json?: boolean }) => {
      const checks = runDoctor({ root: gitRoot(deps.cwd), env: withOrchidEnv(deps.env), shell: deps.shell ?? realShell, orchidPlugin: path.join(deps.orchidRoot ?? orchidRoot(), "plugin") });
      deps.out(opts.json ? JSON.stringify(checks, null, 2) : formatChecks(checks));
      if (checks.some((c) => c.level === "fail")) setExit(1);
    });
}
