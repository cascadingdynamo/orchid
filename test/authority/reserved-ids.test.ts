import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { actor, isReservedTag, RESERVED_NAMES, RESERVED_TAG_PREFIXES, type AgentRow } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { healAfterFailure } from "../../src/streams/heal.js";
import { tempRepo, testLedger, testEnv } from "../helpers.js";

/** The caller as actor() names it from an environment alone (no socket binding). */
// Plain unit calls: Orchid has checked and no supervisor runs, unless the case says otherwise.
const actorEnv = (env: NodeJS.ProcessEnv, where?: Parameters<typeof actor>[1]) => actor({ env }, { supervised: () => false, ...where });

/**
 * Identities that carry authority (Orchid's own askers: "heal:T7", "approval:3", "supervisor")
 * come only from Orchid's own call sites (#317 class 5). No caller input reaches one: not
 * ORCHID_ACTOR, not a registered agent's id.
 */

const RESERVED = [...RESERVED_TAG_PREFIXES.map((p) => `${p}T7`), ...RESERVED_NAMES, "Owner", "owner (Discord)", "x:y"];

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const ledgerOf = (repo: string) => testLedger(path.join(repo, ".orchid", "orchid.db"));

describe("reserved identities come only from Orchid's call sites (#317)", () => {
  it("every reserved prefix and name is reserved, and a plain id is not", () => {
    for (const id of RESERVED) expect(isReservedTag(id), id).toBe(true);
    // Each tag Orchid asks the owner under is listed, the owner's pass on a finding's test included (#339 P2).
    expect(RESERVED_TAG_PREFIXES).toContain("finding-test:");
    for (const id of ["w1", "worker-3", "orch-1", "planner", "orchestrator", "worker"]) expect(isReservedTag(id), id).toBe(false);
  });

  it("GUARD: every name the CLI records the owner under is reserved, so no agent speaks as them (#710)", () => {
    const names = [...readFileSync(path.join(import.meta.dirname, "../../src/cli/app.ts"), "utf8").matchAll(/ownerLabel\("(\w+)"\)/g)].map((m) => m[1]!);
    expect(names).toContain("reviewer");
    for (const id of names) expect(isReservedTag(id), id).toBe(true);
  });

  it("actorEnv() never gives a non-owner a reserved id: it falls back to the role's plain default", () => {
    for (const id of RESERVED) {
      expect(actorEnv({ ORCHID_ROLE: "orchestrator", ORCHID_ACTOR: id }), id).toMatchObject({ kind: "orchestrator", id: "orchestrator" });
      expect(actorEnv({ ORCHID_ROLE: "worker", ORCHID_ACTOR: id }), id).toMatchObject({ kind: "worker", id: "worker" });
      // A ledger agent under a reserved id (written before the ledger refused one) names no one.
      const agents = (): AgentRow[] => [{ id, role: "worker", session_id: "s-tag", worktree_path: null }];
      const bySession = actorEnv({ ORCHID_ROLE: "worker", ORCHID_SESSION_ID: "s-tag" }, { agents });
      expect(bySession, id).toMatchObject({ kind: "worker", id: "worker" });
      expect(bySession.agent, id).toBeUndefined();
      expect(bySession.declined, id).toBe(id);
      // A legacy reserved row still matches its session (#318 item 1): the caller is that worker,
      // under the plain id, never the orchestrator its inherited role names.
      const inherited = actorEnv({ ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-tag", ORCHID_ACTOR: id }, { agents });
      expect(inherited, id).toMatchObject({ kind: "worker", id: "worker", declined: id });
    }
    // An agent's ORCHID_ACTOR is ignored, plain or not (#318 item 3); the owner's own label stands.
    expect(actorEnv({ ORCHID_ROLE: "orchestrator", ORCHID_ACTOR: "planner" }).id).toBe("orchestrator");
    expect(actorEnv({ ORCHID_ROLE: "worker", ORCHID_ACTOR: "w2" }).id).toBe("worker");
    expect(actorEnv({ ORCHID_ACTOR: "owner (Discord)" })).toMatchObject({ kind: "owner", id: "owner (Discord)" });
  });

  it("the ledger refuses to register an agent under a reserved id, for every caller", () => {
    const l = new Ledger(":memory:");
    for (const id of RESERVED) {
      expect(() => l.registerAgent({ role: "worker", id }), id).toThrow(/reserved for Orchid/);
      expect(() => l.registerAgent({ role: "orchestrator", id }), id).toThrow(/reserved for Orchid/);
    }
    expect(l.listAgents()).toHaveLength(0);
    // Orchid's own ids are plain.
    expect(isReservedTag(l.registerAgent({ role: "worker" }).id)).toBe(false);
    expect(isReservedTag(l.registerAgent({ role: "orchestrator" }).id)).toBe(false);
    l.close();
  });

  it("orchid agent register --id refuses a reserved id", async () => {
    const repo = tempRepo();
    ledgerOf(repo).close();
    for (const id of ["heal:T7", "approval:3", "supervisor", "owner"]) {
      const r = await orchid(repo, ["agent", "register", "--role", "worker", "--id", id, "--session", `sx-${id}`], { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch" });
      expect(r.code, id).toBe(1);
      expect(r.err, id).toMatch(/reserved for Orchid/);
    }
    expect(ledgerOf(repo).listAgents()).toHaveLength(0);
  });

  it("goal set as ORCHID_ACTOR=approval:abc does not rewrite Orchid's approval card (#295 review p1, 1)", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    const q = l.askQuestion({ agent_id: "approval:abc", subject: "approval:abc", text: "Allow `rm -rf build`?", options: ["Allow", "Deny"], recommend: "Deny", why: "x" });
    const before = l.getQuestion(q.id)!;
    l.close();
    const r = await orchid(repo, ["goal", "set", `question #${q.id}`, "--text", "hi"], { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch", ORCHID_ACTOR: "approval:abc" });
    expect(r.code, r.err).toBe(0);
    const after = ledgerOf(repo);
    expect(after.getQuestion(q.id)).toMatchObject({ text: before.text, kind: before.kind, options: before.options, action: before.action, agent_id: "approval:abc" });
    const asked = after.listQuestions().filter((x) => x.id !== q.id);
    expect(asked.map((x) => x.agent_id)).toEqual(["orchestrator"]);
  });

  it("purpose set as ORCHID_ACTOR=heal:T7 or supervisor does not rewrite the heal card (#295 review p1, 2)", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    l.addTask({ id: "T7", title: "Parse", status: "running" });
    for (const id of ["w1", "w2", "w3"]) l.registerAgent({ role: "worker", id, task_id: "T7", status: "failed" });
    const card = healAfterFailure(l, DEFAULT_CONFIG, l.getAgent("w3")!, "failed") as { questionId: number };
    const before = l.getQuestion(card.questionId)!;
    l.close();
    const orch = { ORCHID_ROLE: "orchestrator", ORCHID_SESSION_ID: "s-orch" };
    const a = await orchid(repo, ["purpose", "set", `Question #${card.questionId}: ship it`], { ...orch, ORCHID_ACTOR: "heal:T7" });
    expect(a.code, a.err).toBe(0);
    const b = await orchid(repo, ["purpose", "set", "Something new"], { ...orch, ORCHID_ACTOR: "supervisor" });
    expect(b.code, b.err).toBe(0);
    const after = ledgerOf(repo);
    expect(after.getQuestion(card.questionId)).toMatchObject({ text: before.text, kind: before.kind, options: before.options, action: before.action, agent_id: "heal:T7" });
    const asked = after.listQuestions().filter((x) => x.id !== card.questionId);
    expect(asked.length).toBeGreaterThan(0);
    for (const x of asked) expect(x.agent_id).toBe("orchestrator");
  });
});
