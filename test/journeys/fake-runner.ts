import { appendFileSync } from "node:fs";
import { FakeSessionRunner, type FakeScript } from "../../src/supervisor/fake.js";

/**
 * The model, and only the model, in a terminal journey (#544 slice 1, design §7). Everything else
 * is the real CLI: the keeper, its daemon child, the ledger, the supervisor and the terminal
 * output. The child entry (test/journeys/child.ts) passes this runner to runCli through
 * `CliDeps.sessionRunner`; no environment variable or flag selects it.
 *
 * Every message the fake orchestrator receives is appended to `received` as one JSON line, so a
 * journey can tell whether something the owner typed ever reached it.
 */

/** The orchestrator's first words, so a journey knows its session has started. */
export const READY_TEXT = "Fake orchestrator: ready. Nothing to do yet.";

/** What each scripted orchestrator does. */
export const SCRIPTS = {
  /** Says it is ready, then answers each later message by quoting it. */
  quiet: (): FakeScript => {
    let first = true;
    return (message, session) => {
      if (first) {
        first = false;
        session.emit({ type: "text", text: READY_TEXT });
        return;
      }
      session.emit({ type: "text", text: `Fake orchestrator: got "${message.slice(0, 60)}".` });
    };
  },
  /** Says it is ready, then works through a few steps, each a line of text, before its turn ends. */
  busy: (): FakeScript => {
    let first = true;
    return async (message, session) => {
      if (!first) {
        session.emit({ type: "text", text: `Fake orchestrator: got "${message.slice(0, 60)}".` });
        return;
      }
      first = false;
      session.emit({ type: "text", text: READY_TEXT });
      for (let step = 1; step <= 5 && !session.closed; step++) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        session.emit({ type: "text", text: `Fake orchestrator: step ${step} of 5, reading the plan.` });
      }
    };
  },
} as const;

export type ScriptName = keyof typeof SCRIPTS;

/** A fake runner playing `script`, recording what its sessions receive in `received` (a JSONL file). */
export function journeyRunner(script: ScriptName, received: string): FakeSessionRunner {
  const play = SCRIPTS[script]();
  return new FakeSessionRunner((message, session) => {
    appendFileSync(received, JSON.stringify({ at: new Date().toISOString(), session: session.options.sessionId, systemPrompt: session.options.systemPromptAppend, message }) + "\n");
    return play(message, session);
  });
}
