import { rmSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { defaultBudget, hardTimeout } from "./test/time-budget.js";

/**
 * The terminal journey suite (#544 slice 1, #534's user-journey level): `npm run test:journeys`.
 * It drives the real CLI in a pseudo-terminal, so it is kept out of `npm test` and runs in its own
 * CI job, on the changes it concerns and before each 0.x.0 release (.github/ci-plan.json
 * "journeys"). The suite's isolation from the owner's real state is the same as `npm test`'s.
 */
// Each run lists its own expected failures (test/journeys/expected-fail.ts): start the list afresh.
rmSync(path.join(process.env.JOURNEY_CAPTURES || path.join(import.meta.dirname, "journey-captures"), "expected-fail.jsonl"), { force: true });

export default defineConfig({
  test: {
    include: ["test/journeys/**/*.journey.test.ts"],
    testTimeout: hardTimeout(defaultBudget()),
    hookTimeout: hardTimeout(defaultBudget()),
    // Each journey runs a keeper, a daemon child and a node per process: one file at a time keeps
    // the timing of what the screen shows close to an owner's machine.
    fileParallelism: false,
    globalSetup: ["test/global-setup.ts"],
    setupFiles: ["test/setup-env.ts"],
  },
});
