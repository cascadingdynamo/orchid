import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Daemon } from "../../src/daemon.js";
const looked = vi.hoisted(() => ({ times: 0 }));
vi.mock("../../src/streams/task-review.js", async (orig) => {
  const real = await orig<typeof import("../../src/streams/task-review.js")>();
  return { ...real, reviewHold: (...a: Parameters<typeof real.reviewHold>) => (looked.times++, real.reviewHold(...a)) };
});
const { startDaemon } = await import("../../src/daemon.js");
const { FakeSessionRunner } = await import("../../src/supervisor/fake.js");
const { tempRepo, testLedger } = await import("../helpers.js");

let daemon: Daemon | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await daemon?.stop();
});

/** How often `n` looks of a daemon without Discord read a review, on a project with the finished stream web. */
async function terminal(config: object) {
  const root = tempRepo();
  writeFileSync(path.join(root, "orchid.config.json"), JSON.stringify(config));
  const ledger = testLedger(path.join(root, ".orchid", "orchid.db"));
  ledger.addStream({ id: "web", display_name: "web", lane: "feature", branch: "feat/web" });
  ledger.addTask({ id: "T1", title: "Page", status: "done", stream_id: "web" });
  const said: string[] = [];
  daemon = await startDaemon({ projects: [{ name: "proj", root }], runner: new FakeSessionRunner(), questionMs: 0, watchMs: 0, log: (l) => said.push(l) });
  await new Promise((r) => setTimeout(r, 100));
  const minute = Math.ceil(Date.now() / 60_000) * 60_000;
  vi.useFakeTimers({ toFake: ["Date"], now: minute });
  const looks = (n: number) => {
    const before = looked.times;
    for (let i = 0; i < n; i++) daemon!.tellOwner();
    return looked.times - before;
  };
  const register = () => ledger.registerAgent({ id: "w-rev", role: "worker", kind: "reviewer", task_id: "T1", stream_id: "web", status: "running", session_id: "s-rev" });
  return { said, minute, looks, register };
}

it("the terminal's look at a finished stream reads its review again only when something changed or a minute passed (#710)", async () => {
  const t = await terminal({});
  expect(t.looks(30)).toBe(1);
  t.register();
  expect(t.looks(30)).toBe(1);
  expect(t.said.filter((l) => l.includes("w-rev is reviewing T1"))).toHaveLength(1);
  vi.setSystemTime(t.minute + 61_000);
  expect(t.looks(30)).toBe(1);
});

it("it reads none where streams land through PRs (#710)", async () => {
  const t = await terminal({ merge: { requirePr: true } });
  t.register();
  expect(t.looks(30)).toBe(0);
  expect(t.said.join("\n")).not.toContain("w-rev is reviewing T1");
});
