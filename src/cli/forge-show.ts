import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { requireForge } from "../forge/forge.js";
import { showIssue, showPull } from "../forge/show.js";
import type { Project } from "../ledger/project.js";
import type { CliDeps } from "./app.js";

interface Ctx {
  deps: CliDeps;
  open: (actor?: string) => Project;
}

const number = (value: string) => {
  const n = Number(value.replace(/^#/, ""));
  if (!Number.isInteger(n) || n < 0) throw new Error(`Not a number: ${value}`);
  return n;
};

/**
 * `orchid issues show <n>` and `orchid pr show <n>`: read-only, for the orchestrator and workers
 * alike, so nobody needs the forge's CLI (which agents are not allowed to run).
 */
export function registerForgeShowCommands(program: Command, issues: Command, ctx: Ctx): void {
  const forge = () => {
    const p = ctx.open();
    return requireForge(p.paths.root, loadConfig(p.paths.root));
  };
  issues
    .command("show <number>")
    .description("Print an issue: title, state, labels, body and its last comments (read-only).")
    .option("--comments <n>", "how many recent comments", "5")
    .action(async (n: string, opts: { comments: string }) => {
      ctx.deps.out(await showIssue(ctx.deps.issues ?? forge().issues(), number(n), number(opts.comments)));
    });
  program
    .command("pr")
    .description("Pull requests (merge requests on GitLab), read-only. Streams open theirs with `orchid stream pr`.")
    .command("show <number>")
    .description("Print a pull request: title, state, branches, labels, body and its last comments (read-only).")
    .option("--comments <n>", "how many recent comments", "5")
    .action(async (n: string, opts: { comments: string }) => {
      ctx.deps.out(await showPull(ctx.deps.pulls ?? forge().pulls(), number(n), number(opts.comments)));
    });
}
