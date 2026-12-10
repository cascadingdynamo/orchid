import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#514; part of #317): a plain readFileSync blocks forever on a named pipe and throws on a
 * folder, and an agent or the owner can put either at any path they can write (the roadmap,
 * orchid.config.json, plans, NOTES.md, a place's git files). Such reads go through
 * readRegularFile / readRegularBytes (src/fs/regular-file.ts), or readText for project text.
 *
 * Every raw readFileSync call left in src is listed here, per file, with why nothing an agent or
 * the owner can replace reaches it. A new call fails this test: use the regular-file reader, or add
 * it here with its reason if the path is Orchid's own or the kernel's.
 */
const SRC = path.join(__dirname, "..", "..", "src");

/** `<file>` -> how many raw calls it may make, and why each is safe. */
const ALLOWED: Record<string, { calls: number; why: string }> = {
  "authority/os.ts": { calls: 1, why: "/proc and /sys files of the kernel's: never a FIFO an agent made" },
  "fs/process-holder.ts": { calls: 1, why: "/proc/sys/kernel/random/boot_id, the kernel's" },
  "jobs/process-probe.ts": { calls: 1, why: "/proc/<pid>/stat, the kernel's" },
  "ledger/artifact-scan.ts": { calls: 1, why: "/proc/<pid>/status, the kernel's" },
  "shell/walk.ts": { calls: 1, why: "/etc/passwd, the system's" },
  "setup/doctor.ts": { calls: 1, why: "reads an fd it opened O_NONBLOCK and fstat-checked as a regular file just above" },
  "authority/supervised.ts": { calls: 3, why: "the supervisor lock in .orchid/, Orchid's state that no agent may write (authority/paths.ts)" },
  "reuse/catalog.ts": { calls: 1, why: "the reuse catalog in .orchid/, Orchid's own state" },
  "streams/spend.ts": { calls: 1, why: "the pending-spend file in .orchid/, Orchid's own state" },
  "streams/heal.ts": { calls: 1, why: "a job's log, written by Orchid's job runner under .orchid/" },
  "jobs/run.ts": { calls: 1, why: "the job's own log, which this runner just wrote under .orchid/" },
  "backup/snapshot.ts": { calls: 1, why: "the saved tips file in .orchid/backup.git, Orchid's own state" },
  "update/update.ts": { calls: 4, why: "Orchid's own state files in its home folder and its install's package.json" },
  "cli/app.ts": { calls: 1, why: "the package.json of Orchid's own install, for its version" },
  "plugin/plugin.ts": { calls: 1, why: "hashes the files of Orchid's own plugin folder" },
  "supervisor/workers.ts": { calls: 1, why: "worker types from Orchid's own plugin folder" },
  "measure/run.ts": { calls: 1, why: "the measure harness's own run record, offline tooling" },
  "measure/task.ts": { calls: 1, why: "the measure harness's task file, offline tooling" },
  "measure/transcript.ts": { calls: 2, why: "Claude Code transcripts read by the offline measure harness, never by the daemon" },
  "authority/watch.ts": { calls: 2, why: "the owner watch's config reads; PR #506 moves them to readRegularFile (this list allows at most, so it passes once that lands)" },
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

/** The node:fs reads that open a path as given: sync, callback, promise and stream forms. */
const READS = ["readFileSync", "readFile", "createReadStream"];

/**
 * Raw reads in `text`, not counting imports or comments: a call of any READS name, bare or as a
 * member (`fs.readFileSync(`, `fs.promises.readFile(`, `fsp.readFile(`), and an alias imported under
 * another name (`readFileSync as read`), which counts as a call so it can't slip past.
 */
export function rawReads(text: string): number {
  const aliases = [...text.matchAll(new RegExp(`\\b(?:${READS.join("|")})\\s+as\\s+(\\w+)`, "g"))].map((m) => m[1]!);
  const names = [...READS, ...aliases];
  const call = new RegExp(`(?<![\\w])(?:${names.join("|")})\\s*\\(`, "g");
  return (
    aliases.length +
    text
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && !/^\s*import\b/.test(l))
      .reduce((n, l) => n + [...l.matchAll(call)].length, 0)
  );
}

describe("raw readFileSync only where nothing replaceable is read (#514)", () => {
  it("finds a call, and skips comments and imports", () => {
    expect(rawReads('import { readFileSync } from "node:fs";\nconst a = readFileSync(f, "utf8");\n// readFileSync(x)\n')).toBe(1);
  });

  it("finds member calls, the promise and stream forms, and aliases", () => {
    expect(rawReads('const a = fs.readFileSync(f);\nconst b = await fs.promises.readFile(f);\nconst c = await fsp.readFile(f);\nconst d = createReadStream(f);\n')).toBe(4);
    expect(rawReads('import { readFileSync as slurp } from "node:fs";\nconst a = slurp(f);\n')).toBe(2);
    expect(rawReads("const a = readRegularFile(f);\nconst b = myreadFile(f);\n")).toBe(0);
  });

  it("every raw readFileSync in src is listed with its reason", () => {
    const found: Record<string, number> = {};
    for (const f of files(SRC)) {
      const n = rawReads(readFileSync(f, "utf8"));
      if (n) found[rel(f)] = n;
    }
    const over = Object.entries(found)
      .filter(([f, n]) => n > (ALLOWED[f]?.calls ?? 0))
      .map(([f, n]) => `${f}: ${n} raw readFileSync call(s), ${ALLOWED[f]?.calls ?? 0} allowed. Read files an agent or the owner can replace with readRegularFile / readText (src/fs/regular-file.ts), or list it in ALLOWED with why it is safe.`);
    expect(over).toEqual([]);
  });

  it("each listed file still has the calls it is allowed (stale entries are removed)", () => {
    const stale = Object.keys(ALLOWED).filter((f) => f !== "authority/watch.ts" && rawReads(readFileSync(path.join(SRC, f), "utf8")) === 0);
    expect(stale).toEqual([]);
  });
});
