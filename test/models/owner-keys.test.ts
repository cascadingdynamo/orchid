import { writeFileSync } from "node:fs";
import { DEFAULT_OWNER_FILES } from "../../src/authority/owner-files.js";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { editProblem, protectedChange } from "../../src/authority/index.js";
import { addWorktree, tempRepo } from "../helpers.js";

/** The models an agent runs on are the owner's to choose (#256 review): a lower floor or a remapped tier spends less care, allowTop spends more usage. */
describe("only the owner changes the models config (#256)", () => {
  const before = { model: undefined as unknown, models: { floor: "strong", tiers: { strong: "opus" }, allowTop: false } };
  const changes: [string, Record<string, unknown>][] = [
    ["models.floor", { models: { ...before.models, floor: "small" } }],
    ["models.tiers.strong", { models: { ...before.models, tiers: { strong: "haiku" } } }],
    ["models.allowTop", { models: { ...before.models, allowTop: true } }],
    ["model", { model: "haiku", models: before.models }],
  ];

  it.each(changes)("a stream branch changing %s is held for the owner", (_key, after) => {
    expect(protectedChange("orchid.config.json", JSON.stringify({ models: before.models }), JSON.stringify(after), DEFAULT_OWNER_FILES)).toMatch(/models/);
  });

  it.each(changes)("a worker's edit of %s in its worktree is refused", (_key, after) => {
    const repo = tempRepo();
    const wt = addWorktree(repo, "wt-m");
    writeFileSync(path.join(wt, "orchid.config.json"), JSON.stringify({ models: before.models }));
    const problem = editProblem({ kind: "worker", tool: "Write", input: { file_path: path.join(wt, "orchid.config.json"), content: JSON.stringify(after) }, root: repo, worktree: wt });
    expect(problem).toMatch(/owner's/);
    expect(problem).toMatch(/model/);
  });

  it("other keys in the same file stay the agent's", () => {
    const b = JSON.stringify({ models: before.models });
    expect(protectedChange("orchid.config.json", b, JSON.stringify({ models: before.models, stallMinutes: 30 }), DEFAULT_OWNER_FILES)).toBeUndefined();
  });
});
