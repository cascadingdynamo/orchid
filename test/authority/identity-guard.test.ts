import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The guard for #317 class 5 (docs/decisions/2026-12-09-identity-from-orchids-records.md): who
 * calls is decided in one place, src/authority/actor.ts, from the socket's binding or the
 * supervisor's session record. No other src/ file reads an identity variable from an environment
 * (ORCHID_ACTOR, ORCHID_ROLE, ORCHID_SESSION_ID, ORCHID_AGENT_ID, ORCHID_TASK_ID or the session
 * key) or names ORCHID_ACTOR at all: each such read was once a way for an agent to say who it is.
 *
 * Writing them is fine (the supervisor sets a session's variables, the daemon builds an agent
 * command's), and so is taking them out of an environment by name in a list; those are not
 * `env.X` or `env["X"]` reads.
 */
const SRC = path.resolve(__dirname, "../../src");
const THE_ONE = path.join("authority", "actor.ts");

const IDENTITY = "ORCHID_(?:ACTOR|ROLE|SESSION_ID|AGENT_ID|TASK_ID|SESSION_KEY)";
const READS = [
  // env.ORCHID_ROLE, process.env.ORCHID_ACTOR, deps.env?.ORCHID_TASK_ID
  new RegExp(String.raw`\benv\??\.${IDENTITY}\b`),
  // env["ORCHID_ROLE"], env['ORCHID_ACTOR']
  new RegExp(String.raw`\benv\[\s*["'\x60]${IDENTITY}["'\x60]\s*\]`),
  // env[OWNER_LABEL_VAR], env[SESSION_KEY_VAR]
  /\benv\[\s*(?:OWNER_LABEL_VAR|SESSION_KEY_VAR)\s*\]/,
  // The owner's label variable by name, anywhere but actor.ts (which names it once, as OWNER_LABEL_VAR).
  /\bORCHID_ACTOR\b/,
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : full.endsWith(".ts") ? [full] : [];
  });
}

/** Every line of src/ outside actor.ts that reads an identity variable, as "file:line: text". */
export function identityReads(): string[] {
  const found: string[] = [];
  for (const file of files(SRC)) {
    const rel = path.relative(SRC, file);
    if (rel === THE_ONE) continue;
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (READS.some((re) => re.test(line))) found.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
  }
  return found;
}

describe("who calls is decided in one place (#317 class 5)", () => {
  it("no src/ file but src/authority/actor.ts reads an identity variable from an environment", () => {
    expect(identityReads()).toEqual([]);
  });

  it("the guard catches each way of reading one", () => {
    const hits = (line: string) => READS.some((re) => re.test(line));
    for (const line of [
      "const who = deps.env.ORCHID_ACTOR || 'owner';",
      "if (env.ORCHID_ROLE !== 'orchestrator') return;",
      "const s = process.env.ORCHID_SESSION_ID;",
      "const t = deps.env?.ORCHID_TASK_ID;",
      "const a = env['ORCHID_AGENT_ID'];",
      'const k = env["ORCHID_SESSION_KEY"];',
      "const l = env[OWNER_LABEL_VAR];",
    ]) {
      expect(hits(line), line).toBe(true);
    }
    // Writing a session's variables, or listing them to delete, is not a read.
    for (const line of ["    ORCHID_ROLE: id.role,", 'for (const k of ["ORCHID_ROLE", "ORCHID_SESSION_ID"]) delete env[k];', "[SESSION_KEY_VAR]: id.key,"]) {
      expect(hits(line), line).toBe(false);
    }
  });
});
