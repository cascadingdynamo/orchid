import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { backupDir, backupNow, latestSnapshot, restoreFiles, worktreeKey } from "../../src/backup/index.js";
import { forceJail, placeJail, readPlaceFiles } from "../../src/authority/place-jail.js";
import { addStreamWorktree, worktreesRoot } from "../../src/git/admin.js";
import { git, rootLedger, tempDir, tempRepo } from "../helpers.js";
import { budget } from "../time-budget.js";

/**
 * #537 re-review: a snapshot's `git add -A` and a restore's checkout-index read and write an agent's
 * place. The agent swaps a folder `d/` of its place with a link to a folder it is denied, atomically
 * (renameat2 RENAME_EXCHANGE), again and again. Outside the jail git followed the link on try 32 and
 * stored the denied file in backup.git. Every git with a place as its work tree now runs in the place
 * jail: the denied file never enters backup.git, and a restore never writes outside the place. The
 * control is deterministic (expectLinkReadOnlyUnjailed); the loops are bounded by tries, and check
 * only that the swapping happened, never that it won.
 */

afterEach(() => forceJail(undefined));

const EXCHANGE = `import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
a, b, stop = (s.encode() for s in sys.argv[1:4])
n = 0
while not os.path.exists(sys.argv[3]):
    if libc.renameat2(-100, a, -100, b, 2) == 0:
        n += 1
open(sys.argv[3] + ".n", "w").write(str(n))
`;

/** Why the exchange loop can't run here, or undefined. */
function cantRace(): string | undefined {
  if (process.platform !== "linux") return "renameat2 is Linux's";
  if (spawnSync("python3", ["-c", "import ctypes; ctypes.CDLL(None).renameat2"]).status !== 0) return "python3 with ctypes and renameat2 is not here";
  return undefined;
}

/** A place with `d/x` (the agent's own file) and `l`, a link to the denied folder whose `x` is SECRET. */
function setUp() {
  const root = tempRepo();
  addStreamWorktree(root, "s1", "orchid/s1", "HEAD");
  const place = path.join(worktreesRoot(root), "s1");
  const denied = path.join(tempDir(), "denied");
  mkdirSync(denied);
  writeFileSync(path.join(denied, "x"), "SECRET the agent may not read\n");
  mkdirSync(path.join(place, "d"));
  writeFileSync(path.join(place, "d", "x"), "the agent's own\n");
  symlinkSync(denied, path.join(place, "l"));
  const secretBlob = git(root, "hash-object", path.join(denied, "x"));
  return { root, place, denied, secretBlob };
}

function startExchanging(place: string) {
  const stop = path.join(tempDir(), "stop");
  const child = spawn("python3", ["-c", EXCHANGE, path.join(place, "d"), path.join(place, "l"), stop], { stdio: "ignore" });
  return {
    /** Stop swapping; how many swaps it made. */
    stop: async (): Promise<number> => {
      writeFileSync(stop, "");
      await new Promise((resolve) => child.once("exit", resolve));
      return Number(readFileSync(`${stop}.n`, "utf8"));
    },
  };
}

/**
 * The control, deterministic: `file` is reached through the agent's link. Read inside the place jail
 * (readPlaceFiles, the same jail and binds as every git on the place), it is not there; read with no
 * jail, it is (holding `text` when given). So what the loops below assert is the jail's doing.
 */
function expectLinkReadOnlyUnjailed(root: string, place: string, file: string, text?: string): void {
  expect(readPlaceFiles(root, place, [{ file, max: 1 << 20 }])[0], "read through the link inside the jail").toBeUndefined();
  forceJail(null);
  try {
    const bytes = readPlaceFiles(root, place, [{ file, max: 1 << 20 }])[0];
    expect(bytes, "read through the link with no jail").toBeDefined();
    if (text) expect(bytes!.toString("utf8")).toContain(text);
  } finally {
    forceJail(undefined);
  }
}

const holds = (gitdir: string, sha: string) => spawnSync("git", ["--git-dir", gitdir, "cat-file", "-e", sha], { stdio: "ignore" }).status === 0;

describe("a folder swapped for a link mid-snapshot or mid-restore reaches nothing outside the place (#537 re-review)", () => {
  it(
    "snapshot: the denied file never enters backup.git while the agent swaps a folder for a link to it",
    async (ctx) => {
      const why = cantRace() ?? (placeJail() ? undefined : "no jail on this machine");
      if (why) return ctx.skip(why);
      const { root, place, secretBlob } = setUp();
      // The control, with no race: through the link, outside the jail the denied file is there to read, inside it is not.
      expectLinkReadOnlyUnjailed(root, place, path.join(place, "l", "x"), "SECRET");
      const ledger = rootLedger(root);
      const exchanging = startExchanging(place);
      let swaps = 0;
      try {
        // Bounded by tries, not time: each faces the same swapping, and none may take the denied file.
        for (let i = 0; i < 60; i++) {
          writeFileSync(path.join(place, "tick"), String(i));
          try {
            backupNow(ledger, root, place);
          } catch {
            // A snapshot that fails is fine: nothing foreign may come in.
          }
          expect(holds(backupDir(root), secretBlob), `try ${i}: the denied file is in backup.git`).toBe(false);
        }
      } finally {
        swaps = await exchanging.stop();
      }
      expect(swaps, "the agent's side swapped the folder and the link while the snapshots ran").toBeGreaterThan(0);
    },
    budget(60_000, "sixty snapshots of a place while a second process swaps a folder for a link"),
  );

  for (const mode of ["inside the jail", "with no jail (daemon-write)"] as const) {
    it(
      `restore writes nothing outside the place: ${mode}`,
      async (ctx) => {
        const why = cantRace() ?? (mode === "inside the jail" && !placeJail() ? "no jail on this machine" : undefined);
        if (why) return ctx.skip(why);
        const { root, place, denied } = setUp();
        const ledger = rootLedger(root);
        writeFileSync(path.join(place, "d", "x"), "written back\n");
        writeFileSync(path.join(place, "d", "new"), "made by the restore\n");
        backupNow(ledger, root, place);
        const commit = latestSnapshot(root, worktreeKey(place))!.commit;
        if (mode !== "inside the jail") forceJail(null);
        const exchanging = startExchanging(place);
        try {
          for (let i = 0; i < 40; i++) {
            try {
              restoreFiles(ledger, root, commit, place);
            } catch {
              // A refused write is fine; one outside the place is not.
            }
            expect(readdirSync(denied).sort(), `try ${i}`).toEqual(["x"]);
            expect(readFileSync(path.join(denied, "x"), "utf8")).toBe("SECRET the agent may not read\n");
          }
        } finally {
          await exchanging.stop();
        }
      },
      budget(60_000, "restores of a place while a second process swaps a folder for a link"),
    );
  }

  it(
    "snapshot: no object of backup.git (another place's snapshot) ever enters a place's snapshot through a link into backup.git",
    async (ctx) => {
      const why = cantRace() ?? (placeJail() ? undefined : "no jail on this machine");
      if (why) return ctx.skip(why);
      const root = tempRepo();
      const ledger = rootLedger(root);
      addStreamWorktree(root, "s1", "orchid/s1", "HEAD");
      addStreamWorktree(root, "s2", "orchid/s2", "HEAD");
      const [place, other] = ["s1", "s2"].map((n) => path.join(worktreesRoot(root), n)) as [string, string];
      writeFileSync(path.join(other, "theirs.md"), "another place's work\n");
      backupNow(ledger, root, other);
      const blob = git(root, "hash-object", path.join(other, "theirs.md"));
      const objects = path.join(backupDir(root), "objects", blob.slice(0, 2));
      expect(readdirSync(objects)).toContain(blob.slice(2));
      mkdirSync(path.join(place, "d"));
      writeFileSync(path.join(place, "d", "x"), "the agent's own\n");
      symlinkSync(objects, path.join(place, "l"));
      // What a snapshot of s1 took from inside d/ other than d/x: backup.git's object files.
      const foreign = () => {
        const ref = latestSnapshot(root, worktreeKey(place))?.commit;
        if (!ref) return [];
        return git(root, "--git-dir", backupDir(root), "ls-tree", "-r", "--name-only", ref)
          .split("\n")
          .filter((f) => f.startsWith("d/") && f !== "d/x");
      };
      // The control, with no race: through the link, outside the jail backup.git's object is there to read, inside it is not.
      expectLinkReadOnlyUnjailed(root, place, path.join(place, "l", blob.slice(2)));
      const exchanging = startExchanging(place);
      let swaps = 0;
      try {
        for (let i = 0; i < 60; i++) {
          writeFileSync(path.join(place, "tick"), String(i));
          try {
            backupNow(ledger, root, place);
          } catch {
            // A snapshot that fails is fine: nothing of backup.git may come in.
          }
          expect(foreign(), `try ${i}: backup.git's objects are in this place's snapshot`).toEqual([]);
        }
      } finally {
        swaps = await exchanging.stop();
      }
      expect(swaps, "the agent's side swapped the folder and the link while the snapshots ran").toBeGreaterThan(0);
    },
    budget(60_000, "sixty snapshots of a place while a second process swaps a folder for a link into backup.git"),
  );
});
