import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { backupDir, snapshotWorktree } from "../../src/backup/index.js";
import { addWorktree, rootLedger, tempDir, tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

const TSX = path.resolve("node_modules/tsx/dist/cli.mjs");
const LEDGER_MODULE = path.resolve("src/ledger/ledger.ts");
const SNAPSHOT_MODULE = path.resolve("src/backup/snapshot.ts");

/**
 * One child process: `snap` snapshots a worktree again and again, each time with one new file (new
 * objects to lose), and records every snapshot it stored; `prune` names an old snapshot and prunes
 * again and again, so each pass deletes a ref and runs the prune's gc. Both for `ms`.
 */
function child(mode: "snap" | "prune", root: string, worktree: string, old: string, out: string, ms: number): Promise<number> {
  const script = path.join(tempDir(), `${mode}.ts`);
  writeFileSync(
    script,
    `import { execFileSync } from "node:child_process";\nimport { appendFileSync, writeFileSync } from "node:fs";\n` +
      `import { Ledger } from ${JSON.stringify(LEDGER_MODULE)};\n` +
      `import { backupDir, pruneBackups, snapshotWorktree } from ${JSON.stringify(SNAPSHOT_MODULE)};\n` +
      `const [mode, root, worktree, old, out, ms] = process.argv.slice(2);\n` +
      `const ledger = new Ledger(root + "/.orchid/orchid.db");\n` +
      `const end = performance.now() + Number(ms);\n` +
      `for (let i = 0; performance.now() < end; i++) {\n` +
      `  if (mode === "snap") {\n` +
      `    writeFileSync(worktree + "/new-" + i + ".txt", "round " + i + " " + Math.random() + "\\n");\n` +
      `    try {\n` +
      `      const s = snapshotWorktree(ledger, root, worktree, { force: true });\n` +
      `      if (s?.stored) appendFileSync(out, s.ref + " " + s.commit + "\\n");\n` +
      `    } catch (err) {\n` +
      `      appendFileSync(out, "failed " + String((err as Error).message).split("\\n")[0] + "\\n");\n` +
      `    }\n` +
      `  } else {\n` +
      `    execFileSync("git", ["--git-dir", backupDir(root), "update-ref", "refs/snapshots/old/20000101T000000Z", old]);\n` +
      `    try {\n` +
      `      pruneBackups(ledger, root, 14);\n` +
      `    } catch (err) {\n` +
      `      appendFileSync(out + ".prune", String((err as Error).message).split("\\n").filter((l) => l.startsWith("fatal")).join(" ") + "\\n");\n` +
      `    }\n` +
      `  }\n` +
      `}\n` +
      `ledger.close();\n`,
  );
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [TSX, script, mode, root, worktree, old, out, String(ms)], { stdio: ["ignore", "ignore", "inherit"] });
    c.on("exit", (code) => resolve(code ?? -1));
  });
}

describe("a snapshot racing the prune in another process (#368)", () => {
  it(
    "never saves a snapshot whose objects the prune's gc deleted",
    async () => {
      const repo = tempRepo();
      const wt = addWorktree(repo, "race");
      // Enough objects that each prune's gc takes a while: a wide window for a snapshot to land in.
      mkdirSync(path.join(wt, "many"));
      for (let i = 0; i < 1500; i++) writeFileSync(path.join(wt, "many", `f${i}.txt`), `file ${i}\n`);
      const ledger = rootLedger(repo);
      const old = snapshotWorktree(ledger, repo, wt, { now: new Date("2000-01-01T00:00:00Z") })!.commit;
      // Kept under a ref the prune leaves alone, so each pass can name it as old again.
      execFileSync("git", ["--git-dir", backupDir(repo), "update-ref", "refs/keep/old", old]);
      const out = path.join(tempDir(), "snapshots");
      writeFileSync(out, "");
      // Two places snapshotting (as two agents' hooks do) against one pruning process.
      const wt2 = addWorktree(repo, "race2");
      const codes = await Promise.all([child("snap", repo, wt, old, out, 8000), child("snap", repo, wt2, old, out, 8000), child("prune", repo, wt, old, out, 8000)]);
      expect(codes).toEqual([0, 0, 0]);
      // A prune's gc that found a snapshot naming objects it had deleted fails ("bad tree object").
      const pruneFailures = existsSync(`${out}.prune`) ? readFileSync(`${out}.prune`, "utf8").split("\n").filter(Boolean) : [];
      const lines = readFileSync(out, "utf8").split("\n").filter(Boolean);
      const saved = lines.filter((l) => !l.startsWith("failed "));
      expect(saved.length).toBeGreaterThan(0);
      // Every snapshot that was saved is whole: its commit, tree and every blob are there.
      const missing: string[] = [];
      for (const line of saved) {
        const [, commit] = line.split(" ");
        const objects = execFileSync("git", ["--git-dir", backupDir(repo), "rev-list", "--objects", "--missing=print", commit!], { encoding: "utf8" });
        missing.push(...objects.split("\n").filter((l) => l.startsWith("?")));
      }
      expect({ missing, pruneFailures }).toEqual({ missing: [], pruneFailures: [] });
      expect(() => execFileSync("git", ["--git-dir", backupDir(repo), "fsck", "--connectivity-only", "--no-dangling"], { stdio: "pipe" })).not.toThrow();
    },
    budget(60_000, "two child processes start tsx and snapshot and prune against each other for 8 s"),
  );
});
