import { afterAll, vi } from "vitest";
import { takeForceClosed } from "./open-databases.js";
import { isProtected, prepare, PROTECTED_VAR } from "./global-setup.js";

/**
 * Runs before every test file (vitest `setupFiles`). See test/global-setup.ts: it clears the
 * `ORCHID_*` variables again (a test file may have set one) and makes opening a SQLite database
 * at a real Orchid path (the account database, the job queue, a real project's ledger) throw,
 * so a test that resolves ~/.local/state fails loudly instead of writing the owner's state. It also
 * tracks every database a test opens, so the test's temp folder can be removed (test/open-databases.ts).
 */
prepare(process.env);

vi.mock("../src/db/sqlite.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/db/sqlite.js")>();
  const Original = real.default;
  const { trackDatabase, untrackDatabase } = await import("./open-databases.js");
  class GuardedDatabase extends Original {
    readonly file: string;
    constructor(file: string, shared?: { busyTimeoutMs: number }) {
      const guarded = JSON.parse(process.env[PROTECTED_VAR] ?? "[]") as string[];
      if (isProtected(file, guarded)) {
        throw new Error(`Test isolation: a test tried to open real Orchid state at ${file}. Tests must use temporary paths (see test/global-setup.ts).`);
      }
      super(file, shared);
      this.file = file;
      // Tracked so a test's temp folder can be removed on Windows (test/helpers.ts removeDir).
      trackDatabase(this);
    }
    override close(): void {
      super.close();
      untrackDatabase(this);
    }
  }
  return { ...real, default: GuardedDatabase };
});

// Leaks stay visible: one line per test file that left databases for the cleanup to close.
afterAll(() => {
  const files = takeForceClosed();
  if (files.length) process.stderr.write(`test cleanup closed ${files.length} database(s) left open: ${[...new Set(files.map((f) => f.split(/[\\/]/).slice(-2).join("/")))].join(", ")}\n`);
});
