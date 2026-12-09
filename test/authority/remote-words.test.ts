import { mkdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { remoteWords } from "../../src/authority/remote.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { tempDir } from "../helpers.js";

/**
 * Guard (#317 class 4, round 20): a word that names another host (`host:path` for rsync) gets the same answer on every host. Before, the hook judged it as a path:
 * Linux read `host:o.tar` as a file named so and passed it to the callback, which refused it as remote
 * (or asked, in restricted mode); Windows' hook refused it as an alternate data stream first, so the
 * owner got the wrong reason and restricted mode could not ask. Now the hook leaves such words to the
 * callback (remote.ts remoteWords), on every host.
 */
const words = (line: string) => line.split(" ").map((text) => ({ text, source: text }));
const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: [...DEFAULT_CONFIG.orchestratorBash, "tar", "gtar", "rsync"], workerBash: [...DEFAULT_CONFIG.workerBash, "tar", "gtar", "rsync"] };

describe("a word naming another host is one on every host (#317 class 4, round 20)", () => {
  it("reads rsync's operands as remote, and nothing else: not tar's archive, which bsdtar writes here", () => {
    for (const [program, args, word] of [
      ["rsync", "-a src/ host:/tmp/x", "host:/tmp/x"],
      ["rsync", "-a src/ .claude:x", ".claude:x"],
      ["rsync", "-a src/ :x", ":x"],
      // An operand where rsync stops reading options there (the other reading reads it as --include).
      ["rsync", "-a src/ dst/ --include=h:x", "--include=h:x"],
    ] as const) {
      expect([...remoteWords(program, words(args))], `${program} ${args}`).toEqual([word]);
    }
    for (const [program, args] of [
      // `tar` may be bsdtar, which reads its archive here (`tar -cf xy:/../ROADMAP.md a.md` writes ROADMAP.md): the hook judges it.
      ["tar", "-cf host:o.tar src"],
      ["tar", "-cf xy:/../ROADMAP.md a.md"],
      ["gtar", "--file=host:o.tar -c src"],
      ["bsdtar", "-cf host:o.tar src"],
      ["rsync", "-a src/ dst/"],
      ["rsync", "-a src/ C:\\out"],
      ["rsync", "-a src/ C:x"],
      // popt reads --backup-dir's value anywhere: in that reading it is a folder here.
      ["rsync", "a --backup-dir host:x b"],
      ["cp", "a host:b"],
    ] as const) {
      expect([...remoteWords(program, words(args))], `${program} ${args}`).toEqual([]);
    }
  });

  it("gets the callback's remote refusal on every host, and an ask in restricted mode", () => {
    const root = tempDir();
    for (const [command, why] of [["rsync -a src/ host:/tmp/x", /another host/], ["rsync -a src/ dst/ --include=h:x", /ssh/]] as const) {
      for (const kind of ["orchestrator", "worker"] as const) {
        expect(shellAuthorityProblem(command, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }), `hook ${kind}: ${command}`).toBeUndefined();
      }
      const d = decidePermission("Bash", { command }, { root, cwd: root }, config);
      expect(d.allow, command).toBe(false);
      expect((d as { reason: string }).reason, command).toMatch(why);
    }
  });

  // A folder named `xy:` can't be made on Windows; there the hook refuses the word as an alternate data stream.
  it.skipIf(process.platform === "win32")("judges tar's archive as a path in the hook: bsdtar writes `xy:/../ROADMAP.md` here (round 20 review)", () => {
    const root = tempDir();
    mkdirSync(path.join(root, "xy:"));
    for (const kind of ["orchestrator", "worker"] as const) {
      expect(shellAuthorityProblem("tar -cf xy:/../ROADMAP.md a.md", { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root }), kind).toBeTruthy();
    }
  });
});
