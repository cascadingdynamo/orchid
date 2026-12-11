import os from "node:os";
import { defineConfig } from "vitest/config";
import { defaultBudget, hardTimeout, idleShare, onCI, suiteWorkers } from "./test/time-budget.js";

export default defineConfig(async () => ({
  test: {
    include: ["test/**/*.test.ts"],
    // The terminal journeys run on their own (vitest.journeys.config.ts, `npm run test:journeys`).
    exclude: ["**/node_modules/**", "test/journeys/**/*.journey.test.ts"],
    // The hard timeout of a test that states no budget (test/time-budget.ts): its default budget,
    // larger on Windows, where starting a process is several times slower, and on Windows CI times
    // SLOWDOWN_MARGIN to ride out runner slowdowns (#412). A test past 75% of its budget, not of
    // this, fails (test/setup-env.ts).
    testTimeout: hardTimeout(defaultBudget()),
    // Hooks get the same hard timeout, not vitest's fixed 10 s (#317 class 4): cleanup after a
    // large test can pass 10 s on Windows. test/helpers.ts's cleanup hook stretches to the test's timeout.
    hookTimeout: hardTimeout(defaultBudget()),
    // No more test files at once than the machine has cores free (#218): a loaded machine slows
    // every git and node process a test starts. `--maxWorkers` on the command line still wins.
    maxWorkers: suiteWorkers(os.availableParallelism(), await idleShare(), onCI()),
    // Tests never see the parent's ORCHID_* variables or the real Orchid state (bug #3).
    globalSetup: ["test/global-setup.ts"],
    setupFiles: ["test/setup-env.ts"],
  },
}));
