import type { Command } from "commander";
import { existsSync } from "node:fs";
import path from "node:path";
import { samePlace } from "../authority/real-path.js";
import { CONFIG_FILE } from "../config.js";
import { groupLabel, missingHookGroups, settingsRunOrchid } from "../hooks/hook-set.js";
import { projectPaths } from "../ledger/project.js";
import { readClaudeVersion } from "../update/versions.js";
import { currentUpdateRecord } from "../update/record.js";
import { knownLedgers } from "../update/schema-guard.js";
import {
  applyUpdate,
  describePlan,
  orchidRoot,
  defaultUpdateRef,
  installIdentity, installedVersion,
  planInstallUpdate,
  realShell,
  runningKeeper,
  writeUpdateState,
  type Shell,
} from "../update/update.js";

export interface UpdateCliDeps {
  env: NodeJS.ProcessEnv;
  /** Where the command runs: a project there is checked for hooks its settings lack. */
  cwd?: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** git and npm, faked in tests. */
  shell?: Shell;
  /** The Orchid checkout; default the one this code runs from. */
  orchidRoot?: string;
  /** Whether the supervisor's keeper is running; default reads daemon.json. */
  keeper?: () => number | undefined;
}

/**
 * Hooks this version needs that the project's .claude/settings lack (src/hooks/hook-set.ts), as a
 * plain note; undefined outside a project, for a plugin-only install, or with nothing missing, and
 * in `install`, Orchid's own checkout: a change there would block its next update (#604).
 * `orchid update` changes Orchid, not projects' committed settings, so it says what to run.
 */
export function missingHooksNote(cwd: string | undefined, env: NodeJS.ProcessEnv, install: string): string | undefined {
  if (!cwd) return undefined;
  let root: string;
  try {
    root = projectPaths(cwd, env).root;
  } catch {
    return undefined;
  }
  if (samePlace(root, install) || !existsSync(path.join(root, CONFIG_FILE)) || !settingsRunOrchid(root)) return undefined;
  const missing = missingHookGroups(root);
  if (!missing.length) return undefined;
  return `This project's .claude/settings lacks Orchid's ${missing.map((g) => `${groupLabel(g)} hook (${g.purpose})`).join(", ")}. Run \`orchid init\` in ${root} to add it (it keeps your own hooks); do the same in each project set up with an older Orchid (\`orchid doctor\` there says).`;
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
      const shell = deps.shell ?? realShell;
      const root = deps.orchidRoot ?? orchidRoot();
      if (opts.status) {
        // Read-only: a stale record is shown as stale, and dropped by the next Orchid start (#488).
        const r = currentUpdateRecord(shell, root, deps.env, { drop: false });
        const s = r.state;
        deps.out(s ? `${s.status}: ${s.from.slice(0, 7)} → ${s.to.slice(0, 7)}${s.error ? ` (${s.error})` : ""}` : (r.stale ?? r.elsewhere ?? r.unverified ?? "No update in flight."));
        return;
      }
      let ref = opts.ref;
      if (!ref) {
        const d = defaultUpdateRef(shell, root);
        ref = d.ref;
        if (d.note) deps.err(d.note);
      }
      const plan = planInstallUpdate(shell, root, ref);
      const running = `v${installedVersion(root) ?? "?"}`;
      // A release's own tag is behind main's merge of it: that one is up to date.
      if (opts.ref && plan.upToDate && plan.to !== plan.from && plan.tag !== running) {
        deps.err(`Not updating: Orchid is at ${running}, which is past ${opts.ref}, and it only updates forwards.`);
        setExit(1);
        return;
      }
      deps.out(describePlan(plan));
      const hooksNote = missingHooksNote(deps.cwd, deps.env, root);
      if (hooksNote) deps.err(hooksNote);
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
      const base = { kind: plan.kind, root: installIdentity(plan.root), from: plan.from, to: plan.to, allowMigration: Boolean(opts.allowMigration), pluginOnly: plan.pluginOnly, requestedAt: new Date().toISOString() };
      const keeper = (deps.keeper ?? (() => runningKeeper(deps.env)))();
      if (keeper && !plan.pluginOnly) {
        writeUpdateState({ ...base, status: "requested", announced: false }, deps.env);
        deps.out(
          `The running supervisor (pid ${keeper}) applies it at the next task boundary: no orchestrator turn running and no worker at work. It checkpoints the orchestrator, restarts on the new version, and rolls back if that fails. Watch #alerts, or run \`orchid update --status\`.`,
        );
        return;
      }
      const here = (() => {
        try {
          return deps.cwd ? [projectPaths(deps.cwd, deps.env).root] : [];
        } catch {
          return [];
        }
      })();
      const r = applyUpdate(shell, plan, () => knownLedgers(deps.env, here));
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
