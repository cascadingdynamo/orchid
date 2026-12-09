import os from "node:os";
import { defineConfig } from "vitest/config";
import { defaultBudget, idleShare, onCI, suiteWorkers } from "./test/time-budget.js";

export default defineConfig(async () => ({
  test: {
    include: ["test/**/*.test.ts"],
    // The default budget of a test (test/time-budget.ts): larger on Windows, where starting a
    // process is several times slower. A test past 75% of its budget fails (test/setup-env.ts).
    testTimeout: defaultBudget(),
    // Hooks get the same default budget, not vitest's fixed 10 s (#317 class 4): cleanup after a
    // large test can pass 10 s on Windows. test/helpers.ts's cleanup hook stretches to the test's budget.
    hookTimeout: defaultBudget(),
    // No more test files at once than the machine has cores free (#218): a loaded machine slows
    // every git and node process a test starts. `--maxWorkers` on the command line still wins.
    maxWorkers: suiteWorkers(os.availableParallelism(), await idleShare(), onCI()),
    // Tests never see the parent's ORCHID_* variables or the real Orchid state (bug #3).
    globalSetup: ["test/global-setup.ts"],
    setupFiles: ["test/setup-env.ts"],
  },
}));
