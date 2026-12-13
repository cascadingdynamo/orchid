import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
const kind = vi.hoisted(() => ({ value: "owner" as string }));
vi.mock("../../src/streams/pre-merge.js", async (orig) => ({ ...(await orig<object>()), preMergeHold: () => ({ kind: kind.value, text: `held (${kind.value})` }) }));
const { runCli } = await import("../../src/cli/app.js");
const { loadConfig } = await import("../../src/config.js");
const { landLocally, builtCommit } = await import("../../src/streams/local-land.js");
const { git, tempRepo, testEnv, testLedger } = await import("../helpers.js");

const orchid = async (cwd: string, argv: string[]) => {
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv({}), out: () => {}, err: (t: string) => err.push(t) });
  return { code, err: err.join("\n") };
};

describe("each pre-merge review hold of a local landing goes to who can clear it", () => {
  it("an inbox correction is the owner's; findings the stream's; the rest Orchid's", async () => {
    const repo = tempRepo();
    await orchid(repo, ["task", "add", "T1", "Build", "--status", "ready"]);
    expect((await orchid(repo, ["stream", "open", "web", "--task", "T1", "--branch", "feat/web", "--worktree", "web"])).code).toBe(0);
    const ledger = testLedger(path.join(repo, ".orchid", "orchid.db"));
    const place = ledger.getStream("web")!.worktree!;
    writeFileSync(path.join(place, "web.txt"), "web\n");
    git(place, "add", "-A");
    git(place, "-c", "user.name=w", "-c", "user.email=w@x", "commit", "-q", "-m", "page");
    ledger.updateTask("T1", { status: "verifying" });
    expect((await orchid(repo, ["task", "done", "T1", "--force"])).code).toBe(0);
    (await import("../../src/streams/bring-back.js")).bringBackStreams(ledger, repo, "main");
    const sha = builtCommit(ledger, repo, "web")!;
    const env = { ledger, root: repo, config: loadConfig(repo) };
    const who = (k: string) => ((kind.value = k), landLocally(env, "web", sha));
    expect(Object.fromEntries(["owner", "findings", "orchestrator", "review-pending", "setup"].map((k) => [k, (who(k) as { hold: { who: string } }).hold.who]))).toEqual({ owner: "owner", findings: "stream", orchestrator: "orchid", "review-pending": "orchid", setup: "orchid" });
  });
});
