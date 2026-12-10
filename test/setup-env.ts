import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { runningTicks } from "../src/db/ticks.js";
import { useWorkerTmpRootForTests } from "../src/authority/worker-tmp-root.js";
import { takeForceClosed } from "./open-databases.js";
import { isProtected, prepare, PROTECTED_VAR, REAL_HOME_VAR, WORKER_TMP_VAR } from "./global-setup.js";
import { installAutomountTripwire, LOOKUP_LIMIT, realFolders, takeAutomountLookups } from "./automount-paths.js";
import { budgetProblem, guardAction, nominalBudget } from "./time-budget.js";

/**
 * Runs before every test file (vitest `setupFiles`). See test/global-setup.ts: it clears the
 * `ORCHID_*` variables again (a test file may have set one) and makes opening a SQLite database
 * at a real Orchid path (the account database, the job queue, a real project's ledger) throw,
 * so a test that resolves ~/.local/state fails loudly instead of writing the owner's state. It also
 * tracks every database a test opens, so the test's temp folder can be removed (test/open-databases.ts).
 */
prepare(process.env);
// Workers' temp folders go in the run's own root, never the machine's orchid-tmp-<uid> (#498).
useWorkerTmpRootForTests(process.env[WORKER_TMP_VAR]);
// No test bills an API account: the API key variables are removed (never read), so whether a
// developer has one set cannot change what billingKind decides in a test (#142).
for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete process.env[k];

// A test looks up only a few made-up paths under /home, /net or /Network: on macOS each asks the
// automounter, and thousands per test ran a test file past the CI job's timeout (#482).
installAutomountTripwire(realFolders(process.env[REAL_HOME_VAR]));
beforeEach(() => {
  takeAutomountLookups();
});
afterEach(() => {
  const looked = takeAutomountLookups();
  if (looked.count > LOOKUP_LIMIT) throw new Error(`The test looked up ${looked.count} made-up paths under an automounted folder, more than ${LOOKUP_LIMIT} (first: ${looked.first}): each is slow on macOS, so use FICTIONAL_HOME or a temp folder (test/automount-paths.ts).`);
});

vi.mock("../src/db/sqlite.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/db/sqlite.js")>();
  const Original = real.default;
  const { trackDatabase, untrackDatabase } = await import("./open-databases.js");
  class GuardedDatabase extends Original {
    readonly file: string;
    constructor(file: string, shared: { busyTimeoutMs: number }) {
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

/**
 * Leaks fail the test that made them (#178). A recurring timer left running (a supervisor or daemon
 * the test never stopped) fires after the test's ledger is closed and crashes the run from inside
 * a timer, blamed on whatever test runs then; a database left open blocks removing the test's
 * folder on Windows. This runs after the test's own cleanup and test/helpers.ts's (hooks run last
 * registered first), which closed what was left: here it is reported. Fix the test so it stops or
 * closes what it opened, e.g. with onCleanup() from test/helpers.ts.
 */
afterEach(() => {
  const ticks = runningTicks();
  for (const t of ticks) t.stop();
  const dbs = takeForceClosed();
  const left: string[] = [];
  if (ticks.length) left.push(`${ticks.length} timer(s) still running (${[...new Set(ticks.map((t) => t.label))].join(", ")}): stop the supervisor or daemon the test started`);
  if (dbs.length) left.push(`${dbs.length} database(s) still open (${shortNames(dbs)}): close the Project, Ledger or queue the test opened`);
  if (left.length) throw new Error(`The test left ${left.join("; and ")}.`);
});

/**
 * The time-budget guard (test/time-budget.ts, #336): a test that used more than 75% of its budget
 * fails here with its numbers (warns on CI), so it is made cheaper before it times out on a slower machine. The
 * time runs from the first beforeEach to after the test's own afterEach hooks: they count too.
 * It measures against the budget, not the hard timeout vitest holds in ctx.task.timeout, which is
 * larger on Windows CI (#412): nominalBudget() turns one back into the other.
 */
let started = 0;
beforeEach(() => {
  started = performance.now();
});
afterEach((ctx) => {
  if (ctx.task.result?.errors?.length) return;
  const problem = budgetProblem(performance.now() - started, nominalBudget(ctx.task.timeout));
  if (!problem) return;
  if (guardAction() === "fail") throw new Error(problem);
  // On CI, an annotation on the run: seen, without failing on a runner's slow moment.
  process.stdout.write(`::warning title=Test time budget::${ctx.task.file?.name ?? ""} > ${ctx.task.name}: ${problem}\n`);
});

// A database opened in beforeAll and left open past the file's end.
afterAll(() => {
  const files = takeForceClosed();
  if (files.length) throw new Error(`The test file left ${files.length} database(s) open: ${shortNames(files)}.`);
});

function shortNames(files: string[]): string {
  return [...new Set(files.map((f) => f.split(/[\\/]/).slice(-2).join("/")))].join(", ");
}
