import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { journeyArgs, runLikeMain } from "./cli-main.js";

/**
 * The terminal journey harness's own entry (#544 slice 1, design §7, review L3): the real
 * `orchid` CLI, started the way src/cli/main.ts starts it, except that `orchid supervise`'s keeper
 * starts its daemon child from test/journeys/child.ts, where the fake orchestrator stands in for
 * the model. The swap goes through `CliDeps.spawnChild`, which only code calling runCli can set:
 * no environment variable or flag of the real CLI selects a fake.
 *
 * usage: node --import <tsx loader> test/journeys/entry.ts --journey <dir> -- <orchid arguments>
 */
const { dir, cli } = journeyArgs(process.argv.slice(2));
const tsx = pathToFileURL(path.resolve(import.meta.dirname, "..", "..", "node_modules", "tsx", "dist", "loader.mjs")).href;
const child = path.join(import.meta.dirname, "child.ts");

await runLikeMain(cli, {
  // As the default spawn does: the same stdio as the keeper, the keeper's environment.
  spawnChild: (childArgv, env) => spawn(process.execPath, ["--import", tsx, child, "--journey", dir, "--", ...childArgv], { stdio: "inherit", env }),
});
