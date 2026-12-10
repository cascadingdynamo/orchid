import type { ConfirmInDiscord, Supervision } from "../authority/index.js";
import type { Ledger } from "../ledger/ledger.js";
import { choiceNumbers, choiceStamp, oneLine, pickChoices, START_NO_DISCORD, stopToAnswer } from "../ledger/answer-how.js";

/**
 * An owner-only command typed in a terminal while Orchid supervises the project does not act:
 * agents run as the owner's user, so the terminal cannot prove it is the owner. The CLI asks in
 * Discord instead, and the owner's Run there makes the daemon run the command as them
 * (docs/guide/authority.md). Without Discord nobody could confirm it, so it refuses and says what
 * works: stop Orchid, run it, start Orchid again.
 */

export const TERMINAL_ASKER = "terminal:confirm";

export interface TerminalConfirm {
  /** What to print. */
  text: string;
  code: number;
  question?: number;
}

export function confirmInDiscord(ledger: Ledger, argv: string[], why: ConfirmInDiscord, sup: Supervision, outside: boolean): TerminalConfirm {
  const shown = `orchid ${argv.join(" ")}`;
  if (!sup.running || !sup.discord) {
    // The terminal is the owner's interface here: say exactly what works, and nothing about an interface they do not use (#495).
    return { code: 1, text: `Not applied: \`${shown}\` is for the owner. ${stopToAnswer(START_NO_DISCORD, `\`${shown}\` again`)}` };
  }
  // A choice by number: the card names the option the number means now, and Run is bound to the
  // choices as they stand now, so a question asked again in between is refused at Run (#503).
  const choice = choiceBinding(ledger, argv);
  if (choice && "problem" in choice) return { code: 1, text: `Not applied: ${choice.problem}` };
  const run = choice ? choice.argv : argv;
  // Run is recommended only when the OS places the shell outside the daemon's process tree and
  // service (src/authority/os.ts); a terminal is no sign, since an agent can open one.
  const { question } = ledger.ask({
    text: `You ran \`${shown}\` in a terminal${choice ? ` (${choice.names})` : ""}. Apply it?`,
    agent_id: TERMINAL_ASKER,
    terminal: run,
    subject: `terminal:${argv.join(" ")}`.slice(0, 200),
    recommend: outside ? "run" : "decline",
    why: outside
      ? `It came from a shell outside Orchid's agents (not started by the daemon, not in its service), at ${new Date().toISOString().slice(11, 16)} UTC. Run it if you typed it in the last 2 minutes; otherwise decline.`
      : "Orchid could not place the shell outside its agents, so it may be one of them; run it only if you typed it in the last 2 minutes.",
  });
  ledger.logEvent("authority.confirm_asked", { question: question.id, argv: run, outside }, "terminal");
  return { code: 0, question: question.id, text: `Confirm in Discord: question #${question.id} in #inbox asks you to apply \`${shown}\`.` };
}

/**
 * For `orchid question answer ... --choice <n>` in any order commander accepts (options before or
 * after the id, `--choice 1` or `--choice=1`): which option(s) the numbers mean now, and the argv to
 * run with the question's revision (--of) added, so Run refuses if it is asked again before then.
 * A `--choice` whose question cannot be found here is refused, never asked unbound (#503).
 * Undefined for a command without --choice.
 */
function choiceBinding(ledger: Ledger, argv: string[]): { argv: string[]; names: string } | { problem: string } | undefined {
  const values: string[] = [];
  let stamp: string | undefined;
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    // The answer command's two options that take a value; anything else starting with - is a flag.
    if (a === "--choice" || a === "--of") {
      const v = argv[++i];
      if (v === undefined) return { problem: `${a} needs a value.` };
      if (a === "--choice") values.push(v);
      else stamp = v;
    } else if (a.startsWith("--choice=")) values.push(a.slice("--choice=".length));
    else if (a.startsWith("--of=")) stamp = a.slice("--of=".length);
    else if (a === "--") words.push(...argv.slice(i + 1)), (i = argv.length);
    else if (!a.startsWith("-")) words.push(a);
  }
  if (!values.length) return undefined;
  const typed = "Type it as orchid question answer <id> --choice <n>, with the id orchid question list shows.";
  if (words[0] !== "question" || words[1] !== "answer") return { problem: `--choice is for orchid question answer. ${typed}` };
  const q = /^\d+$/.test(words[2] ?? "") ? ledger.getQuestion(Number(words[2])) : undefined;
  if (!q) return { problem: `No question #${oneLine(words[2] ?? "?").slice(0, 20)} to pick a choice in. ${typed}` };
  const bound = ledger.withRevision(q);
  const r = pickChoices(bound, values, stamp);
  if ("problem" in r) return r;
  const nums = choiceNumbers(values)!;
  const names = [...new Set(nums)].map((n) => `choice ${n}: ${oneLine(q.options[n - 1]!).slice(0, 80)}`).join("; ");
  return { argv: stamp === undefined ? [...argv, "--of", choiceStamp(bound.revision)] : argv, names };
}
