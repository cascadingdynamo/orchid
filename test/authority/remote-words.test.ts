import { mkdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { remoteWords } from "../../src/authority/remote.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission } from "../../src/supervisor/permissions.js";
import { tempDir } from "../helpers.js";
import { homedir } from "node:os";
import { REMOTE_LANDINGS } from "./remote-landings.js";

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

  it("gets the callback's remote refusal, and an ask in restricted mode (an option word's drive-relative value is refused on Windows)", () => {
    const root = tempDir();
    // `--include=h:x` after a path is remote only in the reading that stops at the first path; in every reading
    // its value is judged too, and Windows reads h:x as a drive-relative path (#317 review): the host-correct reason.
    const optionWhy = process.platform === "win32" ? /drive-relative/ : /after a path .*another host, and starts ssh/;
    for (const [command, why] of [["rsync -a src/ host:/tmp/x", /another host/], ["rsync -a src/ dst/ --include=h:x", optionWhy]] as const) {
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

  // #317 review: none of these may become a question in restricted mode (they were refusals at 6374d328).
  const contexts = (root: string) => [undefined, "w1"].flatMap((agentId) => [false, true].map((restricted) => ({ root, cwd: root, restricted, ...(agentId ? { agentId, worktree: root } : {}) })));
  const deny = (command: string, root: string, why: RegExp) => {
    for (const ctx of contexts(root)) {
      const d = decidePermission("Bash", { command }, ctx, config);
      const who = `${ctx.agentId ? "worker" : "orchestrator"}${ctx.restricted ? " (restricted)" : ""}: ${command}`;
      expect(d.allow, who).toBe(false);
      expect((d as { ask?: unknown }).ask, who).toBeUndefined();
      expect((d as { reason: string }).reason, who).toMatch(why);
    }
  };

  it("refuses a remote source that lands on Orchid's state, git's or Claude's files here, in every context (#317 review)", () => {
    const root = tempDir();
    for (const command of REMOTE_LANDINGS) deny(command, root, /writes \.[\\/]\.(orchid|git|claude)/);
  });

  it("judges a brace word as the words bash makes of it, and a merge rule's file as a path (#317 review)", () => {
    const root = tempDir();
    const key = `${homedir().split("\\").join("/")}/.ssh/id_rsa`;
    for (const command of [`rsync -a {h:x,${key}} out/`, `rsync -a a/ out/ "-f. ${key}"`, `rsync -a a/ out/ "--filter=. ${key}"`, `rsync -a a/ out/ "--filter=merge ${key}"`, `rsync -a a/ out/ "-f: ${key}"`, `rsync -a a/ out/ --exclude-from=${key}`, `rsync -a a/ out/ --password-file=${key}`]) {
      deny(command, root, /credentials/);
    }
  });

  // #317 review: where a line is refused for several causes (a write's landing here, an alternate data stream on
  // Windows), the credential it reaches is the reason the owner sees, the most serious one, on every host.
  it("names the credential a refused line reaches, ahead of its other causes", () => {
    const root = tempDir();
    const key = `${homedir().split("\\").join("/")}/.ssh/id_rsa`;
    for (const command of [`rsync -a {h:x,${key}} .orchid/`, `cp ${key} .orchid/x`, `rsync -a ${key} .git/`]) deny(command, root, /credentials/);
  });
});
