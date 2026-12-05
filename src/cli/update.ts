import type { Command } from "commander";
import { readClaudeVersion } from "../update/versions.js";
import {
  applyUpdate,
  describePlan,
  orchidRoot,
  defaultUpdateRef,
  planInstallUpdate,
  readUpdateState,
  realShell,
  runningKeeper,
  writeUpdateState,
  type Shell,
} from "../update/update.js";

export interface UpdateCliDeps {
  env: NodeJS.ProcessEnv;
  out: (text: string) => void;
  err: (text: string) => void;
  /** git and npm, faked in tests. */
  shell?: Shell;
  /** The Orchid checkout; default the one this code runs from. */
  orchidRoot?: string;
  /** Whether the supervisor's keeper is running; default reads daemon.json. */
  keeper?: () => number | undefined;
}

/** `orchid update`: move Orchid to origin/main safely, now or at the running supervisor's next task boundary. */
export function registerUpdateCommand(program: Command, deps: UpdateCliDeps, setExit: (code: number) => void): void {
  program
    .command("update")
    .description(
      "Update Orchid to its newest release (a git checkout pulls and builds; an npm install reinstalls), smoke test, roll back on failure. With a supervisor running, it waits for a task boundary, checkpoints the orchestrator and restarts it.",
    )
    .option("--check", "only say what would change (and the Claude Code version)")
    .option("--allow-migration", "allow an update that changes the ledger schema (each ledger is backed up first)")
    .option("--ref <ref>", "what to update to: a release tag such as v0.3.0, or a branch such as origin/main (default: the newest release)")
    .option("--status", "show the update in flight, if any")
    .action((opts: { check?: boolean; allowMigration?: boolean; ref?: string; status?: boolean }) => {
      if (opts.status) {
        const s = readUpdateState(deps.env);
        deps.out(s ? `${s.status}: ${s.from.slice(0, 7)} → ${s.to.slice(0, 7)}${s.error ? ` (${s.error})` : ""}` : "No update in flight.");
        return;
      }
      const shell = deps.shell ?? realShell;
      const root = deps.orchidRoot ?? orchidRoot();
      let ref = opts.ref;
      if (!ref) {
        const d = defaultUpdateRef(shell, root);
        ref = d.ref;
        if (d.note) deps.err(d.note);
      }
      const plan = planInstallUpdate(shell, root, ref);
      deps.out(describePlan(plan));
      if (opts.check) {
        const v = readClaudeVersion();
        deps.out(`Claude Code: ${v ?? "not found on PATH"}. New sessions use whatever \`claude\` is installed; running ones keep theirs.`);
        return;
      }
      if (plan.upToDate) return;
      if (plan.schemaChanged && !opts.allowMigration) {
        deps.err("Not updating: this update changes the ledger schema. Run it again with --allow-migration. Each ledger is backed up to .orchid/backups/ before it migrates, and a rollback restores it.");
        setExit(1);
        return;
      }
      const base = { kind: plan.kind, from: plan.from, to: plan.to, allowMigration: Boolean(opts.allowMigration), pluginOnly: plan.pluginOnly, requestedAt: new Date().toISOString() };
      const keeper = (deps.keeper ?? (() => runningKeeper(deps.env)))();
      if (keeper && !plan.pluginOnly) {
        writeUpdateState({ ...base, status: "requested", announced: false }, deps.env);
        deps.out(
          `The running supervisor (pid ${keeper}) applies it at the next task boundary: no orchestrator turn running and no worker at work. It checkpoints the orchestrator, restarts on the new version, and rolls back if that fails. Watch #alerts, or run \`orchid update --status\`.`,
        );
        return;
      }
      const r = applyUpdate(shell, plan);
      for (const l of r.log) deps.err(l);
      writeUpdateState({ ...base, status: r.ok ? (plan.pluginOnly ? "done" : "applied") : r.rolledBack ? "rolled-back" : "failed", appliedAt: new Date().toISOString(), error: r.error, announced: false }, deps.env);
      if (!r.ok) {
        deps.err(`Update failed${r.rolledBack ? `; rolled back to ${plan.from.slice(0, 7)}` : " and the rollback failed too; check the checkout"}: ${r.error}`);
        setExit(1);
        return;
      }
      deps.out(
        plan.pluginOnly
          ? `Updated to ${plan.tag ?? plan.to.slice(0, 7)}. Only the plugin changed: running sessions reload it when idle, new ones load it.`
          : `Updated to ${plan.tag ?? plan.to.slice(0, 7)}. No supervisor is running; start it with \`orchid supervise\`.`,
      );
    });
}
