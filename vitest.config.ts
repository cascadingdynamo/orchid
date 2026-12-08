import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Windows starts a process several times slower than Linux, and many tests start dozens of git
    // and node processes: the same work needs a larger budget there. A hang still times out.
    testTimeout: process.platform === "win32" ? 60_000 : 15_000,
    // Tests never see the parent's ORCHID_* variables or the real Orchid state (bug #3).
    globalSetup: ["test/global-setup.ts"],
    setupFiles: ["test/setup-env.ts"],
  },
});
