import { journeyArgs, runLikeMain } from "./cli-main.js";
import { journeyRunner } from "./fake-runner.js";

/**
 * `orchid supervise`'s daemon child under the journey harness (test/journeys/entry.ts starts it):
 * the real child, with the fake orchestrator (test/journeys/fake-runner.ts) as its model and a
 * stand-in for the `claude` CLI's login check, since CI has neither Claude Code nor a login.
 */
const { options, cli } = journeyArgs(process.argv.slice(2));
const LOGGED_IN = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" };

await runLikeMain(cli, {
  sessionRunner: journeyRunner(options.script, options.received),
  claudeCli: { find: () => "claude", status: () => LOGGED_IN, statusAsync: async () => LOGGED_IN },
});
