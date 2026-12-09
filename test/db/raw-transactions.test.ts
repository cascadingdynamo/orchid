import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #379 (#317 class 5, a rule enforced in one path only): `Database.transaction` in src/db/sqlite.ts
 * is the one way to open a transaction, so every one counts toward inWriteTransaction. No other
 * module may write BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT or RELEASE as SQL. At run time `exec` and
 * `prepare` refuse a statement that leaves a transaction open; this guard also catches the balanced
 * forms (BEGIN ...; COMMIT in one exec) and a COMMIT or ROLLBACK that ends someone else's transaction.
 */

const SRC = path.resolve(import.meta.dirname, "../../src");

/** Files that may issue transaction statements, each with why. Each must still issue one. */
const ALLOWED: Record<string, string> = {
  "db/sqlite.ts": "Database.transaction is the counted entry point: it issues BEGIN, SAVEPOINT, RELEASE, COMMIT and ROLLBACK, and outsideTransaction rolls back a transaction it refuses.",
};

/** A placeholder for a template's `${...}`: what it holds is not known. */
const HOLE = "\u0000";

interface Literal {
  text: string;
  /** The code just before it ends in `.exec(`, `.prepare(` or `.run(`: it is SQL. */
  sql: boolean;
  line: number;
}

/**
 * The string literals of a TypeScript source, with each template's holes as HOLE. Comments are
 * skipped; a regex literal is skipped where one can start (after an operator or keyword), so a quote
 * inside one does not open a string.
 */
export function literals(src: string): Literal[] {
  const out: Literal[] = [];
  let i = 0;
  let code = ""; // code since the last literal, for the call context
  const lineAt = (at: number) => src.slice(0, at).split("\n").length;
  const sqlContext = () => /\.\s*(exec|prepare|run)\s*\(\s*$/.test(code);

  function template(start: number): void {
    // i is just past the opening backtick.
    let text = "";
    const sql = sqlContext();
    while (i < src.length && src[i] !== "`") {
      if (src[i] === "\\") {
        text += src[i + 1] ?? "";
        i += 2;
      } else if (src[i] === "$" && src[i + 1] === "{") {
        text += HOLE;
        i += 2;
        code = "";
        scan("}");
      } else text += src[i++];
    }
    i++;
    out.push({ text, sql, line: lineAt(start) });
    code = "";
  }

  function scan(until?: string): void {
    let depth = 0;
    while (i < src.length) {
      const c = src[i]!;
      if (until && c === until && depth === 0) {
        i++;
        return;
      }
      if (c === "{") depth++;
      else if (c === "}") depth--;
      if (c === "/" && src[i + 1] === "/") {
        while (i < src.length && src[i] !== "\n") i++;
      } else if (c === "/" && src[i + 1] === "*") {
        const end = src.indexOf("*/", i + 2);
        i = end < 0 ? src.length : end + 2;
      } else if (c === "/" && /(^|[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof|\bcase)\s*$/.test(code)) {
        // A regex literal: skip to its closing slash, past classes and escapes.
        i++;
        let inClass = false;
        while (i < src.length && src[i] !== "\n") {
          const r = src[i]!;
          if (r === "\\") i++;
          else if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) break;
          i++;
        }
        i++;
        code += "/re/";
      } else if (c === '"' || c === "'") {
        const start = i++;
        let text = "";
        while (i < src.length && src[i] !== c && src[i] !== "\n") {
          if (src[i] === "\\") {
            text += src[i + 1] ?? "";
            i += 2;
          } else text += src[i++];
        }
        i++;
        out.push({ text, sql: sqlContext(), line: lineAt(start) });
        code = "";
      } else if (c === "`") {
        const start = i++;
        template(start);
      } else {
        code += c;
        i++;
      }
    }
  }

  scan();
  return out;
}

const MODES = String.raw`(?:DEFERRED|IMMEDIATE|EXCLUSIVE|TRANSACTION|${HOLE})`;
/** Unmistakable anywhere, in any case: nothing but SQL reads like this. */
const STRONG = [
  new RegExp(String.raw`^BEGIN\s+${MODES}`, "i"),
  /^(?:COMMIT|END|ROLLBACK)\s+TRANSACTION\b/i,
  /^ROLLBACK\s+(?:TRANSACTION\s+)?TO\b/i,
  /^RELEASE\s+SAVEPOINT\b/i,
  new RegExp(String.raw`^SAVEPOINT\s+(?:[A-Za-z_]\w*|${HOLE})\s*$`, "i"),
];
/** A bare keyword: SQL in a call to exec, prepare or run in any case; elsewhere only as SQL is written, in capitals. */
const WEAK = /^(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/;
const WEAK_ANY_CASE = new RegExp(WEAK.source, "i");

/** The statements of a SQL text, with trigger bodies (BEGIN ...; END) taken out first. */
function statements(text: string): string[] {
  return text
    .replace(/CREATE\s+(?:TEMP\w*\s+)?TRIGGER[\s\S]*?\bEND\b/gi, "")
    .split(";")
    .map((s) => s.trim());
}

/** The transaction statements in one source text: line and the statement. */
export function rawTransactions(src: string): { line: number; statement: string }[] {
  const found: { line: number; statement: string }[] = [];
  for (const lit of literals(src)) {
    for (const st of statements(lit.text)) {
      const hit = STRONG.some((r) => r.test(st)) || (lit.sql ? WEAK_ANY_CASE.test(st) : WEAK.test(st));
      if (hit) found.push({ line: lit.line, statement: st.replaceAll(HOLE, "${...}") });
    }
  }
  return found;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => path.relative(SRC, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .sort();
}

describe("#379: no module but src/db/sqlite.ts issues a raw transaction statement", () => {
  it("finds none in src/ outside the allowlist, and each allowlisted file still needs its place", () => {
    const files = sources(SRC);
    expect(files.length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const f of files) {
      const hits = rawTransactions(readFileSync(path.join(SRC, f), "utf8"));
      if (f in ALLOWED) expect(hits.length, `${f} is allowlisted but issues no transaction statement: drop it from ALLOWED`).toBeGreaterThan(0);
      else for (const h of hits) offenders.push(`src/${f}:${h.line}: ${h.statement}`);
    }
    expect(offenders, "Open transactions with db.transaction(fn)() (src/db/sqlite.ts), so inWriteTransaction counts them").toEqual([]);
  });

  it("sees the entry point's own statements, so a broken scanner cannot pass the guard", () => {
    const hits = rawTransactions(readFileSync(path.join(SRC, "db/sqlite.ts"), "utf8")).map((h) => h.statement.split(/\s/)[0]!.toUpperCase());
    for (const kw of ["BEGIN", "SAVEPOINT", "RELEASE", "COMMIT", "ROLLBACK"]) expect(hits).toContain(kw);
  });

  it("catches the forms a raw transaction takes (mutation cases)", () => {
    const bad = [
      'db.exec("BEGIN IMMEDIATE");',
      'db.exec("begin immediate");',
      'db.exec("  BEGIN   \\n  DEFERRED  ");',
      "db.exec('BEGIN');",
      'this.db.exec("COMMIT");',
      'db.exec("rollback");',
      'db.exec("end");',
      "db.exec(`BEGIN ${mode}`);",
      "db.exec(`begin ${mode.toUpperCase()}`);",
      "db.exec(`SAVEPOINT ${name}`);",
      "db.exec(`release ${name}`);",
      'db.prepare("BEGIN EXCLUSIVE").run();',
      'db.prepare("commit").run();',
      'db.raw.exec("ROLLBACK TO sp1");',
      'db.exec("INSERT INTO t VALUES (1); BEGIN; INSERT INTO t VALUES (2); COMMIT");',
      'const sql = "BEGIN IMMEDIATE"; db.exec(sql);',
      "const sql = `BEGIN TRANSACTION`;",
      'const go = "COMMIT";',
      "const sp = `ROLLBACK TO ${name}`;",
      "db . exec ( 'begin transaction' )",
      'run("x"); const re = /"/; db.exec("BEGIN");',
    ];
    for (const src of bad) expect(rawTransactions(src), src).not.toEqual([]);
  });

  it("leaves alone the words that are not SQL", () => {
    const good = [
      '// BEGIN IMMEDIATE in a comment\nconst x = 1;',
      "/* db.exec('BEGIN') */",
      'git(dir, ["commit", "-q", "-m", msg]);',
      'req.on("end", () => {});',
      "const line = `Release ${p.tag} is waiting`;",
      'log.push("rollback: git reset --keep");',
      'logEvent("release.released", {});',
      'const t = "Commit, then run the tests";',
      'db.exec("CREATE TRIGGER tr AFTER INSERT ON t BEGIN INSERT INTO u VALUES (1); END; INSERT INTO t VALUES (2)");',
      'db.prepare("SELECT begin, end FROM ranges").all();',
      "const re = /\"BEGIN\"/; const s = 'ok';",
    ];
    for (const src of good) expect(rawTransactions(src), src).toEqual([]);
  });
});
