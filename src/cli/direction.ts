import type { Command } from "commander";
import { loadConfig } from "../config.js";
import { dropGoal, listGoals, NEXT_RELEASE, setGoal } from "../direction/goals.js";
import { notNow, notNowText } from "../direction/not-now.js";
import { precision, precisionBadge } from "../direction/record.js";
import type { Project } from "../ledger/project.js";
import type { CliDeps } from "./app.js";

interface Ctx {
  deps: CliDeps;
  open: (actor?: string) => Project;
  refresh: () => void;
  setExit: (code: number) => void;
}

/** `orchid goal` (release goals, owner only) and `orchid stream not-now`. */
export function registerDirectionCommands(program: Command, stream: Command, ctx: Ctx): void {
  const { deps } = ctx;
  const who = () => ({ owner: !deps.env.ORCHID_ROLE, actor: deps.env.ORCHID_ACTOR || deps.env.ORCHID_ROLE || "owner" });

  const goal = program.command("goal").description(`Release goals: the milestones work may serve. Only the owner sets them; an agent's goal set asks the owner. Work that serves none waits in ${NEXT_RELEASE}.`);
  goal
    .command("set <name>")
    .description("Set or change a release goal (a milestone or roadmap phase). From an agent, this asks the owner with a button that sets it.")
    .option("--text <text>", "what the goal is for, in a line")
    .action((name: string, opts: { text?: string }) => {
      const r = setGoal(ctx.open().ledger, name, opts.text, who());
      ctx.refresh();
      deps.out(r.message);
    });
  goal
    .command("list")
    .description("The release goals, who set each, and Orchid's precision (how much of what it found itself was worth fixing).")
    .action(() => {
      const ledger = ctx.open().ledger;
      const goals = listGoals(ledger);
      const lines = goals.length ? goals.map((g) => `${g.name}${g.text ? `: ${g.text}` : ""} (set by ${g.set_by}, ${g.set_at.slice(0, 10)})`) : ["No release goals yet. Agent work waits in Next release until you set one: orchid goal set <milestone>."];
      const badge = precisionBadge(precision(ledger));
      deps.out([...lines, ...(badge ? [`Precision of Orchid-found work: ${badge}`] : [])].join("\n"));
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
      if (deps.env.ORCHID_ROLE) throw new Error("Only the owner says Not now to a stream.");
      const p = ctx.open();
      const r = notNow(p.ledger, loadConfig(p.paths.root), p.paths.root, name, who().actor);
      ctx.refresh();
      deps.out(notNowText(r));
    });
}
