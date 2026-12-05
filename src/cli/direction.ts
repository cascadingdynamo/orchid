import path from "node:path";
import { actor as callerOf, requireOwner } from "../authority/index.js";
import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { dropGoal, listGoals, NEXT_RELEASE, setGoal } from "../direction/goals.js";
import { notNow, notNowText } from "../direction/not-now.js";
import { getPurpose, setPurpose } from "../direction/purpose.js";
import { roadmapView } from "../direction/view.js";
import { precision, precisionBadge } from "../direction/record.js";
import type { Project } from "../ledger/project.js";
import type { CliDeps } from "./app.js";

interface Ctx {
  deps: CliDeps;
  open: (actor?: string) => Project;
  refresh: () => void;
  setExit: (code: number) => void;
}

/** `orchid purpose` and `orchid goal` (owner only), `orchid roadmap` (the view), and `orchid stream not-now`. */
export function registerDirectionCommands(program: Command, stream: Command, roadmap: Command, ctx: Ctx): void {
  const { deps } = ctx;
  const who = () => ({ owner: callerOf(deps.env).kind === "owner", actor: callerOf(deps.env).id });
  const roadmapFile = (p: Project) => path.join(p.paths.root, loadConfig(p.paths.root).roadmap);

  const purpose = program.command("purpose").description("The project's purpose: the long-term goal its release goals serve. Only the owner sets it; an agent's purpose set asks the owner.");
  purpose
    .command("set <sentence>")
    .description("Set or change the purpose (one sentence), kept in the ledger and at the top of ROADMAP.md. From an agent, this asks the owner with a button that sets it.")
    .option("--test <text>", "a short test for whether work belongs")
    .action((sentence: string, opts: { test?: string }) => {
      const p = ctx.open();
      const r = setPurpose(p.ledger, roadmapFile(p), sentence, opts.test, who());
      ctx.refresh();
      deps.out(r.message);
    });
  purpose
    .command("show", { isDefault: true })
    .description("The purpose, its test, and who set it.")
    .action(() => {
      const pur = getPurpose(ctx.open().ledger);
      deps.out(pur ? [`${pur.sentence} (set by ${pur.set_by}, ${pur.set_at.slice(0, 10)})`, ...(pur.test ? [`Test: ${pur.test}`] : [])].join("\n") : "No purpose yet. The owner sets it: orchid purpose set \"<one sentence>\".");
    });

  roadmap
    .command("show", { isDefault: true })
    .description("The purpose, each release goal with how it serves it and its progress (built, landed, verified), and what waits in Next release.")
    .action(() => deps.out(roadmapView(ctx.open().ledger)));

  const goal = program.command("goal").description(`Release goals: the milestones work may serve. Only the owner sets them; an agent's goal set asks the owner. Work that serves none waits in ${NEXT_RELEASE}.`);
  goal
    .command("set <name>")
    .description("Set or change a release goal (a milestone or roadmap phase). From an agent, this asks the owner with a button that sets it.")
    .option("--text <text>", "what the goal is for, in a line")
    .option("--serves-purpose <line>", "how it serves the project's purpose (needed once a purpose is set)")
    .action((name: string, opts: { text?: string; servesPurpose?: string }) => {
      const r = setGoal(ctx.open().ledger, name, { text: opts.text, servesPurpose: opts.servesPurpose }, who());
      ctx.refresh();
      deps.out(r.message);
    });
  goal
    .command("list")
    .description("The release goals, who set each, and Orchid's precision (how much of what it found itself was worth fixing).")
    .action(() => {
      const ledger = ctx.open().ledger;
      const goals = listGoals(ledger);
      const pur = getPurpose(ledger);
      const lines = goals.length
        ? goals.flatMap((g) => [`${g.name}${g.text ? `: ${g.text}` : ""} (set by ${g.set_by}, ${g.set_at.slice(0, 10)})`, ...(g.serves_purpose ? [`  Serves the purpose: ${g.serves_purpose}`] : [])])
        : ["No release goals yet. Agent work waits in Next release until you set one: orchid goal set <milestone>."];
      const badge = precisionBadge(precision(ledger));
      deps.out([`Purpose: ${pur ? pur.sentence : "not set (orchid purpose set)"}`, ...lines, ...(badge ? [`Precision of Orchid-found work: ${badge}`] : [])].join("\n"));
    });
  goal
    .command("drop <name>")
    .description("Owner only: drop a release goal. New work for it waits in Next release.")
    .action((name: string) => {
      const message = dropGoal(ctx.open().ledger, name, who());
      ctx.refresh();
      deps.out(message);
    });

  stream
    .command("not-now <name>")
    .description(`Owner only: the stream can wait. Its open tasks go back to the inbox under ${NEXT_RELEASE}, the stream stops, and its branch is kept and archived as refs/archive/<branch>.`)
    .action((name: string) => {
      requireOwner(callerOf(deps.env), "stream.not-now");
      const p = ctx.open();
      const r = notNow(p.ledger, loadConfig(p.paths.root), p.paths.root, name, who().actor);
      ctx.refresh();
      deps.out(notNowText(r));
    });
}
