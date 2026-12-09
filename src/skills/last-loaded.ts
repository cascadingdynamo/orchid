import { existsSync } from "node:fs";
import { Ledger } from "../ledger/ledger.js";
import { projectPaths } from "../ledger/project.js";
import { readLoaded, type SessionLoaded } from "./skills.js";

/**
 * What the last supervised session in the project at `cwd` loaded (#266), for `orchid skills` and
 * `orchid doctor`. Undefined when the project has no ledger yet, or it cannot be read: the caller
 * then reads the disk and says it is a guess.
 */
export function lastLoaded(cwd: string, env: NodeJS.ProcessEnv): SessionLoaded | undefined {
  let ledger: Ledger | undefined;
  try {
    const db = projectPaths(cwd, env).db;
    if (!existsSync(db)) return undefined;
    // Read for `orchid skills` and `orchid doctor`: only read (#332), never migrate.
    ledger = Ledger.openReadOnly(db);
    return readLoaded(ledger);
  } catch {
    return undefined;
  } finally {
    ledger?.close();
  }
}
