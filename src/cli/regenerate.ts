import path from "node:path";
import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { runGit } from "../git/daemon-git.js";
import { defaultJobsDbPath, JobQueue } from "../jobs/queue.js";
import { runJob } from "../jobs/run.js";
import type { Project } from "../ledger/project.js";
import { streamSandbox } from "../sandbox/sandbox.js";
import { regenerateConflicts } from "../streams/generated.js";
import type { Actor } from "../authority/index.js";
import type { CliDeps } from "./app.js";

interface Ctx {
  deps: CliDeps;
  open: (label?: string) => Project;
  who: () => Actor;
  where: (p: Project, taskId: string | undefined, streamId: string | undefined) => { cwd: string; stream?: string; note?: string };
  setExit: (code: number) => void;
}

/** `orchid stream regenerate`: a merge stopped only on generated files is rebuilt, never resolved by hand (#339 P8). */
export function registerRegenerateCommand(stream: Command, ctx: Ctx): void {
  const { deps } = ctx;
  stream
    .command("regenerate")
    .description(
      "While a merge stops on conflicts that are all in the project's generated files (config generated), rebuild them with their command through the job queue and stage the result; conflicts anywhere else are left to you. Never resolve generated files by hand.",
    )
    .option("--task <id>", "the task (default: the task you work on)")
    .option("--stream <id>", "the stream's worktree")
    .action(async (opts: { task?: string; stream?: string }) => {
      const p = ctx.open("run");
      const config = loadConfig(p.paths.root);
      const taskId = opts.task ?? ctx.who().task;
      const where = ctx.where(p, taskId, opts.stream);
      if (where.note) deps.err(where.note);
      if (!config.generated.length) {
        deps.err('No generated files are declared, so every conflict is yours to resolve. Declare them in orchid.config.json: "generated": [{ "paths": ["dist/**"], "command": "npm run compile" }].');
        return ctx.setExit(1);
      }
      const queue = deps.jobs ?? new JobQueue(defaultJobsDbPath(deps.env));
      try {
        const sb = streamSandbox(p.ledger, config, where.stream);
        const sandbox = sb ? { ...sb, worktree: p.ledger.getStream(where.stream!)?.worktree ?? where.cwd, repo: p.paths.root } : undefined;
        const outcome = await regenerateConflicts(config.generated, {
          cwd: where.cwd,
          git: (args, answers) => runGit(args, { cwd: where.cwd, agentRepo: true, answers }),
          run: async (command) =>
            (
              await runJob({ kind: "build", command, cwd: where.cwd, project: p.paths.root, logDir: path.join(p.paths.dir, "runs"), config, ledger: p.ledger, queue, task_id: taskId, stream_id: where.stream, env: deps.env, pollMs: deps.jobPollMs, log: deps.err, echo: deps.echoRuns, sandbox })
            ).exitCode,
        });
        switch (outcome.state) {
          case "none":
            return deps.out("No merge conflicts here.");
          case "no-merge":
            deps.err("No merge is in progress here. Only a merge of main stopped on conflicts is rebuilt; finish a rebase, cherry-pick or stash pop yourself.");
            return ctx.setExit(1);
          case "mixed": {
            const why = [
              outcome.others.length ? `${outcome.others.join(", ")} ${outcome.others.length > 1 ? "are" : "is"} not generated` : "",
              outcome.links.length ? `${outcome.links.join(", ")} ${outcome.links.length > 1 ? "are submodule links" : "is a submodule link"}, which no build makes` : "",
            ].filter(Boolean);
            deps.err(`Not regenerate-only: ${why.join("; ")}. Nothing was changed. Resolve ${outcome.others.length + outcome.links.length > 1 ? "them" : "it"} yourself first${outcome.generated.length ? `, then run this again for ${outcome.generated.join(", ")}` : ""}.`);
            return ctx.setExit(1);
          }
          case "failed":
            p.ledger.logEvent("merge.regenerate_failed", { stream: where.stream ?? null, task: taskId ?? null, paths: outcome.paths, why: outcome.why });
            deps.err(`Could not rebuild the generated files: ${outcome.why}.`);
            return ctx.setExit(1);
          case "resolved":
            // How often this happens is the count of these events (#339 P8: record it).
            p.ledger.logEvent("merge.regenerated", { stream: where.stream ?? null, task: taskId ?? null, paths: outcome.paths, commands: outcome.commands, staged: outcome.staged.length });
            return deps.out(`Rebuilt ${outcome.paths.length === 1 ? "1 conflicted generated file" : `${outcome.paths.length} conflicted generated files`} with ${outcome.commands.map((c) => `\`${c}\``).join(", ")} and staged ${outcome.staged.length}. Commit the merge; CI's check that built files match their sources verifies it.`);
        }
      } finally {
        if (!deps.jobs) queue.close();
      }
    });
}
