import { vi } from "vitest";
import { isProtected, prepare, PROTECTED_VAR } from "./global-setup.js";

/**
 * Runs before every test file (vitest `setupFiles`). See test/global-setup.ts: it clears the
 * `ORCHID_*` variables again (a test file may have set one) and makes opening a SQLite database
 * at a real Orchid path (the account database, the job queue, a real project's ledger) throw,
 * so a test that resolves ~/.local/state fails loudly instead of writing the owner's state.
 */
prepare(process.env);

vi.mock("../src/db/sqlite.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/db/sqlite.js")>();
  const Original = real.default;
  class GuardedDatabase extends Original {
    constructor(file: string, shared?: { busyTimeoutMs: number }) {
      const guarded = JSON.parse(process.env[PROTECTED_VAR] ?? "[]") as string[];
      if (isProtected(file, guarded)) {
        throw new Error(`Test isolation: a test tried to open real Orchid state at ${file}. Tests must use temporary paths (see test/global-setup.ts).`);
      }
      super(file, shared);
    }
  }
  return { ...real, default: GuardedDatabase };
});
