import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { artifactProblem } from "../../src/ledger/artifacts.js";
import { setTaskKind } from "../../src/ledger/spec.js";
import { streamNotesPath } from "../../src/streams/next.js";
import { addWorktree, tempRepo, testProject } from "../helpers.js";

/**
 * `orchid share` (#136): a spike's artifact goes to the spike's own thread with its note, a
 * revision to the same thread, an over-limit file is compressed or kept here with its path and
 * size (and a preview), a file with a credential is refused, and the stream notes keep the record.
 */

const CHANNELS = { inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" };
/**
 * 120 KB that gzip cannot shrink, the same bytes every run. Not randomBytes: the share check reads
 * content, and about 1 random file in 4,000 starts with a gzip or compress magic or has a block
 * with a valid tar checksum, so it was refused (#511).
 */
const BIN = Buffer.concat(Array.from({ length: 3750 }, (_, i) => createHash("sha256").update(`app.bin ${i}`).digest()));
const PAGE = '<!doctype html><html><body><h1>Two columns</h1><script>document.title = "ok";</script></body></html>\n';

/** Awaits a run and expects it to succeed; a failure shows the command's stderr. */
async function ok(run: Promise<{ code: number; err: string }>) {
  const r = await run;
  expect(r.code, r.err).toBe(0);
  return r;
}

async function setup() {
  const repo = tempRepo();
  const wt = addWorktree(repo, "wt-try");
  const project = testProject(repo);
  const ledger = project.ledger;
  ledger.addStream({ id: "try-ui", display_name: "Try the layout", worktree: wt });
  ledger.addTask({ id: "S1", title: "Try the layout", stream_id: "try-ui", status: "running" });
  setTaskKind(ledger, "S1", "spike");
  ledger.registerAgent({ role: "worker", id: "a7", task_id: "S1", stream_id: "try-ui", worktree_path: wt, session_id: "sub-7", status: "running" });
  const client = new FakeChatClient(CHANNELS, ["tasks"]);
  const bot = new ControlBot(client, { ownerId: "owner-1", project, pollMs: 0 });
  await bot.start();
  const run = async (env: Record<string, string>, ...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    let code: number;
    try {
      code = await runCli(argv, { cwd: wt, env, out: (t) => out.push(t), err: (t) => err.push(t) });
    } catch (e) {
      code = 1;
      err.push((e as Error).message);
    }
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const orchid = (...argv: string[]) => run({}, ...argv);
  /** The spike's own worker, working on S1. */
  const worker = (...argv: string[]) => run({ ORCHID_ROLE: "worker", ORCHID_TASK_ID: "S1" }, ...argv);
  const file = (rel: string, content: string | Buffer) => {
    const f = path.join(wt, rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, content);
    return f;
  };
  const thread = () => client.posts.find((p) => p.title === "Try the layout");
  const uploads = () => thread()?.uploads ?? [];
  const alerts = () => client.sent.filter((m) => m.channelId === CHANNELS.alerts).map((m) => m.content);
  const sync = async () => {
    await bot.sync();
    await bot.sync();
  };
  return { repo, wt, ledger, client, orchid, worker, file, thread, uploads, alerts, sync, notes: () => readFileSync(streamNotesPath(project.paths.dir, "try-ui"), "utf8") };
}

describe("orchid share", () => {
  it("posts an HTML prototype with its note to the spike's thread; a revision goes to the same thread; the notes keep the path", async () => {
    const t = await setup();
    t.file("proto/index.html", PAGE);
    const r = await t.orchid("share", "proto/index.html", "--task", "S1", "--note", "Try the two-column layout at 1280px; the save button is not wired.");
    expect(r.code, r.err).toBe(0);
    await t.sync();
    expect(t.uploads()).toHaveLength(1);
    expect(t.uploads()[0]!.files).toEqual(["index.html"]);
    expect(t.uploads()[0]!.content).toContain("a7 shared `index.html` for **Try the layout** (S1): Try the two-column layout at 1280px; the save button is not wired.");
    expect(t.notes()).toMatch(/artifact: \S+artifacts[\\/]1-index\.html — posted index\.html: Try the two-column layout/);
    // A revision lands in the same thread, marked as one.
    t.file("proto/index.html", PAGE.replace("Two columns", "Two columns, wider preview"));
    await ok(t.orchid("share", "proto/index.html", "--task", "S1", "--note", "Wider preview column."));
    await t.sync();
    expect(t.client.posts.filter((p) => p.title === "Try the layout")).toHaveLength(1);
    expect(t.uploads()).toHaveLength(2);
    expect(t.uploads()[1]!.content).toContain("shared `index.html` (revision 2)");
    expect(t.notes()).toContain("(revision 2)");
    expect(t.alerts()).toEqual([]);
  });

  it("refuses a file with a credential, a credential file, an HTML page with an external reference, and a task that is not a spike", async () => {
    const t = await setup();
    t.file("out/config.json", JSON.stringify({ token: "ghp_" + "Q7w8E9r0T1".repeat(4) }));
    const secret = await t.orchid("share", "out/config.json", "--task", "S1", "--note", "Config.");
    expect(secret.code, secret.err).not.toBe(0);
    expect(secret.err).toContain("contains what looks like a GitHub token");
    t.file(".env", "FAKE_ONLY=1\n");
    expect((await t.orchid("share", ".env", "--task", "S1", "--note", "Env.")).err).toContain("looks like it holds secrets");
    t.file("proto/cdn.html", '<script src="https://cdn.example.com/x.js"></script>');
    expect((await t.orchid("share", "proto/cdn.html", "--task", "S1", "--note", "CDN.")).err).toContain("is not self-contained");
    t.ledger.addTask({ id: "N1", title: "Normal", status: "running" });
    t.file("report.md", "# Report\n");
    expect((await t.orchid("share", "report.md", "--task", "N1", "--note", "Report.")).err).toContain("N1 is not a spike");
    await t.sync();
    expect(t.uploads()).toEqual([]);
    expect(t.ledger.eventsSince(0, "artifact.posted")).toEqual([]);
  });

  it("compresses a file over the server's upload limit once, and uses Discord's refusal when the server says nothing", async () => {
    const t = await setup();
    t.file("data/rows.csv", "a,b,c\n".repeat(20_000));
    t.client.uploadLimitBytes = 50_000;
    await ok(t.orchid("share", "data/rows.csv", "--task", "S1", "--note", "Rows from the trial run."));
    await t.sync();
    expect(t.uploads().at(-1)!.files).toEqual(["rows.csv.gz"]);
    expect(t.uploads().at(-1)!.content).toContain("Compressed to rows.csv.gz");
    // No limit reported: Discord's "too large" is the signal.
    t.client.uploadLimitBytes = undefined;
    t.client.rejectAboveBytes = 50_000;
    t.file("data/more.csv", "d,e,f\n".repeat(20_000));
    await ok(t.orchid("share", "data/more.csv", "--task", "S1", "--note", "More rows."));
    await t.sync();
    expect(t.uploads().at(-1)!.files).toEqual(["more.csv.gz"]);
    expect(t.alerts()).toEqual([]);
  });

  it("keeps a file that does not fit here: posts its path and size with the preview, and tells the owner once", async () => {
    const t = await setup();
    t.client.uploadLimitBytes = 40_000;
    expect(artifactProblem("app.bin", BIN)).toBeUndefined();
    t.file("build/app.bin", BIN);
    t.file("build/shot.txt", "A text preview of the main screen.\n");
    const r = await t.orchid("share", "build/app.bin", "--task", "S1", "--note", "The packaged build.", "--preview", "build/shot.txt");
    expect(r.code, r.err).toBe(0);
    await t.sync();
    const last = t.uploads().at(-1)!;
    expect(last.files).toEqual(["shot.txt"]);
    expect(last.content).toMatch(/`app\.bin` is too large to upload \(0\.1 MB; the limit here is 0\.0 MB\), so it stays on this machine: \S+artifacts[\\/]1-app\.bin/);
    expect(last.content).toContain("A smaller preview is attached.");
    expect(t.alerts()).toHaveLength(1);
    expect(t.alerts()[0]).toContain("Spike S1: `app.bin` is too large to upload");
    expect(t.notes()).toContain("posted app.bin");
  });

  it("posts for the caller's own task only: a worker on S1 cannot post as another task (#136 review)", async () => {
    const t = await setup();
    t.ledger.addTask({ id: "S2", title: "Another try", stream_id: "try-ui", status: "running" });
    setTaskKind(t.ledger, "S2", "spike");
    t.file("report.md", "# Findings\n");
    const other = await t.worker("share", "report.md", "--task", "S2", "--note", "x");
    expect(other.code, other.err).not.toBe(0);
    expect(other.err).toContain("you work on S1, so orchid share posts for S1 only, not S2");
    t.file("shot.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]));
    expect((await t.worker("image", "shot.png", "--task", "S2")).err).toContain("orchid image posts for S1 only");
    await ok(t.worker("share", "report.md", "--task", "S1", "--note", "Mine."));
    await ok(t.worker("share", "report.md", "--note", "Mine again."));
    // The owner may name any task.
    await ok(t.orchid("share", "report.md", "--task", "S2", "--note", "For S2."));
  });
});

