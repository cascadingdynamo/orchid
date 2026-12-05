import type { ConfirmInDiscord, Supervision } from "../authority/index.js";
import type { Ledger } from "../ledger/ledger.js";

/**
 * An owner-only command typed in a terminal while Orchid supervises the project does not act:
 * agents run as the owner's user, so the terminal cannot prove it is the owner. The CLI asks in
 * Discord instead, and the owner's Run there makes the daemon run the command as them
 * (docs/guide/authority.md). Without Discord nobody could confirm it, so it refuses and says how
 * to go on.
 */

export const TERMINAL_ASKER = "terminal:confirm";

export interface TerminalConfirm {
  /** What to print. */
  text: string;
  code: number;
  question?: number;
}

export function confirmInDiscord(ledger: Ledger, argv: string[], why: ConfirmInDiscord, sup: Supervision, interactive: boolean): TerminalConfirm {
  const shown = `orchid ${argv.join(" ")}`;
  if (!sup.running || !sup.discord) {
    return {
      code: 1,
      text:
        `Not applied: \`${shown}\` is for the owner (${why.message.split(". ")[0]}.), and Orchid is running agents here without Discord, so nobody can confirm it is you. ` +
        "Stop Orchid and run it again (agents stop with it), or fix Discord (`orchid doctor`) and run it again to confirm it there.",
    };
  }
  // An agent's Bash tool has no terminal; the owner's shell does. It is a hint, not proof: the owner decides.
  const { question } = ledger.ask({
    text: `You ran \`${shown}\` in a terminal. Apply it?`,
    agent_id: TERMINAL_ASKER,
    terminal: argv,
    subject: `terminal:${argv.join(" ")}`.slice(0, 200),
    recommend: interactive ? "run" : "decline",
    why: interactive
      ? "It came from an interactive terminal, which agents do not have; decline if you did not type it."
      : "It came from a shell with no terminal, which is how agents run commands; run it only if you typed it.",
  });
  ledger.logEvent("authority.confirm_asked", { question: question.id, argv, interactive }, "terminal");
  return { code: 0, question: question.id, text: `Confirm in Discord: question #${question.id} in #inbox asks you to apply \`${shown}\`.` };
}
