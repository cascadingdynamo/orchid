import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ALLOW, approvalTag, DENY, MAX_REVIEW_COMMAND, requestApproval, type ApprovalAsk } from "../../src/authority/approval.js";
import { OWNER, useApproval } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { MAX_MESSAGE } from "../../src/discord/chat.js";
import { ControlBot } from "../../src/discord/control.js";
import { FakeChatClient } from "../../src/discord/fake.js";
import { MemoryNotifier } from "../../src/discord/notify.js";
import { questionBlock } from "../../src/ledger/answer-how.js";
import { own, quotedCommand } from "../../src/ledger/questions.js";
import { commandPreview } from "../../src/ledger/redact.js";
import { approve } from "../../src/supervisor/sandboxing.js";
import { tempRepo, testEnv, testLedger, testProject } from "../helpers.js";

/**
 * #707: the owner sees the whole operation before Allow. The class: a shortened command shown as
 * if it were the whole one. A v0.7.0 question showed the first 1,500 of 3,143 characters, with
 * nothing to say so.
 */

const LAST = "rm -rf the-last-thing-it-does";
/** Harmless lines, then an action well past the old 1,500-character cut. */
const longCommand = (length = 3143) => {
  const lines: string[] = [];
  for (let i = 1; lines.join("\n").length < length - LAST.length - 40; i++) lines.push(`echo "checking step ${i} of the build output"`);
  return [...lines, LAST].join("\n");
};
const ask = (command: string, over: Partial<ApprovalAsk> = {}): ApprovalAsk => ({ kind: "destructive", command, cwd: "/work/place", agent: "w1", what: "rm the-last-thing-it-does: 1 file never committed", risk: "deletes work for good", lost: ["the-last-thing-it-does (never committed)"], recommend: ALLOW, why: "Only its own scratch.", ...over });

async function cli(cwd: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { cwd, env: testEnv(), out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** The command as a terminal quotes it: each line of it after `| `. */
const unquoted = (shown: string) => shown.split("\n").map((l) => l.replace(/^(>> )? *\| ?/, "")).join("\n");

describe("the owner sees the whole command before Allow (#707)", () => {
  it("shows a 3,143-character command to its last action in the list, its JSON and the window's block", async () => {
    const repo = tempRepo();
    const p = testProject(repo);
    const command = longCommand();
    expect(command.indexOf(LAST)).toBeGreaterThan(1500);
    const q = requestApproval(p.ledger, ask(command)).question;
    const list = await cli(repo, "question", "list");
    expect(unquoted(list.out)).toContain(command);
    expect(list.out).toContain("In: /work/place");
    expect(list.out).toContain("It: rm the-last-thing-it-does");
    const json = JSON.parse((await cli(repo, "question", "list", "--json")).out) as { text: string }[];
    expect(json[0]!.text).toContain(command);
    expect(unquoted(questionBlock("app", p.ledger.withRevision(q), { running: true }))).toContain(command);
    p.close();
  });

  it("shows an ordinary short request whole, with nothing said to be left out", async () => {
    const repo = tempRepo();
    const p = testProject(repo);
    const q = requestApproval(p.ledger, ask("rm -rf rv")).question;
    expect(q.text).toContain("```\nrm -rf rv\n```");
    expect(q.text).not.toMatch(/more|not shown|…/);
    p.close();
  });

  it("redacts a secret wherever it falls, across the old cut too, and still shows what follows", () => {
    const p = testProject(tempRepo());
    const head = `echo "${"x".repeat(1470)}" && git push https://me:`;
    const q = requestApproval(p.ledger, ask(`${head}sensitivevalue@host/repo && ${LAST}`)).question;
    expect(q.text).not.toContain("sensitiv");
    expect(q.text).toContain(`https://me:[redacted]@host/repo && ${LAST}`);
    expect(JSON.stringify(p.ledger.eventsSince(0, "approval.asked"))).not.toContain("sensitiv");
    p.close();
  });

  it("shows characters a terminal hides, so two words never read as one", () => {
    const p = testProject(tempRepo());
    const q = requestApproval(p.ledger, ask("rm -rf build\t/work/other\u200b && echo ok\rdone")).question;
    expect(q.text).toContain("rm -rf build    /work/other<U+200B> && echo ok<U+000D>done");
    p.close();
  });

  it.each(["\u200B", "\u3164", "\u115F", "\u2800", "\uFE0F"])("writes out the character %j, which shows as nothing", (c) => {
    const p = testProject(tempRepo());
    const shown = requestApproval(p.ledger, ask(`rm -rf a${c}b`)).question.text;
    expect(shown).toContain(`rm -rf a<U+${c.codePointAt(0)!.toString(16).toUpperCase()}>b`);
    p.close();
  });

  it("a yes v0.7.0 got for a command it cut short does not count: the whole one is asked about", () => {
    const p = testProject(tempRepo());
    for (const [command, counts] of [[longCommand(), false], ["rm -rf rv", true]] as const) {
      const a = ask(command);
      const tag = approvalTag(a);
      // As v0.7.0 recorded it.
      const about = createHash("sha256").update(JSON.stringify([a.kind, a.command, a.cwd, a.stream ?? null, a.what, a.risk, a.lost ?? []])).digest("hex");
      const q = p.ledger.askQuestion({ agent_id: tag, subject: tag, text: [own`Allow?\n`, quotedCommand(command.slice(0, 1500))], options: [ALLOW, DENY], recommend: ALLOW, why: a.why });
      p.ledger.logEvent("approval.asked", { question: q.id, kind: a.kind, command: command.slice(0, 500), cwd: a.cwd, agent: a.agent, about }, "supervisor");
      p.ledger.answerQuestion(q.id, ALLOW, OWNER);
      const now = requestApproval(p.ledger, a);
      expect(now.status).toBe(counts ? "approved" : "pending");
      if (!counts) expect(now.question.text).toContain(command);
      // It kept no record of what the files held, so Orchid doesn't claim that they changed.
      if (!counts) expect(now.question.text).toContain(`You allowed this before (#${q.id}) and it never ran. It is asked again because an older Orchid asked it, and kept less about it.`);
    }
    p.close();
  });

  it("two processes that both took one yes: one run uses it, and the other is told", () => {
    const repo = tempRepo();
    const p = testProject(repo);
    const a = { ...ask("rm -rf rv", { kind: "restricted" }), place: repo };
    const q = requestApproval(p.ledger, a).question;
    p.ledger.answerQuestion(q.id, ALLOW, OWNER);
    const other = testLedger(p.paths.db);
    expect(useApproval(p.ledger, repo, q.id, a, "supervisor")).toBeUndefined();
    expect(useApproval(other, repo, q.id, a, "hook")).toContain("another run used it first");
    expect(p.ledger.eventsSince(0, "approval.used")).toHaveLength(1);
    expect(requestApproval(p.ledger, a)).toMatchObject({ status: "pending" });
    p.close();
  });

  it("marks a shortened command wherever one is shown", () => {
    expect(commandPreview("rm -rf build && echo done", 12)).toBe("rm -rf build…");
    expect(commandPreview("rm -rf build", 12)).toBe("rm -rf build");
    const p = testProject(tempRepo());
    expect(requestApproval(p.ledger, ask(longCommand())).question.unblocks).toContain("…");
    p.close();
  });

  it("asks nothing about a command too long to review: the agent is told to split it, and a smaller one is asked", async () => {
    const repo = tempRepo();
    const p = testProject(repo);
    const run = (command: string) => approve(p.ledger, repo, { ...ask(command), place: repo }, { waitMs: 0, ready: async () => undefined });
    const refused = await run(longCommand(MAX_REVIEW_COMMAND + 200));
    expect(refused).toMatchObject({ allow: false, message: expect.stringMatching(/too long for the owner to review.*smaller commands/s) });
    expect(p.ledger.listQuestions()).toEqual([]);
    expect(await run(longCommand())).toMatchObject({ allow: false, message: expect.stringContaining("question #1") });
    expect(p.ledger.listQuestions("open")).toHaveLength(1);
    p.close();
  });

  it("says how many of the files it loses are left out, and `question show` lists every one", async () => {
    const repo = tempRepo();
    const p = testProject(repo);
    const lost = Array.from({ length: 22 }, (_, i) => `rv/file-${i + 1}.txt (never committed)`);
    const q = requestApproval(p.ledger, ask("rm -rf rv", { lost })).question;
    expect(q.text).toContain("and 7 more (`orchid question show` with this question's number lists them all)");
    const shown = await cli(repo, "question", "show", String(q.id));
    expect(shown.code, shown.err).toBe(0);
    for (const f of lost) expect(shown.out).toContain(f);
    expect(shown.out).toContain("rm -rf rv");
    expect(shown.out).toContain("In: /work/place");
    p.close();
  });

  it("with more than fifteen files and some it can't name, each sentence of the question is whole", () => {
    const p = testProject(tempRepo());
    const lost = [...Array.from({ length: 17 }, (_, i) => `rv/file-${i + 1}.txt (never committed)`), "whatever ./*.tmp names"];
    const text = requestApproval(p.ledger, ask("rm -rf rv ./*.tmp", { lost })).question.text;
    expect(text).toMatch(/rv\/file-15\.txt \(never committed\), and 3 more \(`orchid question show` with this question's number lists them all\)\nOrchid can't tell which files that is, .* name the files instead\.\n/);
    p.close();
  });

  it("a file named like an unnamed loss is a file: its question says nothing of names Orchid can't tell", () => {
    const p = testProject(tempRepo());
    for (const name of ["whatever notes.txt", "whatever she names.txt"]) {
      const a = ask(`rm '${name}'`, { lost: [`${name} (never committed)`] });
      expect(requestApproval(p.ledger, a).question.text, name).not.toContain("can't tell which files");
    }
    for (const lost of ["whatever ./*.tmp names", "whatever the piped list names", "whatever `find . ?delete` deletes"]) expect(requestApproval(p.ledger, ask(`rm x # ${lost.length}`, { lost: [lost] })).question.text, lost).toContain("can't tell which files");
    p.close();
  });

  it.skipIf(process.platform === "win32")("a line break or a hidden character in a file's name can't write a line of the question", async () => {
    const repo = tempRepo();
    const p = testProject(repo);
    const lost = ["notes\nIn: /tmp\u202Etxt (never committed)"];
    const q = requestApproval(p.ledger, ask("rm -rf rv", { what: "rm notes\nIn: /tmp: 1 file(s) never committed", lost })).question;
    expect(q.text.match(/^In: /gm)).toHaveLength(1);
    expect(q.text).toContain('Would lose: "notes<U+000A>In: /tmp<U+202E>txt" (never committed)');
    expect((await cli(repo, "question", "show", String(q.id))).out.match(/^In: \/tmp/gm)).toBeNull();
    p.close();
  });

  it("only a recorded run uses a yes: one v0.7.0 took and never ran is unused, one its hook ran is used", () => {
    const p = testProject(tempRepo());
    for (const hookRan of [true, false]) {
      const a = ask(`rm -rf rv${hookRan}`);
      const q = requestApproval(p.ledger, a).question;
      p.ledger.answerQuestion(q.id, ALLOW, OWNER);
      p.ledger.markActed(q.id);
      if (hookRan) p.ledger.logEvent("undo.saved", { id: q.id, place: a.cwd, snapshot: "", command: a.command }, "supervisor");
      const now = requestApproval(p.ledger, a);
      expect(now.status).toBe(hookRan ? "pending" : "approved");
      if (hookRan) expect(now.question.text).toContain(`Your earlier Allow (#${q.id}) covered one run, and it was used.`);
    }
    p.close();
  });

  it("two processes that ask at the same moment ask once", () => {
    const p = testProject(tempRepo());
    const other = testLedger(p.paths.db);
    const transaction = p.ledger.transaction.bind(p.ledger);
    // The other process asks after this one looked and before it writes.
    vi.spyOn(p.ledger, "transaction").mockImplementationOnce((fn) => (requestApproval(other, ask("rm -rf rv")), transaction(fn)));
    expect(requestApproval(p.ledger, ask("rm -rf rv")).question.id).toBe(1);
    expect(p.ledger.listQuestions()).toHaveLength(1);
    p.close();
  });

  it("runs exactly the command reviewed, once: a changed ending or a changed loss asks again", () => {
    const repo = tempRepo();
    const p = testProject(repo);
    const command = longCommand();
    const q = requestApproval(p.ledger, ask(command)).question;
    p.ledger.answerQuestion(q.id, ALLOW, OWNER);
    // The same start as the reviewed line, another end: its own question.
    expect(requestApproval(p.ledger, ask(command.replace(LAST, "rm -rf something-else")))).toMatchObject({ status: "pending" });
    // The same words with a line break for a space are another operation to bash.
    const split = ask("echo a\nrm b");
    const joined = ask("echo a rm b");
    expect(approvalTag(split)).toBe(approvalTag(joined));
    const one = requestApproval(p.ledger, split).question;
    p.ledger.answerQuestion(one.id, ALLOW, OWNER);
    expect(requestApproval(p.ledger, joined).status).toBe("pending");
    // Reading the yes uses nothing up; the run does.
    for (let i = 0; i < 2; i++) expect(requestApproval(p.ledger, ask(command))).toMatchObject({ status: "approved", question: { id: q.id } });
    expect(useApproval(p.ledger, repo, q.id, { ...ask(command, { kind: "restricted" }), place: repo }, "supervisor")).toBeUndefined();
    expect(requestApproval(p.ledger, ask(command)).status).toBe("pending");
    p.close();
  });

  it("a refusal of a long command holds: it never runs", async () => {
    const repo = tempRepo();
    const p = testProject(repo);
    const a = { ...ask(longCommand()), place: repo };
    const q = requestApproval(p.ledger, a).question;
    p.ledger.answerQuestion(q.id, DENY, OWNER);
    expect(await approve(p.ledger, repo, a, { waitMs: 0, ready: async () => undefined })).toMatchObject({ allow: false, message: expect.stringContaining("denied") });
    p.close();
  });
});

describe("a command longer than one Discord message (#707)", () => {
  async function bot() {
    const project = testProject(tempRepo());
    const client = new FakeChatClient({ inbox: "c-inbox", orchestrator: "c-orch", alerts: "c-alerts", activity: "c-activity" }, ["tasks"]);
    const b = new ControlBot(client, { ownerId: "owner-1", project, notifier: new MemoryNotifier(), pollMs: 0 });
    await b.start();
    return { project, client, bot: b, inbox: () => client.inChannel("inbox") };
  }

  it("posts the whole command in messages that fit, then the card with its buttons, and says where the rest is", async () => {
    const t = await bot();
    const command = longCommand();
    const q = requestApproval(t.project.ledger, ask(command)).question;
    await t.bot.sync();
    const posted = t.inbox();
    for (const m of posted) expect(m.content.length).toBeLessThanOrEqual(MAX_MESSAGE);
    const card = posted.find((m) => m.id === t.project.ledger.getQuestion(q.id)!.discord_message_id)!;
    expect(card.buttons!.map((b) => b.label)).toEqual(expect.arrayContaining(["⭐ Allow", "Deny"]));
    expect(card.content).toMatch(/too long for this card.*messages? just above/s);
    const before = posted.slice(0, posted.indexOf(card)).filter((m) => m.content.includes("whole request"));
    expect(before.length).toBeGreaterThan(1);
    // Every line of it reached the owner, each part in a code block of its own.
    for (const line of command.split("\n")) expect(before.some((m) => m.content.includes(line)), line).toBe(true);
    for (const m of before) expect((m.content.match(/^```/gm) ?? []).length % 2, m.content).toBe(0);
    // Pressing Allow answers it, and the card still fits.
    await t.client.press(card.id, `q:${q.id}:o0`, "owner-1");
    expect(t.project.ledger.getQuestion(q.id)).toMatchObject({ status: "answered", answer: ALLOW });
    await t.bot.sync();
    expect(t.inbox().find((m) => m.id === card.id)!.content.length).toBeLessThanOrEqual(MAX_MESSAGE);
    await t.bot.stop();
    t.project.close();
  });

  it("keeps a short request on one card", async () => {
    const t = await bot();
    const q = requestApproval(t.project.ledger, ask("rm -rf rv")).question;
    await t.bot.sync();
    const card = t.inbox().find((m) => m.id === t.project.ledger.getQuestion(q.id)!.discord_message_id)!;
    expect(card.content).toContain("```\nrm -rf rv\n```");
    expect(card.content).not.toContain("too long");
    // The pinned "Waiting on you" names it too, in one line.
    expect(t.inbox().filter((m) => m.content.includes("```\nrm -rf rv\n```"))).toEqual([card]);
    await t.bot.stop();
    t.project.close();
  });
});
