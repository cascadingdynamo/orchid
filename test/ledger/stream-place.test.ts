import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { projectPaths } from "../../src/ledger/project.js";
import { branchKey } from "../../src/ledger/ledger.js";
import { readPlace } from "../../src/ledger/stream-place.js";
import { addWorktree, git, legacyStream, tempRepo, testLedger, testProject } from "../helpers.js";

async function orchid(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: {}, out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A project with two ledgers on its one file, as two orchid processes would have, and its places folder. */
function twoOpeners() {
  const repo = tempRepo();
  const a = testProject(repo).ledger;
  const b = testLedger(projectPaths(repo, {}).db);
  return { repo, a, b, places: `${repo}-worktrees` };
}

/** Make a place on disk the way an open does: a checkout of a new `branch` at `dir`. */
const makePlace = (repo: string, dir: string, branch: string) => git(repo, "worktree", "add", "-q", "-b", branch, dir);

describe("the place-and-branch rule (#332, #317 class 5)", () => {
  it("compares branch names in NFC and case-folded as filesystems fold them (item 4)", () => {
    expect(branchKey("fix/ſtate")).toBe(branchKey("fix/state"));
    expect(branchKey("fıx/a")).toBe(branchKey("fix/a"));
    expect(branchKey("FIX/A")).toBe(branchKey("fıx/a"));
    expect(branchKey("café")).toBe(branchKey("café"));
    expect(branchKey("refs/heads/Fix//ſ/")).toBe("fix/s");
    const { a } = twoOpeners();
    a.addStream({ id: "s1", branch: "fix/state" });
    expect(a.branchHolder("s2", "Fix/ſtate")).toBe("s1");
    expect(() => a.addStream({ id: "s2", branch: "fıx/ſtate".replace("ı", "i") })).toThrow(/stream s1's/);
    a.addStream({ id: "s3", branch: "fıx/a" });
    expect(() => a.addStream({ id: "s4", branch: "FIX/A" })).toThrow(/stream s3's/);
  });

  it("stream update --branch and --worktree are held to the place's checked-out branch, as open is (item 3)", async () => {
    const repo = tempRepo();
    const places = `${repo}-worktrees`;
    expect((await orchid(repo, "stream", "open", "s1", "--branch", "orchid/s1", "--worktree", "s1")).code).toBe(0);
    // A new branch the place does not have checked out.
    const moved = await orchid(repo, "stream", "update", "s1", "--branch", "orchid/other");
    expect(moved.code).toBe(1);
    expect(moved.err).toMatch(/checked out, not orchid\/other/);
    // A place that holds another branch than the stream records.
    expect((await orchid(repo, "stream", "open", "s2", "--branch", "orchid/s2")).code).toBe(0);
    const outside = addWorktree(repo, "wt-x");
    const placed = await orchid(repo, "stream", "update", "s2", "--worktree", outside);
    expect(placed.code).toBe(1);
    expect(placed.err).toMatch(/branch feat\/wt-x checked out, not orchid\/s2/);
    const { ledger } = testProject(repo);
    expect(ledger.getStream("s1")).toMatchObject({ branch: "orchid/s1", worktree: path.join(places, "s1") });
    expect(ledger.getStream("s2")).toMatchObject({ branch: "orchid/s2", worktree: null });
    // The ledger is the authority: a direct write is judged the same way, inside its transaction.
    expect(() => ledger.updateStream("s1", { branch: "orchid/zzz" })).toThrow(/checked out, not orchid\/zzz/);
    expect(() => ledger.updateStream("s2", { worktree: outside })).toThrow(/checked out, not orchid\/s2/);
    // Both together, agreeing with the place, are fine.
    const both = await orchid(repo, "stream", "update", "s2", "--branch", "feat/wt-x", "--worktree", outside);
    expect(both.code, both.err).toBe(0);
    expect(testProject(repo).ledger.getStream("s2")).toMatchObject({ branch: "feat/wt-x", worktree: outside });
  });

  it("a stream coming back to life is judged again: its place may be another's by now", () => {
    const { a, repo, places } = twoOpeners();
    const w = path.join(places, "w");
    makePlace(repo, w, "orchid/w");
    a.addStream({ id: "old", branch: "orchid/w", worktree: w });
    a.updateStream("old", { status: "dropped" });
    a.addStream({ id: "new", branch: "orchid/w", worktree: w });
    expect(() => a.updateStream("old", { status: "open" })).toThrow(/stream new's/);
  });
});

describe("two opens of one place (#332 item 1)", () => {
  it("A made the place and has not recorded it yet: B's open of it is refused, and A records it", async () => {
    const { repo, a, b, places } = twoOpeners();
    const w = path.join(places, "w");
    // A reserves, then makes the place, as stream open does.
    const held = a.reservePlace({ id: "sa", branch: "orchid/w", worktree: w }, { make: true });
    makePlace(repo, w, "orchid/w");
    // B, in another process, before A's ledger write: the same place and branch, or the same place
    // with another branch, or the same branch elsewhere.
    expect(() => b.reservePlace({ id: "sb", branch: "orchid/w", worktree: w })).toThrow(/being opened for stream sa/);
    expect(() => b.addStream({ id: "sb", branch: "orchid/w", worktree: w })).toThrow(/stream sa/);
    expect(() => b.addStream({ id: "sb", branch: "orchid/q", worktree: w })).toThrow(/stream sa's place/);
    expect(() => b.addStream({ id: "sb", branch: "refs/heads/Orchid/W" })).toThrow(/being opened for stream sa/);
    // ...and through the command: refused, nothing made, and A's place untouched.
    const cli = await orchid(repo, "stream", "open", "sb", "--branch", "orchid/w", "--worktree", "w");
    expect(cli.code).toBe(1);
    expect(cli.err).toMatch(/stream sa/);
    expect(existsSync(w)).toBe(true);
    // A's own write goes through, and uses its reservation up.
    a.addStream({ id: "sa", branch: "orchid/w", worktree: w });
    held.release();
    expect(existsSync(w)).toBe(true);
    expect(b.listStreams().map((s) => s.id)).toEqual(["sa"]);
    expect(b.settingsWithPrefix("stream.claim:")).toEqual([]);
    // B is still refused, now by A's stream.
    expect(() => b.addStream({ id: "sb", branch: "orchid/w", worktree: w })).toThrow(/stream sa's/);
  });

  it("B opened the place first: A's open is refused before it makes anything, and never removes B's place", async () => {
    const { repo, a, places } = twoOpeners();
    const w = path.join(places, "w");
    const opened = await orchid(repo, "stream", "open", "sb", "--branch", "orchid/w", "--worktree", "w");
    expect(opened.code, opened.err).toBe(0);
    expect(() => a.reservePlace({ id: "sa", branch: "orchid/w", worktree: w }, { make: false })).toThrow(/stream sb's/);
    const cli = await orchid(repo, "stream", "open", "sa", "--branch", "orchid/w", "--worktree", "w");
    expect(cli.code).toBe(1);
    expect(existsSync(w)).toBe(true);
    expect(git(w, "symbolic-ref", "--short", "HEAD")).toBe("orchid/w");
    expect(a.listStreams().map((s) => s.id)).toEqual(["sb"]);
  });

  it("only the reserving ledger may record its stream; a reservation whose process is gone, or over an hour old, no longer counts", () => {
    const { a, b, places } = twoOpeners();
    const w = path.join(places, "w");
    a.reservePlace({ id: "sa", worktree: w });
    expect(() => b.addStream({ id: "sa", worktree: w })).toThrow(/being opened by another orchid process/);
    const gone = JSON.stringify({ branch: "orchid/g", worktree: path.join(places, "g"), token: `999999999 ${hostname()} x`, at: Date.now() });
    const old = JSON.stringify({ branch: "orchid/o", worktree: path.join(places, "o"), token: `${process.pid} ${hostname()} y`, at: Date.now() - 2 * 60 * 60_000 });
    b.setSetting("stream.claim:gone", gone);
    b.setSetting("stream.claim:old", old);
    expect(b.branchHolder("x", "orchid/g")).toBeUndefined();
    expect(b.branchHolder("x", "orchid/o")).toBeUndefined();
    expect(b.branchHolder("x", "orchid/a")).toBeUndefined();
    b.addStream({ id: "g2", branch: "orchid/g", worktree: path.join(places, "g") });
  });

  it("a place git can't read refuses the claim", () => {
    const { a, places } = twoOpeners();
    const plain = path.join(places, "plain");
    mkdirSync(plain, { recursive: true });
    expect(readPlace(plain)).toMatchObject({ dir: plain, there: true, failed: expect.any(String) });
    expect(() => a.addStream({ id: "s", branch: "orchid/s", worktree: plain })).toThrow(/could not tell which branch/);
  });

  it.skipIf(process.platform === "win32")("a place whose HEAD is a FIFO hangs git, but never under the write lock: other writers go on (review of #372)", async () => {
    const { repo, b, places } = twoOpeners();
    const w = path.join(places, "w");
    makePlace(repo, w, "orchid/w");
    b.addStream({ id: "s2", branch: "orchid/w" });
    const gitHead = git(w, "rev-parse", "--git-path", "HEAD");
    const head = path.isAbsolute(gitHead) ? gitHead : path.join(w, gitHead);
    rmSync(head);
    execFileSync("mkfifo", [head]);
    // Another orchid process claims the place: its git read blocks on the FIFO.
    const db = projectPaths(repo, {}).db;
    const ledgerModule = path.join(SRC, "ledger", "ledger.ts");
    const child = spawn(process.execPath, ["--import", "tsx", "-e", `import(${JSON.stringify(ledgerModule)}).then(({ Ledger }) => { const l = new Ledger(${JSON.stringify(db)}); console.log("start"); l.updateStream("s2", { worktree: ${JSON.stringify(w)} }); console.log("done"); })`], { cwd: path.join(SRC, ".."), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    try {
      const deadline = Date.now() + 30_000;
      while (!out.includes("start") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(out).toContain("start");
      await new Promise((r) => setTimeout(r, 1_000));
      expect(child.exitCode).toBeNull(); // still hung on git
      // No write lock is held while it hangs: a write here goes straight through.
      const t0 = Date.now();
      b.setSetting("probe", "1");
      b.updateStream("s2", { owned_paths: ["web/**"] });
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(out).not.toContain("done");
    } finally {
      child.kill("SIGKILL");
      // Let any git still waiting on the FIFO read an end of file and exit.
      for (let i = 0; i < 20; i++) {
        try {
          closeSync(openSync(head, constants.O_WRONLY | constants.O_NONBLOCK));
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      rmSync(head, { force: true });
    }
  });

  it("a reservation dated ahead of now does not count", () => {
    const { b, places } = twoOpeners();
    b.setSetting("stream.claim:ahead", JSON.stringify({ branch: "orchid/f", worktree: path.join(places, "f"), token: `${process.pid} ${hostname()} z`, at: Date.now() + 24 * 60 * 60_000 }));
    expect(b.branchHolder("x", "orchid/f")).toBeUndefined();
  });

  it("a failed open removes its new place only while nothing else holds it", () => {
    const { a, places } = twoOpeners();
    const w = path.join(places, "w");
    legacyStream(a, { id: "old", worktree: w });
    expect(a.placeHolder("new", w)).toBe("old");
    expect(a.placeHolder("new", path.join(w, "sub"))).toBe("old");
    expect(a.placeHolder("old", w)).toBeUndefined();
    // The command's only removal of a place it made is behind that check.
    const app = readFileSync(path.join(SRC, "cli/app.ts"), "utf8");
    expect([...app.matchAll(/\bremoveFreshStreamWorktree\(/g)]).toHaveLength(1);
    expect(app).toMatch(/if \(madePlace && worktree && !p\.ledger\.placeHolder\(name, worktree\)\) removeFreshStreamWorktree\(/);
  });
});

/**
 * The place rule in both directions (#410): one place belongs to one stream, so a claim is refused
 * when its place is another live stream's, lies inside it, or holds it. One table of (claimed place,
 * other live place) pairs, run through every entry point that judges a claim: addStream, a revive
 * through updateStream, and the owner watch's put-back (restoreStreamStatus); placeHolder agrees.
 */
describe("the place rule judges both directions, at every entry point (#410)", () => {
  type Row = [what: string, claimed: (p: string) => string, other: (p: string) => string, taken: boolean];
  const j = (...parts: string[]) => (p: string) => path.join(p, ...parts);
  const rows: Row[] = [
    ["the same place", j("w"), j("w"), true],
    ["a place inside the other", j("w", "sub"), j("w"), true],
    ["a place holding the other", j("w"), j("w", "sub"), true],
    ["a place holding the other, two levels down", j("w"), j("w", "a", "b"), true],
    ["the same place, with a trailing separator", (p) => path.join(p, "w") + path.sep, j("w"), true],
    ["a place holding the other, with a trailing separator", (p) => path.join(p, "w") + path.sep, j("w", "sub"), true],
    ["a place holding the other, written with / separators", j("w"), (p) => `${p}/w/sub`, true],
    ["a place holding the other, spelled through ..", (p) => path.join(p, "x", "..", "w"), j("w", "sub"), true],
    ["a sibling", j("w"), j("v"), false],
    ["a name that starts the same (w and w2)", j("w"), j("w2"), false],
    ["a name that starts the same (w2 and w)", j("w2"), j("w"), false],
    ["a name that starts the same, one level down (w and w2/sub)", j("w"), j("w2", "sub"), false],
  ];

  /** A project, its places folder made on disk (so links to it resolve), and a link `link` to `<places>/w`. */
  function world() {
    const { a, repo, places } = twoOpeners();
    mkdirSync(path.join(places, "w", "sub"), { recursive: true });
    return { a, repo, places: realpathSync.native(places) };
  }

  // A link to a place, where the OS lets a test make one: the place it leads to is what counts.
  const linked = (() => {
    const { places } = world();
    try {
      symlinkSync(path.join(places, "w"), path.join(places, "link"), "dir");
      return true;
    } catch {
      return false;
    }
  })();
  const linkRows: Row[] = [
    ["a link to the other place", j("link"), j("w"), true],
    ["a place inside the other, through a link", j("link", "sub"), j("w"), true],
    ["a place holding the other, through a link", j("link"), j("w", "sub"), true],
    ["a place holding the other's link", j("w"), j("link", "sub"), true],
    // `link/..` is the link target's parent (`<places>/deep`), as the OS walks it, not `<places>`.
    ["a place spelled through link/.., holding the other", (p) => `${p}${path.sep}deeplink${path.sep}..${path.sep}x`, j("deep", "x", "sub"), true],
    ["a place spelled through link/.., inside the other", (p) => `${p}${path.sep}deeplink${path.sep}..${path.sep}x${path.sep}sub`, j("deep", "x"), true],
    ["a place spelled through link/.., not where the text says", (p) => `${p}${path.sep}deeplink${path.sep}..${path.sep}x`, j("x"), false],
  ];
  const withLink = (places: string) => {
    symlinkSync(path.join(places, "w"), path.join(places, "link"), "dir");
    // deeplink -> <places>/deep/inner, so deeplink/.. is <places>/deep.
    mkdirSync(path.join(places, "deep", "inner"), { recursive: true });
    symlinkSync(path.join(places, "deep", "inner"), path.join(places, "deeplink"), "dir");
  };

  // On a disk that ignores letter case (Windows, macOS), W is w.
  const folds = (() => {
    const { places } = world();
    return existsSync(path.join(places, "W"));
  })();
  const caseRows: Row[] = [
    ["the same place in another case", j("W"), j("w"), true],
    ["a place holding the other, in another case", j("W"), j("w", "sub"), true],
  ];

  const table = [...rows, ...(linked ? linkRows : []), ...(folds ? caseRows : [])];

  const setup = () => {
    const w = world();
    if (linked) withLink(w.places);
    return w;
  };

  for (const [what, claimed, other, taken] of table) {
    it(`add: ${what} is ${taken ? "refused" : "allowed"}`, () => {
      const { a, places } = setup();
      a.addStream({ id: "held", worktree: other(places) });
      const add = () => a.addStream({ id: "claim", worktree: claimed(places) });
      if (taken) expect(add).toThrow(/stream held's place/);
      else expect(add).not.toThrow();
      expect(a.placeHolder("claim", claimed(places))).toBe(taken ? "held" : undefined);
    });

    it(`revive (stream update --status open): ${what} is ${taken ? "refused" : "allowed"}`, () => {
      const { a, places } = setup();
      a.addStream({ id: "claim", worktree: claimed(places) });
      a.updateStream("claim", { status: "dropped" });
      a.addStream({ id: "held", worktree: other(places) });
      const revive = () => a.updateStream("claim", { status: "open" });
      if (taken) expect(revive).toThrow(/stream held's place/);
      else expect(revive).not.toThrow();
      expect(a.getStream("claim")!.status).toBe(taken ? "dropped" : "open");
    });

    it(`put-back (owner watch): ${what} is ${taken ? "refused" : "allowed"}`, () => {
      const { a, places } = setup();
      a.addStream({ id: "claim", worktree: claimed(places) });
      a.updateStream("claim", { status: "dropped" });
      a.addStream({ id: "held", worktree: other(places) });
      const { held } = a.restoreStreamStatus("claim", "open");
      if (taken) expect(held).toMatchObject({ by: "held", making: false, place: other(places) });
      else expect(held).toBeUndefined();
      expect(a.getStream("claim")!.status).toBe(taken ? "dropped" : "open");
    });
  }

  it("the issue's case: X dropped at w, Y claims w/sub, X may not come back", () => {
    const { a, places } = setup();
    const w = path.join(places, "w");
    a.addStream({ id: "x", worktree: w });
    a.updateStream("x", { status: "dropped" });
    a.addStream({ id: "y", worktree: path.join(w, "sub") });
    expect(() => a.updateStream("x", { status: "open" })).toThrow(
      `${w} holds stream y's place ${path.join(w, "sub")}; one place belongs to one stream. Finish or drop stream y first, or give this stream another place.`,
    );
    expect(a.restoreStreamStatus("x", "open").held).toEqual({ by: "y", making: false, place: path.join(w, "sub"), overlap: "contains", own: w });
    expect(a.getStream("x")!.status).toBe("dropped");
  });

  it("a place holding the orchestrator's place or the main checkout is refused too", () => {
    const { a, repo, places } = setup();
    expect(() => a.addStream({ id: "s1", worktree: places })).toThrow(/the orchestrator's place/);
    expect(() => a.addStream({ id: "s2", worktree: path.dirname(repo) })).toThrow(/the main checkout/);
  });
});

const SRC = path.join(__dirname, "..", "..", "src");
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

/**
 * SQL that writes the streams table: an insert, a replace or an update of it, in any case, with the
 * table name quoted or not and with or without the `main.` schema; or, in capitals (prose such as
 * "stream update ${id}" is not SQL), of a table named at run time. Scanned on joined() source, so
 * SQL split across concatenated strings is seen whole.
 */
const WRITE_VERB = String.raw`\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?)\s+`;
const STREAM_WRITE = new RegExp(WRITE_VERB + String.raw`(?:\\?["'\x60[]?main\\?["'\x60\]]?\s*\.\s*)?\\?["'\x60[]?streams\b`, "gi");
const DYNAMIC_WRITE = new RegExp(WRITE_VERB + String.raw`\$\{`, "g");
/** Every write of the streams table (or of a table named at run time) in already-joined `source`, in order. */
const streamWrites = (source: string) => [...source.matchAll(STREAM_WRITE), ...source.matchAll(DYNAMIC_WRITE)].sort((x, y) => x.index! - y.index!);

/** `source` with adjacent string literals joined (`"UPDATE " + "streams"` reads as `"UPDATE streams"`). */
const joined = (source: string) => source.replace(/(["'`])\s*\+\s*\1/g, "");

/** Where each method or function starts, and its name: any modifiers, async, generators, arrow properties. */
const METHOD_START =
  /^(?: {2}(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*\*?(?!(?:if|for|while|switch|catch|return|do|else|try)\b)(\w+)\s*(?:<[^>\n]*>)?\s*(?:=\s*(?:async\s*)?)?\(|(?:export\s+)?(?:async\s+)?function\s*\*?\s*(\w+)\s*(?:<[^>\n]*>)?\()/gm;

/** The rule's entries a stream write may ask: requireClaim throws its answer; the others return it. */
const RULE_CALL = /this\.(requireClaim|claimProblem|claimHolder)\(/g;

/**
 * Whether `body` asks the rule before `writeAt` and acts on the answer: requireClaim called (its
 * throw is the answer), or claimProblem/claimHolder whose result is tested, returned, or bound to a
 * name used again before the write. A call whose result is dropped, or that comes after the write, does not count.
 */
function asksRuleFirst(body: string, writeAt: number): boolean {
  const head = body.slice(0, writeAt);
  for (const c of head.matchAll(RULE_CALL)) {
    const prefix = head.slice(head.lastIndexOf("\n", c.index!) + 1, c.index!);
    if (/\bvoid\s*$/.test(prefix)) continue;
    if (c[1] === "requireClaim") return true;
    const bound = /\b(?:const|let|var)\s+(\w+)\s*=[^;]*$/.exec(prefix);
    if (bound) {
      const after = head.slice(c.index! + c[0].length).replace(/^[^;]*;/, "");
      if (new RegExp(`\\b${bound[1]}\\b`).test(after)) return true;
      continue;
    }
    // A statement of its own (`this.claimProblem(...)`, `if (claim) this.claimProblem(...)`) drops the answer.
    if (/^\s*(?:if\s*\([^()]*\)\s*)?$/.test(prefix)) continue;
    return true;
  }
  return false;
}

/**
 * Each write of the streams table in `source` that is not judged by the rule: the method holding it
 * must ask it first and act on the answer (asksRuleFirst). No write is exempt: a status alone
 * revives a merged or dropped stream (#374).
 */
function unjudgedStreamWrites(raw: string): string[] {
  const source = joined(raw);
  const out: string[] = [];
  for (const m of streamWrites(source)) {
    const line = source.slice(source.lastIndexOf("\n", m.index!) + 1, source.indexOf("\n", m.index!));
    const method = [...source.slice(0, m.index!).matchAll(METHOD_START)].at(-1);
    const start = method?.index ?? 0;
    if (!asksRuleFirst(source.slice(start, m.index!), m.index! - start)) out.push(`${method?.[1] ?? method?.[2] ?? "?"}: ${line.trim()}`);
  }
  return out;
}

/** `ledger` with `method` (source text) added just before the owner watch's put-backs end, after restoreStreamStatus. */
const withMethod = (ledger: string, method: string) => {
  const at = ledger.indexOf("  /** Put a question's answer fields back");
  expect(at).toBeGreaterThan(ledger.indexOf("  restoreStreamStatus("));
  return ledger.slice(0, at) + method + "\n\n" + ledger.slice(at);
};

describe("every write of a stream's branch or place goes through the rule (guards, #332)", () => {
  it("only the ledger writes the streams table, and each write there asks the rule first", () => {
    const writers = files(SRC).filter((f) => streamWrites(joined(readFileSync(f, "utf8"))).length > 0).map(rel);
    expect(writers).toEqual(["ledger/ledger.ts"]);
    const ledger = readFileSync(path.join(SRC, "ledger/ledger.ts"), "utf8");
    expect(unjudgedStreamWrites(ledger)).toEqual([]);
    expect(streamWrites(joined(ledger))).toHaveLength(3);
    // updateStream asks it whenever the branch or the place changes, or a dead stream revives.
    expect(ledger).toMatch(/if \(dead\(status\) \|\| !\("branch" in changes \|\| "worktree" in changes \|\| dead\(before\.status\)\)\) return undefined;/);
    expect(ledger).toMatch(/const claim = streamClaimOf\(before, patch\);\s*if \(claim\) this\.requireClaim\(claim, place\);/);
    // Mutation: the same file with the call taken out of updateStream is caught.
    const cut = ledger.replace(/if \(claim\) this\.requireClaim\(claim, place\);/, "");
    expect(cut).not.toBe(ledger);
    expect(unjudgedStreamWrites(cut)).toHaveLength(1);
    // The owner watch's put-back asks the holder half, in the same transaction as its write (#374).
    const ASK = "const held = claim ? this.claimHolder(claim) : undefined;";
    expect(ledger).toMatch(/const held = claim \? this\.claimHolder\(claim\) : undefined;\s*if \(held\) return[^\n]*\n\s*this\.db\.prepare\("UPDATE streams SET status = \? WHERE id = \?"\)/);
    const mutate = (from: string, to: string) => {
      const out = ledger.replace(from, to);
      expect(out).not.toBe(ledger);
      return out;
    };
    const putBack = [expect.stringMatching(/^restoreStreamStatus: .*UPDATE streams SET status = \? WHERE id = \?/)];
    // Mutation: a raw status write that can revive a stream, with no ask, is caught (no exemption for status alone).
    expect(unjudgedStreamWrites(mutate(ASK, "const held = undefined as HolderConflict | undefined;"))).toEqual(putBack);
    // Mutation: the ask's answer dropped (a statement of its own) is caught.
    expect(unjudgedStreamWrites(mutate(ASK, "if (claim) this.claimHolder(claim);\n      const held = undefined as HolderConflict | undefined;"))).toEqual(putBack);
    expect(unjudgedStreamWrites(mutate(ASK, "void this.claimHolder(claim!);\n      const held = undefined as HolderConflict | undefined;"))).toEqual(putBack);
    // Mutation: the answer bound but never looked at is caught.
    expect(unjudgedStreamWrites(mutate(ASK, "const asked = claim ? this.claimHolder(claim) : undefined;\n      const held = undefined as HolderConflict | undefined;"))).toEqual(putBack);
    // Mutation: the ask after the write is caught.
    expect(
      unjudgedStreamWrites(
        mutate(
          `${ASK}\n      if (held) return { held: { by: held.holder.id, making: held.holder.making === true, branch: held.branch, place: held.place, overlap: held.overlap, own: held.place ? (claim?.worktree ?? undefined) : undefined } };\n      this.db.prepare("UPDATE streams SET status = ? WHERE id = ?").run(status, id);`,
          `this.db.prepare("UPDATE streams SET status = ? WHERE id = ?").run(status, id);\n      ${ASK}\n      if (held) throw new Error("taken");`,
        ),
      ),
    ).toEqual(putBack);
    // Mutation: a new method that revives without asking is caught, however it is declared, after a
    // method that does ask (a finder that missed the declaration would credit that one's ask).
    const revive = (decl: string, sql = '"UPDATE streams SET status = ? WHERE id = ?"') => `  ${decl}(id: string) {\n    this.db.prepare(${sql}).run("open", id);\n  }`;
    for (const decl of ["reviveStream", "async reviveStream", "public reviveStream", "protected reviveStream", "private static reviveStream", "private async reviveStream", "static async reviveStream", "override reviveStream"]) {
      expect(unjudgedStreamWrites(withMethod(ledger, revive(decl))), decl).toEqual([expect.stringMatching(/^reviveStream: /)]);
    }
    expect(unjudgedStreamWrites(withMethod(ledger, "  private reviveStream = async (id: string) => {\n    this.db.prepare(\"UPDATE streams SET status = 'open' WHERE id = ?\").run(id);\n  };"))).toEqual([expect.stringMatching(/^reviveStream: /)]);
    // Mutation: the SQL in another case, quoted, with the main schema, or split across concatenated strings is still seen.
    for (const sql of [
      '"update streams set status = ? where id = ?"',
      '"Update Streams SET status = ? WHERE id = ?"',
      "'UPDATE \"streams\" SET status = ? WHERE id = ?'",
      '"UPDATE `streams` SET status = ? WHERE id = ?"',
      '"UPDATE main.streams SET status = ? WHERE id = ?"',
      "'UPDATE \"main\".\"streams\" SET status = ? WHERE id = ?'",
      '"UPDATE [streams] SET status = ? WHERE id = ?"',
      '"UPDATE OR REPLACE streams SET status = ? WHERE id = ?"',
      '"insert or replace into streams (id, status) values (?, ?)"',
      '"UPDATE " + "streams SET status = ? WHERE id = ?"',
      '"UPDATE "\n      + "main." +\n      "streams SET status = ? WHERE id = ?"',
    ]) {
      expect(unjudgedStreamWrites(withMethod(ledger, revive("reviveStream", sql))), sql).toEqual([expect.stringMatching(/^reviveStream: /)]);
    }
    // ...and no such write outside the ledger goes unseen: a file of its own with one is a writer.
    expect(streamWrites(joined('db.prepare("update " + "main.streams set status = 1")'))).toHaveLength(1);
    expect(streamWrites(joined("db.prepare(`UPDATE ${table} SET status = ?`)"))).toHaveLength(1);
    expect(streamWrites("`run orchid stream update ${id} --status open`")).toEqual([]);
    // A call inside a method, deeper than a method's own indent, is not taken for a method's start.
    expect([..."  ask(id: string) {\n    helper(id);\n    run(id);\n  }".matchAll(METHOD_START)].map((m) => m[1])).toEqual(["ask"]);
  });

  it("one comparison of places: placeOverlap, both directions, is the only implementation of the place rule (#410)", () => {
    // Defined once, in real-path.ts, next to the normaliser it uses.
    const defs = files(SRC).filter((f) => /\bfunction placeOverlap\(/.test(readFileSync(f, "utf8"))).map(rel);
    expect(defs).toEqual(["authority/real-path.ts"]);
    // The rule's files compare places only through it: no hand-made "is inside" (a prefix with a
    // separator), no one-way helper, no within() of their own.
    const RULE_FILES = ["ledger/stream-place.ts", "ledger/ledger.ts", "git/admin.ts", "authority/watch.ts"];
    const handMade = (source: string) =>
      [...source.matchAll(/\.startsWith\([^)\n]*(?:\bsep\b|["'\x60][\\/]{1,2}["'\x60])[^)\n]*\)|\bsamePlaceOrInside\b|\bwithin\(|\bsamePlace\(/g)].map((m) => m[0]);
    for (const f of RULE_FILES) expect(handMade(readFileSync(path.join(SRC, f), "utf8")), f).toEqual([]);
    const rule = readFileSync(path.join(SRC, "ledger/stream-place.ts"), "utf8");
    const holderHalf = rule.slice(rule.indexOf("export function holderConflict("), rule.indexOf("function placeProblem("));
    expect(holderHalf).toMatch(/placeOverlap\(wt, h\.worktree\)/);
    const admin = readFileSync(path.join(SRC, "git/admin.ts"), "utf8");
    expect(admin.slice(admin.indexOf("export function placeTaken("), admin.indexOf("export function streamPlaceName("))).toMatch(/placeOverlap\(dir, place\)/);
    // Ledger.placeHolder is the holder half, not a lookup of its own.
    expect(readFileSync(path.join(SRC, "ledger/ledger.ts"), "utf8")).toMatch(/placeHolder\(id: string, dir: string\): string \| undefined \{\s*return this\.claimHolder\(\{ id, worktree: dir \}\)\?\.holder\.id;/);
    // Mutation: a one-way check put back in the rule is caught, however it is spelled.
    for (const oneWay of ["d.startsWith(r + path.sep)", "d.startsWith(`${r}${sep}`)", 'd.startsWith(r + "/")', "within(wt, h.worktree)", "samePlaceOrInside(wt, h.worktree)"]) {
      expect(handMade(rule + `\nconst x = ${oneWay};\n`), oneWay).toHaveLength(1);
    }
  });

  it("no command judges a place's checked-out branch on its own: only the rule reads it, through gate-read, outside any write transaction", () => {
    const rule = readFileSync(path.join(SRC, "ledger/stream-place.ts"), "utf8");
    expect(rule).toMatch(/import \{ currentBranch \} from "\.\.\/git\/gate-read\.js";/);
    expect(rule).not.toMatch(/spawnGit|execGit|child_process|spawnSync|execFileSync/);
    // The judgement runs no process: only readPlace reads git, and it refuses under a write transaction.
    const judge = rule.slice(rule.indexOf("export function placeClaimProblem("));
    expect(judge).not.toMatch(/currentBranch\(|readPlace\(|existsSync\(/);
    expect(rule.slice(rule.indexOf("export function readPlace("), rule.indexOf("export function readPlace(") + 600)).toMatch(/if \(inWriteTransaction\(\)\) throw[^\n]*\n\s*const r = currentBranch\(dir\);/);
    // Nothing else asks git which branch a stream's place has.
    expect(files(SRC).filter((f) => /\bcheckedOutBranch\b/.test(readFileSync(f, "utf8"))).map(rel)).toEqual([]);
    const app = readFileSync(path.join(SRC, "cli/app.ts"), "utf8");
    // Open and update both go through the ledger's one entry to it, and open reads its place before its transaction.
    expect([...app.matchAll(/\.reservePlace\(|\.streamPlaceProblem\(/g)]).toHaveLength(2);
    expect(app).toMatch(/const place = worktree && opts\.branch \? readPlace\(worktree\) : undefined;\s*(\/\/[^\n]*\s*)*who\(\);\s*(\/\/[^\n]*\s*)*created = p\.ledger\.transaction\(/);
  });

  it("a place read is refused inside a ledger write transaction (registry guard)", () => {
    const { a, repo, places } = twoOpeners();
    const w = path.join(places, "w");
    // A place not there needs no git, so it is read anywhere.
    expect(a.transaction(() => readPlace(w))).toEqual({ dir: w, there: false });
    makePlace(repo, w, "orchid/w");
    expect(() => a.transaction(() => readPlace(w))).toThrow(/inside a ledger write transaction/);
    // ...so a claim needing one, written inside an outer transaction without it, is refused, not judged under the lock.
    expect(() => a.transaction(() => a.addStream({ id: "s", branch: "b", worktree: w }))).toThrow(/inside a ledger write transaction/);
    expect(readPlace(w)).toEqual({ dir: w, there: true, branch: "orchid/w" });
  });
});
