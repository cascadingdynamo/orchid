import { readFileSync } from "node:fs";
import { actor as callerOf, agentPath } from "../authority/index.js";
import path from "node:path";
import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { effectiveMode } from "../ledger/modes.js";
import type { Project } from "../ledger/project.js";
import { formatFinding, healthRuns, initialBaseline, measure, projectAreas, readBaseline, writeBaseline, type MetricName } from "../maintenance/health.js";
import { healthRecord, isSpike, metricBlocks, requestException, runHealthCheck, setSpike } from "../maintenance/ratchet.js";
import { kindMix, requireKindChange } from "../streams/spike.js";
import { commitMessageProblem, runStandards } from "../maintenance/standards.js";
import { formatSweep, runSweep, sweepCandidates } from "../maintenance/sweep.js";
import { runLocation, type CliDeps } from "./app.js";

interface Ctx {
  deps: CliDeps;
  open: (actor?: string) => Project;
  json: (value: unknown) => void;
  refresh: () => void;
  setExit: (code: number) => void;
}

/** `orchid health`, `orchid ratchet`, `orchid task spike`, `orchid sweep` and `orchid standards`. */
export function registerMaintenanceCommands(program: Command, ctx: Ctx): void {
  const { deps } = ctx;
  const actor = () => callerOf(deps.env).id;

  const health = program.command("health").description("Code health: budgets per metric, and ratchets where code is already outside them.");
  health
    .command("check", { isDefault: true })
    .description("Judge what this branch touched against the budgets and the baseline's bars, and record it for the done gate.")
    .option("--task <id>", "the task (default: ORCHID_TASK_ID); runs in its worktree")
    .option("--stream <id>", "run in this stream's worktree")
    .option("--base <ref>", "compare with this ref (default: main or master)")
    .option("--write", "tighten improved bars and keep granted exceptions in the baseline file (commit it)")
    .option("--all", "judge everything, not just what the branch touched")
    .option("--json", "print JSON")
    .action(async (opts: { task?: string; stream?: string; base?: string; write?: boolean; all?: boolean; json?: boolean }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const taskId = opts.task ?? (deps.env.ORCHID_TASK_ID || undefined);
      const task = taskId ? p.ledger.getTask(taskId) : undefined;
      if (taskId && !task) throw new Error(`No task with id ${taskId}`);
      const where = runLocation(p, deps.cwd, taskId, opts.stream);
      if (where.note) deps.err(where.note);
      // The metric commands run first, where project code runs (the agent's shell, via the daemon).
      const run = await healthRuns(config.health, [where.cwd, p.paths.root], deps.env);
      const r = runHealthCheck({ ledger: p.ledger, config, root: p.paths.root, cwd: where.cwd, task, base: opts.base, write: opts.write, all: opts.all, run });
      ctx.refresh();
      if (opts.json) return ctx.json({ findings: r.judgement.findings, improved: r.judgement.improved, changed: r.changed });
      if (r.createdBaseline) deps.out(`Wrote the first baseline, ${path.relative(where.cwd, r.baselineFile)}: bars for what is over budget today, so nothing is flagged retroactively. Commit it.`);
      deps.out(`Checked ${r.judgement.checked} file(s) and area(s).`);
      for (const f of r.judgement.findings) deps.out(`${f.allowedBy ? "  allowed" : f.behavioural ? "  WORSE" : "  worse"} ${formatFinding(f)}`);
      if (r.changed.length) deps.out(`Baseline updated (commit ${path.relative(where.cwd, r.baselineFile)}, then run this again):\n${r.changed.map((c) => `  ${c}`).join("\n")}`);
      else if (!opts.write && r.judgement.improved.length) deps.out(`${r.judgement.improved.length} bar(s) can tighten: run with --write and commit the baseline.`);
      deps.out(r.scout);
      if (r.open.length && task) {
        const mode = effectiveMode(p.ledger, config, r.open.some((f) => f.behavioural) ? "ratchet" : "ratchet_vanity", task);
        deps.err(`${task.id}'s done gate is ${mode} for these. Rethink the approach rather than retrying the same change; if getting worse is right here, ask: orchid ratchet allow <metric> <file or area> --task ${task.id} --reason "..."`);
      }
      if (r.open.some((f) => f.behavioural)) ctx.setExit(1);
    });
  health
    .command("baseline")
    .description("Measure this checkout and write the baseline: a bar for everything over budget today.")
    .option("--force", "replace an existing baseline")
    .action(async (opts: { force?: boolean }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const file = path.join(deps.cwd, config.health.baseline);
      if (readBaseline(file) && !opts.force) throw new Error(`${config.health.baseline} exists. Bars only tighten through orchid health --write; use --force to start over.`);
      const run = await healthRuns(config.health, [deps.cwd], deps.env);
      const b = initialBaseline(measure({ cwd: deps.cwd, config: config.health, areas: projectAreas(p.ledger), run }, { duplicateMinLines: config.checks.duplicateMinLines }), config.health);
      writeBaseline(file, b);
      const n = Object.values(b.bars).reduce((sum, bars) => sum + Object.keys(bars ?? {}).length, 0);
      deps.out(`Wrote ${config.health.baseline}: ${n} bar(s) for code over budget. Commit it.`);
    });

  const ratchet = program.command("ratchet").description("Ratchet bars and exceptions.");
  ratchet
    .command("allow <metric> <scope>")
    .description("Ask for an exception: let a metric get worse in one file or area, with a reason. The owner's, and an agent's for a warn-only metric, apply at once (recorded with the reason); an agent's for a blocking metric (type or lint errors) asks the owner. Strict tasks get none.")
    .requiredOption("--task <id>", "the task that needs it")
    .requiredOption("--reason <text>", "why getting worse is right here")
    .option("--until <date>", "until this date (YYYY-MM-DD)")
    .action((metric: string, scope: string, opts: { task: string; reason: string; until?: string }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const task = p.ledger.getTask(opts.task);
      if (!task) throw new Error(`No task with id ${opts.task}`);
      const strict = effectiveMode(p.ledger, config, "ratchet", task) === "strict";
      const r = requestException(p.ledger, { metric: metric as MetricName, scope, task: task.id, reason: opts.reason, until: opts.until, strict, blocks: metricBlocks(config, metric as MetricName) }, { owner: callerOf(deps.env).kind === "owner", actor: actor() });
      ctx.refresh();
      deps.out(r.message);
      if (!r.granted && !r.question) ctx.setExit(1);
    });
  ratchet
    .command("list")
    .description("The baseline's bars and kept exceptions, and a task's last health check.")
    .option("--task <id>", "also show this task's last check")
    .action((opts: { task?: string }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const b = readBaseline(path.join(deps.cwd, config.health.baseline));
      if (!b) deps.out(`No ${config.health.baseline} here yet: only the budgets apply.`);
      else {
        for (const [metric, bars] of Object.entries(b.bars)) {
          deps.out(`${metric} (budget ${config.health.metrics[metric as MetricName].budget}):`);
          for (const [scope, v] of Object.entries(bars ?? {})) deps.out(`  ${scope}: ${v}`);
        }
        for (const n of b.notes) deps.out(`exception ${n.metric} ${n.scope} at ${n.value}${n.until ? ` until ${n.until}` : ""}: ${n.reason} (${n.approved})`);
      }
      if (opts.task) {
        const r = healthRecord(p.ledger, opts.task);
        deps.out(r ? `${opts.task}, ${r.commit?.slice(0, 10)}: ${r.findings.length ? r.findings.map(formatFinding).join("; ") : "nothing worse"}` : `${opts.task} has no health check yet.`);
      }
    });

  const task = program.commands.find((c) => c.name() === "task");
  task
    ?.command("spike <id>")
    .description("Mark a task as a spike: short exploration whose code never lands on main (no push, no PR, no merge); it skips the ratchets.")
    .option("--off", "make it a normal task again")
    .action((id: string, opts: { off?: boolean }) => {
      const p = ctx.open();
      // The lock is read in the write's own transaction, so an admission cannot land between them (#317).
      p.ledger.transaction(() => {
        const t = p.ledger.getTask(id);
        if (!t) throw new Error(`No task with id ${id}`);
        requireKindChange(p.ledger, callerOf(deps.env), t, isSpike(p.ledger, id) ? "spike" : "other", opts.off ? "other" : "spike");
        const mixed = t.stream_id ? kindMix(p.ledger, t.stream_id, [{ task: id, spike: !opts.off }]) : undefined;
        if (mixed) throw new Error(`Refused: ${mixed}`);
        setSpike(p.ledger, id, !opts.off);
      });
      ctx.refresh();
      deps.out(opts.off ? `${id} is a normal task again.` : `${id} is a spike: no ratchets, and its stream never lands on main.`);
    });

  program
    .command("sweep")
    .description("The weekly health sweep: notes on the largest files, hotspots, duplicates, untested areas and stale docs for the weekly report; only bugs that keep coming back go to the inbox (under Next release).")
    .option("--dry-run", "only list what it finds")
    .action((opts: { dryRun?: boolean }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const found = sweepCandidates(p.ledger, config, p.paths.root);
      if (opts.dryRun) {
        deps.out(found.length ? found.map((c) => `${c.title} (${c.why}; cost ${c.cost}; benefit ${c.benefit})`).join("\n") : "Nothing found.");
        return;
      }
      const r = runSweep(p.ledger, config, p.paths.root);
      ctx.refresh();
      deps.out(formatSweep(r));
    });

  const standards = program
    .command("standards")
    .description("Run the standard checks this project turned on (conventional-commits, docs-check, contract-kits). Wrap it as evidence: orchid run commit -- orchid standards.");
  standards
    .command("run", { isDefault: true })
    .option("--base <ref>", "compare with this ref (default: main or master)")
    .action((opts: { base?: string }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const found = runStandards(deps.cwd, config, opts.base);
      deps.out(found.length ? found.map((f) => `${f.standard}: ${f.file ? `${f.file} ` : ""}${f.message}`).join("\n") : `Standards pass (${config.standards.join(", ") || "none on"}).`);
      if (found.length) ctx.setExit(1);
    });
  standards
    .command("commit-msg <file>")
    .description("Check one commit message file; call it from a commit-msg hook.")
    .action((file: string) => {
      const problem = commitMessageProblem(readFileSync(agentPath(deps.env, ctx.open().paths.root, deps.cwd, file), "utf8"));
      if (problem) {
        deps.err(problem);
        ctx.setExit(1);
      }
    });
}
