import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { criticalWork } from "../../src/models/critical.js";
import { sessionModel } from "../../src/models/session.js";
import { git, tempDir, tempRepo, testProject } from "../helpers.js";

function project(models: unknown = {}) {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "orchid.config.json"), JSON.stringify({ models }));
  const p = testProject(repo);
  return { repo, project: p, ledger: p.ledger, config: () => loadConfig(repo) };
}

const MAP = { areas: [{ name: "authority", code: ["src/authority/**"], docs: [], review: "before-merge" }] };

describe("the orchestrator never starts below the floor (#256 review)", () => {
  it("counts orchestration as critical: it hosts reviews and merges, and its subagents inherit its model", () => {
    const { project: p, ledger, config } = project({ roles: { orchestrator: "small" } });
    expect(sessionModel(p, config(), { session: "o1", role: "orchestrator" }).model).toBe("opus");
    expect(ledger.getSession("o1")!.model_reason).toBe("owner override (orchestrator: small); raised to the floor for orchestration (it hosts reviews and merges) (strong)");
  });

  it("an owner's lower floor still holds for it, and a higher role tier stays", () => {
    const { project: p, config } = project({ roles: { orchestrator: "small" }, floor: "standard" });
    expect(sessionModel(p, config(), { session: "o1", role: "orchestrator" }).model).toBe("sonnet");
  });
});

describe("critical areas fail closed (#256 review)", () => {
  function withBranch(setupMap: (repo: string) => void) {
    const t = project();
    setupMap(t.repo);
    git(t.repo, "add", ".");
    git(t.repo, "commit", "-qm", "map");
    git(t.repo, "checkout", "-qb", "feat/s1");
    writeFileSync(path.join(t.repo, "a.txt"), "x\n");
    git(t.repo, "add", ".");
    git(t.repo, "commit", "-qm", "x");
    git(t.repo, "checkout", "-q", "main");
    t.ledger.addStream({ id: "s1", display_name: "S", status: "open", branch: "feat/s1" } as never);
    return { ...t, base: git(t.repo, "rev-parse", "main") };
  }
  // The base Orchid last verified with the forge: main as the map's commit left it (#294).
  const input = (t: ReturnType<typeof project> & { base?: string }, base: string | null = t.base ?? null) => ({ root: t.repo, orchidDir: t.project.paths.dir, config: t.config(), role: "implementer" as const, base: base ?? undefined, stream: t.ledger.getStream("s1") });
  const writeMap = (repo: string, text: string) => {
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    writeFileSync(path.join(repo, "docs/doc-map.json"), text);
  };

  it("a branch that exists, with no verified base to compare it with, is critical: areas unknown", () => {
    const t = withBranch((r) => writeMap(r, JSON.stringify(MAP)));
    expect(criticalWork(input(t, null))).toBe("critical areas unknown");
  });

  it("a verified base git can't read is critical: areas unknown", () => {
    const t = withBranch((r) => writeMap(r, JSON.stringify(MAP)));
    expect(criticalWork(input(t, "0".repeat(40)))).toBe("critical areas unknown");
  });

  it("the map at the verified base decides, never the working tree's (#294)", () => {
    const t = withBranch((r) => writeMap(r, JSON.stringify({ areas: [{ name: "all", code: ["**"], docs: [], review: "before-merge" }] })));
    expect(criticalWork(input(t))).toBe("all work");
    writeMap(t.repo, JSON.stringify({ areas: [] }));
    expect(criticalWork(input(t))).toBe("all work");
  });

  it("a branch with no merge-base with the base is critical: areas unknown", () => {
    const t = withBranch((r) => writeMap(r, JSON.stringify(MAP)));
    git(t.repo, "checkout", "-q", "--orphan", "lone");
    git(t.repo, "commit", "-qm", "lone", "--allow-empty");
    git(t.repo, "branch", "-q", "-f", "feat/s1", "lone");
    git(t.repo, "checkout", "-q", "main");
    expect(criticalWork(input(t))).toBe("critical areas unknown");
  });

  it("a doc map that does not parse is critical: areas unknown", () => {
    const t = withBranch((r) => writeMap(r, "{ not json"));
    expect(criticalWork(input(t))).toBe("critical areas unknown");
  });

  it("a doc map without a list of areas is critical: areas unknown", () => {
    const t = withBranch((r) => writeMap(r, JSON.stringify({ areas: "authority" })));
    expect(criticalWork(input(t))).toBe("critical areas unknown");
  });

  it("a branch that doesn't exist yet is not critical", () => {
    const t = project();
    writeMap(t.repo, JSON.stringify(MAP));
    t.ledger.addStream({ id: "s1", display_name: "S", status: "open", branch: "feat/not-yet" } as never);
    expect(criticalWork(input(t, git(t.repo, "rev-parse", "HEAD")))).toBeUndefined();
  });

  it("a root that isn't a git repository is critical, not a branch that doesn't exist yet: areas unknown", () => {
    const root = tempDir();
    writeMap(root, JSON.stringify(MAP));
    writeFileSync(path.join(root, "orchid.config.json"), JSON.stringify({ models: {} }));
    const stream = { id: "s1", display_name: "S", status: "open", branch: "feat/s1" } as never;
    expect(criticalWork({ root, orchidDir: path.join(root, ".orchid"), config: loadConfig(root), role: "implementer", base: "0".repeat(40), stream })).toBe("critical areas unknown");
  });

  it("a readable branch outside every critical area is not critical", () => {
    const t = withBranch((r) => writeMap(r, JSON.stringify(MAP)));
    expect(criticalWork(input(t))).toBeUndefined();
  });

  it("anything that throws counts as critical, so a session still starts", () => {
    const t = withBranch((r) => writeMap(r, JSON.stringify(MAP)));
    const bad = { ...input(t), task: { id: "T1", title: "x", status: "running", plan_path: 42 } as never, config: { ...t.config(), docs: null as never } };
    expect(criticalWork(bad)).toBe("critical areas unknown");
  });
});
