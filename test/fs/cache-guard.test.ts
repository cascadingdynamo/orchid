import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#324; #317 class 3, caches that answer after what they describe has changed): every
 * answer about files, git or config that Orchid keeps in memory goes through StampCache
 * (src/fs/stamp-cache.ts), which keeps it only while a stamp of every input is unchanged. This
 * fails on anything in src that looks like a long-lived cache and is not one:
 *
 * - a module-level `let`, or a module-level `const` holding an empty object or array literal, or a
 *   new Map, Set, WeakMap or WeakSet (a constant table, an UPPER_CASE name built with contents, is
 *   not a cache);
 * - a class field holding a new Map, Set, WeakMap or WeakSet (it lives as long as its object);
 * - at any depth (a closure too): a variable whose name says cache or memo holding a new
 *   container or an empty literal, or one made by calling a function whose name starts so.
 *
 * Each one that is not a cache is in ALLOWED below with why. An entry that no longer matches
 * anything fails too, so the list stays true.
 */
const SRC = path.join(__dirname, "..", "..", "src");

/** Why a thing that looks like a cache is not one, by kind. */
const CONSTANT = "a pure function of constants in the code: nothing on disk can change its answer";
const OWN_STATE = "this process's own state (what it did, started or was told), not an answer about files, git or config";
const FAKE = "a test fake's store, not used by Orchid itself";
const HANDLE = "open handles reused, not answers";
const ONE_CALL = "lives for one call (or one judged command's object), so nothing it describes can change while it is kept";

/** `<file under src> <name>` -> why it is not a cache that needs a stamp. */
const ALLOWED: Record<string, string> = {
  // Constant tables and lookups built from them.
  "authority/git-args.ts tables": `${CONSTANT}: each subcommand's option table, built from the tables above it once`,
  // This process's own records.
  "authority/applied.ts notes": `${OWN_STATE}: the daemon's own writes, the proof an owner answer came from it`,
  "authority/applied.ts rounds": OWN_STATE,
  "authority/protected-write.ts notes": `${OWN_STATE}: the exact text the daemon itself wrote, so its own writes are not taken for forged ones`,
  "git/scratch.ts pins": `${OWN_STATE}: the admin folder Orchid found for a worktree it made itself, for that call`,
  "db/ticks.ts running": OWN_STATE,
  "cli/main.ts closed": OWN_STATE,
  "cli/main.ts logFile": OWN_STATE,
  "cli/pipes.ts secured": `${OWN_STATE}: log files this process opened and set to 0o600 (made with that mode)`,
  "dashboard.ts running": OWN_STATE,
  "ledger/artifact-scan.ts queue": `${OWN_STATE}: the one-at-a-time queue of scans`,
  "ledger/artifact-scan.ts waiting": OWN_STATE,
  "dashboard-access.ts fails": `${OWN_STATE}: failed sign-ins, for the rate limit`,
  "dashboard-access.ts waits": OWN_STATE,
  "discord/agent-images.ts groups": OWN_STATE,
  "discord/acks.ts open": OWN_STATE,
  "discord/control.ts alertPosts": OWN_STATE,
  "discord/control.ts pendingInbox": OWN_STATE,
  "discord/control.ts runningActions": OWN_STATE,
  "discord/control.ts tickets": OWN_STATE,
  "discord/discordjs.ts webhooks": `${HANDLE}: webhooks this process made`,
  "authority/watch.ts granted": OWN_STATE,
  "authority/watch.ts stuck": OWN_STATE,
  "ledger/ledger.ts malformedPending": `${OWN_STATE}: malformed rows already reported once`,
  "ledger/ledger.ts malformedLogged": OWN_STATE,
  "supervisor/workers.ts running": OWN_STATE,
  "supervisor/workers.ts unwinding": OWN_STATE,
  "supervisor/supervisor.ts intentionalClose": OWN_STATE,
  "supervisor/supervisor.ts deniedKeys": OWN_STATE,
  "supervisor/supervisor.ts reminded": OWN_STATE,
  "supervisor/supervisor.ts activeSkills": OWN_STATE,
  "supervisor/supervisor.ts alerted": OWN_STATE,
  "supervisor/supervisor.ts spendSeen": OWN_STATE,
  "jobs/process-probe.ts darwinReading": `${OWN_STATE}: free memory read half a second ago (vm_stat), not a file or git answer`,
  // Handles.
  "streams/account.ts open": `${HANDLE}: one open account database per file, dropped when closed`,
  "db/sqlite.ts statements": `${HANDLE}: prepared statements of this connection`,
  // Kept for one call or one object.
  "git/agent-git.ts gitDirs": `${ONE_CALL}: the git folder per AgentGitWhere, made for one judged command`,
  "ledger/scan-budget.ts texts": `${ONE_CALL}: decoded text per buffer of one scan`,
  "docs/docs.ts anchorCache": `${ONE_CALL}: anchors per file within one docs check`,
  "maintenance/modularity.ts entryCache": `${ONE_CALL}: each area's entry files within one modularity check`,
  // Answers about something that cannot be stamped.
  "discord/projects.ts routes": "where a Discord channel sits, asked of Discord (nothing on disk to stamp): kept a minute, cleared on every claim; it decides which project answers, never what an agent may do",
  "dashboard.ts view": "the read-only dashboard's view (cachedEvery), built at most every few seconds for every viewer; feeds no decision",
  "dashboard.ts status": "the read-only dashboard's status (cachedEvery), as the view",
  // Fakes.
  "discord/fake.ts forums": FAKE,
  "discord/fake.ts info": FAKE,
  "discord/fake.ts reactionsOn": FAKE,
  "discord/fake.ts files": FAKE,
  "discord/fake.ts formChannels": FAKE,
  "discord/fake.ts apiErrors": FAKE,
  "github/issues.ts issues": FAKE,
  "github/issues.ts pulls": FAKE,
  "github/record.ts items": FAKE,
  "github/record.ts made": FAKE,
  "forge/pulls.ts protection": FAKE,
  "forge/pulls.ts conversation": FAKE,
  "forge/pulls.ts reviews": FAKE,
  // In files open pull requests are changing: a cache to move to StampCache there (follow-ups on #324).
  "git/daemon-git.ts ownerCache": "the owner's global git config per place; already checked against its own file stamp (fileStamp); moves to StampCache with #361, after #359",
  "git/daemon-git.ts carried": "Windows: the system git config settings carried into Orchid's git, read once per process; to stamp the system config file (follow-up on #324, after #359)",
};

/** Files whose caches are the helper itself. */
const SKIP = new Set(["fs/stamp-cache.ts"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

type Frame = "class" | "block" | "expr" | "tpl";

/**
 * `text` with comments, string and template text and regular expressions blanked (newlines kept),
 * and the brace frames open at the start of each line: what the rules below read.
 */
export function blank(text: string): { lines: string[]; frames: Frame[][] } {
  const out = [...text];
  const stack: Frame[] = [];
  const frames: Frame[][] = [[]];
  let since = "";
  const blankAt = (i: number) => {
    if (out[i] !== "\n") out[i] = " ";
  };
  const regexAllowed = (i: number) => {
    let j = i - 1;
    while (j >= 0 && /\s/.test(out[j]!)) j--;
    if (j < 0) return true;
    const c = out[j]!;
    if ("(,=:[!&|?{};+-*%<>~^".includes(c)) return true;
    const word = /([A-Za-z_$][\w$]*)$/.exec(out.slice(Math.max(0, j - 10), j + 1).join(""))?.[1];
    return !!word && ["return", "typeof", "case", "in", "of", "void", "yield", "await", "delete", "throw", "else", "do"].includes(word);
  };
  for (let i = 0; i < out.length; i++) {
    const c = out[i]!;
    if (c === "\n") frames.push([...stack]);
    if (stack.at(-1) === "tpl") {
      if (c === "\\") {
        blankAt(i);
        blankAt(++i);
      } else if (c === "`") stack.pop();
      else if (c === "$" && out[i + 1] === "{") {
        stack.push("expr");
        i++;
      } else blankAt(i);
      continue;
    }
    const next = out[i + 1];
    if (c === "/" && next === "/") {
      while (i < out.length && out[i] !== "\n") blankAt(i++);
      i--;
    } else if (c === "/" && next === "*") {
      blankAt(i++);
      blankAt(i++);
      while (i < out.length && !(out[i] === "*" && out[i + 1] === "/")) {
        if (out[i] === "\n") frames.push([...stack]);
        blankAt(i++);
      }
      blankAt(i++);
      blankAt(i);
    } else if (c === '"' || c === "'") {
      i++;
      while (i < out.length && out[i] !== c && out[i] !== "\n") {
        if (out[i] === "\\") blankAt(i++);
        blankAt(i++);
      }
    } else if (c === "`") stack.push("tpl");
    else if (c === "/" && regexAllowed(i)) {
      i++;
      let inClass = false;
      while (i < out.length && out[i] !== "\n" && (inClass || out[i] !== "/")) {
        if (out[i] === "\\") blankAt(i++);
        else if (out[i] === "[") inClass = true;
        else if (out[i] === "]") inClass = false;
        blankAt(i++);
      }
    } else if (c === "{") {
      stack.push(/\bclass\b/.test(since) && !/=>/.test(since) ? "class" : "block");
      since = "";
      continue;
    } else if (c === "}") {
      stack.pop();
      since = "";
      continue;
    } else if (c === ";") {
      since = "";
      continue;
    }
    since += out[i] ?? "";
  }
  return { lines: out.join("").split("\n"), frames };
}

const CONTAINER = /^new\s+(Map|Set|WeakMap|WeakSet)\b\s*(<.*?>)?\s*\(\s*(\S)?/;
const SAYS_CACHE = /cache|memo(?!ry)/i;
/** A call of a function that keeps what it makes: cachedEvery(...), memoize(...), x.cache(...). */
const MADE_BY_CACHE = /^(?:[\w$]+\.)*(?:cache|memo(?!ry))[\w$]*\s*(?:<[^(]*>)?\(/i;
const MODIFIERS = String.raw`(?:(?:private|protected|public|readonly|static|override|declare)\s+)*`;

/** The names in `text` that look like long-lived caches (see the comment at the top), with their lines. */
export function cacheLike(text: string): { name: string; line: string }[] {
  const { lines, frames } = blank(text);
  const found: { name: string; line: string }[] = [];
  const raw = text.split("\n");
  lines.forEach((l, n) => {
    const line = l.trim();
    const at = frames[n] ?? [];
    const add = (name: string) => found.push({ name, line: raw[n]!.trim() });
    if (at.length === 0) {
      const m = /^(?:export\s+)?(?:declare\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?(?:=\s*(.*))?$/.exec(line);
      if (m) {
        const [, kind, name, init = ""] = m;
        const box = CONTAINER.exec(init);
        if (kind !== "const") add(name!);
        // A constant table: an UPPER_CASE name built with contents (on this line or the next ones).
        else if (box && !(/^[A-Z][A-Z0-9_]*$/.test(name!) && box[3] !== ")")) add(name!);
        else if (/^(\{\s*\}|\[\s*\])\s*(as\s.*)?;?$/.test(init)) add(name!);
      }
    }
    if (at.at(-1) === "class") {
      const m = new RegExp(String.raw`^${MODIFIERS}#?([A-Za-z_$][\w$]*)[?!]?\s*(?::[^=]+)?=\s*(.*)$`).exec(line);
      if (m && CONTAINER.test(m[2]!)) add(m[1]!);
    }
    if (/new\s+StampCache\b/.test(line) || found.some((f) => f.line === raw[n]!.trim())) return;
    for (const m of line.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.*)$/g)) {
      const [, name, init] = m;
      const container = CONTAINER.test(init!) || /^new\s+Array\b/.test(init!) || /^(\{\s*\}|\[\s*\])/.test(init!);
      if ((SAYS_CACHE.test(name!) && container) || MADE_BY_CACHE.test(init!)) add(name!);
    }
  });
  return found;
}

describe("every long-lived cache in src is a StampCache (#324, #317 class 3)", () => {
  it("finds module-level, class-field, closure and object-literal caches, and skips constants, strings and comments", () => {
    const names = (t: string) => cacheLike(t).map((f) => f.name);
    expect(names(`const seen = new Map<string, number>();`)).toEqual(["seen"]);
    expect(names(`let last: string | undefined;`)).toEqual(["last"]);
    expect(names(`export const answers: Record<string, string> = {};`)).toEqual(["answers"]);
    expect(names(`class A {\n  private readonly hits = new Map();\n  run() {\n    const local = new Map();\n  }\n}`)).toEqual(["hits"]);
    expect(names(`function f() {\n  const memo = new Map();\n  return () => memo;\n}`)).toEqual(["memo"]);
    expect(names(`const tables = new Map<string, Table>();\nconst SKIP = new Set(["a", "b"]);\nconst T: ReadonlySet<string> = new Set(["x"]);`)).toEqual(["tables"]);
    expect(names(`const kept = new StampCache<string>("x");`)).toEqual([]);
    expect(names(`const re = /[{"'\`]/;\nconst s = "{ let x";\n// let y\n/* const z = new Map() */\nconst t = \`\${1}{\`;\nlet after = 1;`)).toEqual(["after"]);
    expect(names(`function g() {\n  const s = \`a \${{ x: 1 }.x} b\`;\n}\nlet top = 0;`)).toEqual(["top"]);
    expect(names(`function h() {\n  const view = cachedEvery(10, build);\n  const dir = agentCacheDir(root);\n  const memory = new Map();\n}`)).toEqual(["view"]);
    expect(names(`const BIG = new Set(\n  ["a"],\n);\nconst EMPTY = new Set();`)).toEqual(["EMPTY"]);
    expect(names(`class B {\n  private waits = new Set<() => void>();\n}`)).toEqual(["waits"]);
  });

  it("finds none in src that is not a StampCache or allowed with a reason", () => {
    const seen = new Set<string>();
    const offenders: string[] = [];
    for (const file of files(SRC)) {
      const rel = path.relative(SRC, file).split(path.sep).join("/");
      if (SKIP.has(rel)) continue;
      for (const { name, line } of cacheLike(readFileSync(file, "utf8"))) {
        const key = `${rel} ${name}`;
        if (ALLOWED[key]) seen.add(key);
        else offenders.push(`${key}: ${line}`);
      }
    }
    expect(offenders).toEqual([]);
    // An entry that matches nothing any more is dropped from the list.
    expect(Object.keys(ALLOWED).filter((k) => !seen.has(k))).toEqual([]);
  });
});
