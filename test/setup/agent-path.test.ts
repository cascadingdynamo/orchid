import { spawnSync } from "node:child_process";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentCdCheck, agentPathCheck, SNAPSHOT_CAP } from "../../src/setup/doctor.js";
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

describe("orchid doctor reads the snapshot carefully (#226 round 11)", () => {
  const posix = process.platform !== "win32";

  it("treats ~ and ~/x as absolute, and reads declare -x and $'...' quoting", () => {
    expect(agentPathCheck({ CLAUDE_CONFIG_DIR: snapshots([["export PATH=~/bin:~:/usr/bin"]]) }).level).toBe("ok");
    const declared = agentPathCheck({ CLAUDE_CONFIG_DIR: snapshots([['declare -x PATH="./bin:/usr/bin"']]) });
    expect(declared.level).toBe("warn");
    expect(declared.detail).toContain("./bin");
    const ansi = agentPathCheck({ CLAUDE_CONFIG_DIR: snapshots([["export PATH=$'/usr/bin:node_modules/.bin\\x3a/bin'"]]) });
    expect(ansi.level).toBe("warn");
    expect(ansi.detail).toContain("node_modules/.bin");
    expect(ansi.detail).not.toContain("\\x3a");
  });

  it("falls back past a newest entry that is not a file, and never waits on a FIFO", () => {
    const config = snapshots([["export PATH=.:/usr/bin"]]);
    const dir = path.join(config, "shell-snapshots");
    mkdirSync(path.join(dir, "snapshot-bash-9999-dir.sh"));
    if (posix) spawnSync("mkfifo", [path.join(dir, "snapshot-bash-9998-fifo.sh")]);
    const later = new Date(1_800_000_000_000);
    utimesSync(path.join(dir, "snapshot-bash-9999-dir.sh"), later, later);
    if (posix) utimesSync(path.join(dir, "snapshot-bash-9998-fifo.sh"), later, later);
    const check = agentPathCheck({ CLAUDE_CONFIG_DIR: config });
    expect(check.level).toBe("warn");
    expect(check.detail).toContain(".");
  });

  it("skips a snapshot past the size cap", () => {
    const config = snapshots([["export PATH=/usr/bin"], ["export PATH=.:/usr/bin", "#".repeat(SNAPSHOT_CAP)]]);
    expect(agentPathCheck({ CLAUDE_CONFIG_DIR: config }).level).toBe("ok");
  });

  it("warns when the snapshot makes cd a function (zoxide, rvm)", () => {
    for (const line of ["eval $'cd () \\n{ \\n    __zoxide_z \"$@\"\\n}' > /dev/null 2>&1", "function cd {", "cd() { builtin cd \"$@\"; }", "pushd () {"]) {
      const check = agentCdCheck({ CLAUDE_CONFIG_DIR: snapshots([["export PATH=/usr/bin", line]]) });
      expect(check.level, line).toBe("warn");
      expect(check.detail, line).toMatch(/makes (cd|pushd) a function or an alias/);
    }
    for (const line of ["eval $'cdx () \\n{ :; }'", "alias cdx=z", "# cd () {", "# alias cd=z"]) {
      expect(agentCdCheck({ CLAUDE_CONFIG_DIR: snapshots([[line]]) }).level, line).toBe("ok");
    }
    expect(agentCdCheck({ CLAUDE_CONFIG_DIR: tempDir() }).level).toBe("ok");
  });

  it("warns when the snapshot makes cd an alias (round 12)", () => {
    for (const line of ["alias cd=z", "alias -- cd='__zoxide_z'", "alias pushd='z'"]) {
      const check = agentCdCheck({ CLAUDE_CONFIG_DIR: snapshots([["export PATH=/usr/bin", "shopt -s expand_aliases", line]]) });
      expect(check.level, line).toBe("warn");
    }
  });
});

describe("orchid doctor reads PATH as bash builds it (#226 round 12)", () => {
  it("reads $PATH as the value before, not as a relative entry", () => {
    expect(agentPathCheck({ CLAUDE_CONFIG_DIR: snapshots([["export PATH=/usr/bin", "PATH=$PATH:/opt/bin"]]) }).level).toBe("ok");
    expect(agentPathCheck({ CLAUDE_CONFIG_DIR: snapshots([["export PATH=/usr/bin", "export PATH=\"${PATH}:/opt/bin\""]]) }).level).toBe("ok");
    const added = agentPathCheck({ CLAUDE_CONFIG_DIR: snapshots([["export PATH=/usr/bin", "PATH=$PATH:."]]) });
    expect(added.level).toBe("warn");
    expect(added.detail).toContain("has . on PATH");
    expect(added.detail).not.toContain("$PATH");
  });

  it("reads PATH set beside other variables on one export line", () => {
    const check = agentPathCheck({ CLAUDE_CONFIG_DIR: snapshots([["export FOO=1 PATH=.:/usr/bin"]]) });
    expect(check.level).toBe("warn");
    expect(check.detail).toContain("has . on PATH");
    expect(agentPathCheck({ CLAUDE_CONFIG_DIR: snapshots([["export FOO=. PATH=/usr/bin MYPATH=."]]) }).level).toBe("ok");
  });
});
