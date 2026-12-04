import { readFileSync } from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { effectiveMode } from "../ledger/modes.js";
import type { Project } from "../ledger/project.js";
import { formatFinding, initialBaseline, measure, projectAreas, readBaseline, writeBaseline, type MetricName } from "../maintenance/health.js";
import { healthRecord, requestException, runHealthCheck, setSpike } from "../maintenance/ratchet.js";
import { commitMessageProblem, runStandards } from "../maintenance/standards.js";
import { applyPoll, fileCandidates, maintenanceShare, postPoll, sweepCandidates } from "../maintenance/sweep.js";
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
  const actor = () => deps.env.ORCHID_ACTOR || (deps.env.ORCHID_ROLE ? deps.env.ORCHID_ROLE : "owner");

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
    .action((opts: { task?: string; stream?: string; base?: string; write?: boolean; all?: boolean; json?: boolean }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const taskId = opts.task ?? (deps.env.ORCHID_TASK_ID || undefined);
      const task = taskId ? p.ledger.getTask(taskId) : undefined;
      if (taskId && !task) throw new Error(`No task with id ${taskId}`);
      const where = runLocation(p, deps.cwd, taskId, opts.stream);
      if (where.note) deps.err(where.note);
      const r = runHealthCheck({ ledger: p.ledger, config, root: p.paths.root, cwd: where.cwd, task, base: opts.base, write: opts.write, all: opts.all });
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
    .action((opts: { force?: boolean }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const file = path.join(deps.cwd, config.health.baseline);
      if (readBaseline(file) && !opts.force) throw new Error(`${config.health.baseline} exists. Bars only tighten through orchid health --write; use --force to start over.`);
      const b = initialBaseline(measure({ cwd: deps.cwd, config: config.health, areas: projectAreas(p.ledger) }, { duplicateMinLines: config.checks.duplicateMinLines }), config.health);
      writeBaseline(file, b);
      const n = Object.values(b.bars).reduce((sum, bars) => sum + Object.keys(bars ?? {}).length, 0);
      deps.out(`Wrote ${config.health.baseline}: ${n} bar(s) for code over budget. Commit it.`);
    });

  const ratchet = program.command("ratchet").description("Ratchet bars and exceptions.");
  ratchet
    .command("allow <metric> <scope>")
    .description("Ask for an exception: let a metric get worse in one file or area, with a reason. The owner's applies at once; an agent's asks the owner. Strict tasks get none.")
    .requiredOption("--task <id>", "the task that needs it")
    .requiredOption("--reason <text>", "why getting worse is right here")
    .option("--until <date>", "until this date (YYYY-MM-DD)")
    .action((metric: string, scope: string, opts: { task: string; reason: string; until?: string }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const task = p.ledger.getTask(opts.task);
      if (!task) throw new Error(`No task with id ${opts.task}`);
      const strict = effectiveMode(p.ledger, config, "ratchet", task) === "strict";
      const r = requestException(p.ledger, { metric: metric as MetricName, scope, task: task.id, reason: opts.reason, until: opts.until, strict }, { owner: !deps.env.ORCHID_ROLE, actor: actor() });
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
    .description("Mark a task as a spike: exploratory work that skips the ratchets, but cannot merge to main until they pass.")
    .option("--off", "make it a normal task again")
    .action((id: string, opts: { off?: boolean }) => {
      const p = ctx.open();
      if (!p.ledger.getTask(id)) throw new Error(`No task with id ${id}`);
      setSpike(p.ledger, id, !opts.off);
      ctx.refresh();
      deps.out(opts.off ? `${id} is a normal task again.` : `${id} is a spike: no ratchets until its stream merges, when they must pass.`);
    });

  program
    .command("sweep")
    .description("The weekly health sweep: file maintenance candidates (largest files, hotspots, duplicates, untested areas, recurring bugs), apply the last poll, and post this week's.")
    .option("--dry-run", "only list what it finds")
    .option("--no-poll", "do not post the weekly poll")
    .action((opts: { dryRun?: boolean; poll: boolean }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const found = sweepCandidates(p.ledger, config, p.paths.root);
      if (opts.dryRun) {
        deps.out(found.length ? found.map((c) => `${c.title} (${c.why}; cost ${c.cost}; benefit ${c.benefit})`).join("\n") : "Nothing found.");
        return;
      }
      const promoted = applyPoll(p.ledger, config);
      const added = fileCandidates(p.ledger, found);
      const poll = opts.poll ? postPoll(p.ledger) : undefined;
      p.ledger.setSetting("sweep.last", new Date().toISOString());
      ctx.refresh();
      const share = maintenanceShare(p.ledger, config);
      deps.out(
        [
          promoted.length ? `Promoted from the poll: ${promoted.join(", ")}.` : "",
          `${added.length} new candidate(s) in the inbox${added.length ? `: ${added.map((t) => t.id).join(", ")}` : ""}.`,
          poll ? `Posted the weekly poll (question #${poll}).` : "",
          `Maintenance share: ${Math.round(share.used * 100)}% of ${Math.round(share.hours)} stream-hour(s) this week; target ${Math.round(share.target * 100)}%.`,
        ]
          .filter(Boolean)
          .join("\n"),
      );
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
      const problem = commitMessageProblem(readFileSync(path.resolve(deps.cwd, file), "utf8"));
      if (problem) {
        deps.err(problem);
        ctx.setExit(1);
      }
    });
}
