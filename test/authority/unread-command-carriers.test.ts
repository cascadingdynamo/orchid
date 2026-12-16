import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem, worktreesRoot, type WorkState } from "../../src/authority/index.js";
import { workerTmpDir } from "../../src/authority/worker-tmp.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { walkCommands } from "../../src/shell/walk.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { git, tempRepo } from "../helpers.js";

// Inert strings for the checkers only. No command in the tables is executed.
function checks() {
  const root = tempRepo();
  const place = path.join(worktreesRoot(root), "s1");
  git(root, "worktree", "add", "-q", "-b", "feat/s1", place);
  const tmp = workerTmpDir(root, "w");
  mkdirSync(tmp, { recursive: true });
  writeFileSync(path.join(place, "a.ts"), "changed");
  symlinkSync(path.join(root, ".git", "hooks", "pre-commit"), path.join(place, "hk"));
  const scope = { root, worktree: place, cwd: place };
  const clean: WorkState = { changed: [], tracked: () => [], commits: () => ["c x"], headPushed: () => false, hasStash: () => true };
  const dirty: WorkState = { ...clean, changed: [{ path: "a.ts", status: "M" }] };
  return (line: string) => {
    const command = line.replaceAll("ROOT", root);
    const judge = (state: WorkState, sandboxed: boolean) => {
      if (sandboxed && shellAuthorityProblem(command, { kind: "worker", ...scope, sandboxed })) return "deny";
      const d = decidePermission("Bash", { command }, { ...scope, agentId: "w", tmp, state, sandboxed, restricted: !sandboxed }, DEFAULT_CONFIG);
      return d.allow ? "run" : d.ask ? "ask" : "deny";
    };
    return [judge(clean, true), judge(dirty, true), shellAuthorityProblem(command, { kind: "worker", ...scope }) ? "deny" : "run", judge(clean, false)];
  };
}

describe("every carrier of a command is read or refused (#682)", () => {
  it("keeps the shell builtins and keywords which run commands in the shared reader", () => {
    const source = readFileSync("src/shell/walk.ts", "utf8");
    const carriers = [
      ["trap", "'marker' EXIT"], ["eval", "'marker'"], ["time", "-p marker"], ["exec", "-a x marker"],
      ["command", "marker"], ["builtin", "marker"], ["coproc", "marker"], ["bind", "-x marker"], ["complete", "-C marker x"],
    ] as const;
    for (const [name, args] of carriers) {
      // Require an actual dispatch site in the reader, and exercise it even on Windows.
      expect(source, name).toMatch(new RegExp(`(?:name === |const WRAPPERS = new Set\\(\\[[^\\n]*)"${name}"`));
      const seen: string[] = [];
      const refused = walkCommands(`${name} ${args}`, process.cwd(), (words) => {
        seen.push(words[0]!);
        return undefined;
      }, () => true);
      if (["bind", "complete", "coproc"].includes(name)) expect(refused, name).toBe(true);
      else expect(seen, name).toContain("marker");
    }
  });

  it.skipIf(process.platform === "win32")("checks the carried command through both hooks and the supervisor, including dirty and restricted work", () => {
    const verdict = checks();
    for (const body of ["perl -pi -e1 hk", "rm a.ts"]) {
      const bare = verdict(body);
      expect(bare[1]).toBe(body === "rm a.ts" ? "ask" : "deny");
      for (const template of [
        "trap 'CMD' EXIT", "trap -- 'CMD' DEBUG", 'builtin trap "CMD" RETURN', "time -p CMD", "time -- CMD",
        "time -p -- CMD", "X=1 time CMD", "/usr/bin/time CMD", "command time -p CMD", "caffeinate -i CMD",
        "setsid CMD", "exec -a x CMD", "exec -la x CMD", "exec -ax CMD", "eval 'CMD'",
      ]) {
        const line = template.replace("CMD", body);
        const result = verdict(line);
        expect.soft(result, line).toEqual(bare);
      }
      for (const template of [
        "coproc CMD", "coproc X { CMD; }", "script -q /dev/null CMD", "complete -C 'CMD' x", "bind -x 'x: CMD'",
        "PROMPT_COMMAND='CMD' bash -i", "BASH_ENV=x.sh bash -c true", "ENV=x.sh sh -i -c true", 'trap "$X" EXIT',
        ...["PS0", "PS1", "PS2", "PS3", "PS4"].flatMap((v) => [v + "='$(CMD)'", "export " + v + "='$(CMD)'", v + "='$(CMD)' bash -i"]),
      ]) {
        const line = template.replace("CMD", body);
        expect(verdict(line), line).toEqual(["deny", "deny", "deny", "deny"]);
      }
    }
  });

  it.skipIf(process.platform === "win32")("follows timed folder changes (#671) and keeps routine timing, cleanup and ordinary variables usable", () => {
    const verdict = checks();
    expect(verdict("printf '%s' 'PS4=x'")).toEqual(["run", "run", "run", "run"]);
    // Only the sandboxed worker has a trusted session TMPDIR. Restricted mode keeps its program list.
    const cleanup = 'rm -f "$TMPDIR/x"';
    expect(verdict(`trap '${cleanup}' EXIT; npm test`)).toEqual(["run", "run", "deny", "deny"]);
    expect(verdict(cleanup)).toEqual(["run", "run", "deny", "deny"]);
    expect(verdict(`trap '${cleanup}' EXIT`)).toEqual(verdict(cleanup));
    for (const prefix of ["time -p", "time --", "time -p command", "! builtin"]) {
      const line = prefix + ' cd "ROOT/.git/hooks"; echo x > pre-commit';
      expect(verdict(line), line).toEqual(["deny", "deny", "deny", "deny"]);
    }
    for (const line of [
      "trap - EXIT", "trap '' INT", "trap -p", "trap -l", "time -p npm test > out.log",
      "time -- true", "X=1 time true", "exec -a x true", "caffeinate -i npm test", "setsid true", "export TEST_ENV=dev",
      "bind -l", "complete -p",
    ]) expect.soft(verdict(line), line).toEqual(["run", "run", "run", "deny"]);
  });
});
