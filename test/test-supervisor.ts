import { Supervisor, type SupervisorOptions } from "../src/supervisor/supervisor.js";
import { onCleanup } from "./helpers.js";

/**
 * A Supervisor stopped after the test, pass or fail, so none of its timers outlives the test's
 * ledger (#178). Apart from test/helpers.ts so files that run no supervisor do not load it.
 */
export function testSupervisor(options: SupervisorOptions): Supervisor {
  const supervisor = new Supervisor(options);
  onCleanup(() => supervisor.stop());
  return supervisor;
}
