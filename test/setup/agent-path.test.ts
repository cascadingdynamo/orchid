import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentPathCheck } from "../../src/setup/doctor.js";
import { tempDir } from "../helpers.js";

/**
 * #226 round 10: Claude Code runs an agent's commands in a snapshot of the owner's shell, which
 * re-exports the PATH their startup files build. A relative entry there (`.`, `./node_modules/.bin`)
 * lets a program an agent writes into its folder run in place of the real one, such as the gzip tar
 * starts for -z. `orchid doctor` warns about it.
 */

function snapshots(lines: string[][]): string {
  const config = tempDir();
  const dir = path.join(config, "shell-snapshots");
  mkdirSync(dir);
  lines.forEach((body, i) => {
    const file = path.join(dir, `snapshot-bash-${1000 + i}-x.sh`);
    writeFileSync(file, body.join("\n") + "\n");
    // Each later file newer.
    utimesSync(file, new Date(1_700_000_000_000 + i * 60_000), new Date(1_700_000_000_000 + i * 60_000));
  });
  return config;
}

describe("orchid doctor: relative PATH entries in the agents' shell (#226 round 10)", () => {
  it("warns on relative or empty entries in the newest snapshot's PATH", () => {
    const config = snapshots([["export PATH=/usr/bin:/bin"], ["alias x=y", "export PATH='.:/usr/bin::./node_modules/.bin:/bin'"]]);
    const check = agentPathCheck({ CLAUDE_CONFIG_DIR: config });
    expect(check.level).toBe("warn");
    expect(check.detail).toContain("./node_modules/.bin");
    expect(check.detail).toContain("an empty entry");
    expect(check.fix).toMatch(/startup files|\.bashrc/);
  });

  it("is ok for absolute entries only, and when there is no snapshot yet", () => {
    expect(agentPathCheck({ CLAUDE_CONFIG_DIR: snapshots([["export PATH=/usr/bin:/home/me/.local/bin"]]) }).level).toBe("ok");
    expect(agentPathCheck({ CLAUDE_CONFIG_DIR: tempDir() }).level).toBe("ok");
    // The older snapshot's relative entry does not count: only the newest is the shell agents get.
    expect(agentPathCheck({ CLAUDE_CONFIG_DIR: snapshots([["export PATH=.:/usr/bin"], ["export PATH=/usr/bin"]]) }).level).toBe("ok");
  });
});
