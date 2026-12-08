import type { Command } from "commander";
import { actor as callerOf, requireOwner } from "../authority/index.js";
import { ACTORS, actorHeld, enterIdle, idleState, leaveIdle, switchKey } from "../actors/index.js";
import { loadConfig } from "../config.js";
import type { Project } from "../ledger/project.js";
import type { CliDeps } from "./app.js";

interface Ctx {
  deps: CliDeps;
  open: (actor?: string) => Project;
  json: (value: unknown) => void;
}

/** `orchid idle` and `orchid actors`. */
export function registerActorCommands(program: Command, ctx: Ctx): void {
  const { deps } = ctx;
  const who = () => deps.env.ORCHID_ACTOR || "owner";
  const ownerOnly = () => {
    requireOwner(callerOf(deps.env), "idle");
  };

  program
    .command("idle [state]")
    .description("Idle: the orchestrator keeps chatting with its context, and no new development starts. `orchid idle` turns it on, `orchid idle off` turns it off, `orchid idle status` shows it.")
    .action((state: string | undefined) => {
      const p = ctx.open();
      const s = (state ?? "on").toLowerCase();
      if (s === "status") {
        const idle = idleState(p.ledger);
        deps.out(idle ? `Idle since ${idle.since}, turned on by ${idle.by}.` : "Not idle.");
        return;
      }
      if (s !== "on" && s !== "off") throw new Error("Use `orchid idle`, `orchid idle off` or `orchid idle status`.");
      ownerOnly();
      if (s === "on") deps.out(enterIdle(p.ledger, who()) ? "Idle: no new development; running work finishes. `orchid idle off` resumes." : "Already idle.");
      else deps.out(leaveIdle(p.ledger, who()) ? "Idle is off; development continues." : "Not idle.");
    });

  // The same stored pause as /orchid pause and /orchid resume (#120). Run from Discord's Run in the
  // daemon's process, the supervisor follows it at once (daemon.ts); with no daemon, at the next start.
  for (const verb of ["pause", "resume"] as const) {
    program
      .command(verb)
      .description(verb === "pause" ? "Pause Orchid, as /orchid pause does: the orchestrator stops and nothing starts until `orchid resume`. Owner only." : "Lift a pause, as /orchid resume does; the orchestrator starts again. Owner only.")
      .action(() => {
        const p = ctx.open();
        requireOwner(callerOf(deps.env), "pause");
        const paused = p.ledger.getSetting("paused") === "1";
        if (verb === "pause") {
          if (paused) return deps.out("Already paused.");
          p.ledger.setSetting("paused", "1");
          deps.out(deps.ownerGrant ? "Paused." : "Paused: the orchestrator does not start until `orchid resume`.");
        } else {
          if (!paused) return deps.out("Not paused.");
          p.ledger.setSetting("paused", undefined);
          deps.out(deps.ownerGrant ? "Resumed." : "Pause lifted: the orchestrator starts when `orchid supervise` runs.");
        }
      });
  }

  program
    .command("actors")
    .description("What acts on its own: every autonomous part, its switch in orchid.config.json, and whether it runs now.")
    .option("--json", "print JSON")
    .action((opts: { json?: boolean }) => {
      const p = ctx.open();
      const config = loadConfig(p.paths.root);
      const rows = ACTORS.map((a) => ({ ...a, switch: switchKey(a.name), held: actorHeld(p.ledger, config, a.name) ?? null }));
      if (opts.json) return ctx.json(rows);
      for (const r of rows) {
        const state = "safety" in r && r.safety ? "always on (safety)" : r.held === "off" ? "off" : r.held === "idle" ? "held (idle)" : "on";
        deps.out(`${r.name.padEnd(16)} ${state.padEnd(18)} ${r.kind.padEnd(12)} ${r.every}: ${r.does}`);
      }
    });
}
