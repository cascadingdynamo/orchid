import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Supervision } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { Ledger } from "../../src/ledger/ledger.js";
import { execFileSync } from "node:child_process";
import { tempDir, tempRepo, testEnv } from "../helpers.js";
import { choiceStamp } from "../../src/ledger/answer-how.js";
const revisionOf = (repo: string, id: number) => {
  const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
  try {
    return choiceStamp(l.questionRevision(id));
  } finally {
    l.close();
  }
};
import { runAsOwner } from "../../src/daemon.js";

/**
 * The class (#495): owner-facing output written for one interface (Discord) only. The terminal
 * owner reads and answers questions with `orchid question list` (bare `orchid question` too), is
 * asked the intent questions after `orchid init` as after setup, and `orchid purpose` points at a
 * pending answer instead of inviting a second one.
 */

const RUNNING: Supervision = { running: true, pid: 1, token: null, discord: true, at: "" };
const NO_DISCORD: Supervision = { ...RUNNING, discord: false };

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, sup: Supervision = { running: false }) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { cwd, env: testEnv(env), out: (t) => out.push(t), err: (t) => err.push(t), supervision: () => sup });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const ledgerOf = (repo: string) => new Ledger(path.join(repo, ".orchid", "orchid.db"));

describe("orchid question list (#495)", () => {
  it("lists the open questions with the command that answers each; bare `orchid question` shows the same", async () => {
    const repo = tempRepo();
    expect(await orchid(repo, ["question", "list"])).toMatchObject({ code: 0, out: "No open questions." });
    const l = ledgerOf(repo);
    l.askQuestion({ text: "Ship the site?", recommend: "approve", why: "The checks pass." });
    l.askQuestion({ text: "Which parser?", options: ["peg", "hand-written"], recommend: "peg", why: "Smaller." });
    l.askQuestion({ text: "What is it for?", kind: "text" });
    l.close();
    const list = await orchid(repo, ["question", "list"]);
    expect(list.code).toBe(0);
    const of2 = revisionOf(repo, 2);
    expect(list.out).toBe(
      [
        "#1, yes/no:",
        "  | Ship the site?",
        "  Why: The checks pass.",
        "  Answer with one of:",
        "    orchid question answer 1 Approved   (recommended)",
        "    orchid question answer 1 Rejected",
        "",
        "#2, a choice:",
        "  | Which parser?",
        "  Choice 1: peg",
        "  Choice 2: hand-written",
        "  Why: Smaller.",
        "  Answer with one of:",
        `    orchid question answer 2 --choice 1 --of ${of2}   (recommended)`,
        `    orchid question answer 2 --choice 2 --of ${of2}`,
        "",
        "#3, a typed answer:",
        "  | What is it for?",
        "  Answer with:",
        '    orchid question answer 3 "<your answer>"',
      ].join("\n"),
    );
    const bare = await orchid(repo, ["question"]);
    expect(bare).toMatchObject({ code: 0, out: list.out });
  });

  it("says to stop Orchid first while it runs without Discord, and never names Discord", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    l.askQuestion({ text: "What is it for?", kind: "text" });
    l.close();
    const r = await orchid(repo, ["question", "list"], {}, NO_DISCORD);
    expect(r.out).toContain("Stop Orchid (Ctrl-C in its window; its agents stop with it), run the command, then start it again: orchid supervise --no-discord");
    expect(r.out + r.err).not.toContain("Discord");
    // The answer itself is refused while agents run, with the same steps.
    const answer = await orchid(repo, ["question", "answer", "1", "A link checker"], {}, NO_DISCORD);
    expect(answer.code).toBe(1);
    expect(answer.err).toContain("then start it again: orchid supervise --no-discord");
    expect(answer.out + answer.err).not.toContain("Discord");
  });

  it("is read-only, so an agent may list; only the owner answers", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    l.askQuestion({ text: "Ship the site?", recommend: "approve", why: "The checks pass." });
    l.close();
    const listed = await orchid(repo, ["question", "list"], { ORCHID_ROLE: "orchestrator" });
    expect(listed.code).toBe(0);
    expect(listed.out).toContain("orchid question answer 1 Approved");
    expect((await orchid(repo, ["question", "answer", "1", "Approved"], { ORCHID_ROLE: "orchestrator" })).code).toBe(1);
    const after = ledgerOf(repo);
    expect(after.getQuestion(1)!.status).toBe("open");
    after.close();
  });
});

describe("answering a choice by number (#503 review)", () => {
  it("records the option --choice names, and refuses a bad number, a non-choice or both forms", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    l.askQuestion({ text: "Which parser?", options: ["peg", "hand-written"], recommend: "peg", why: "Smaller." });
    l.askQuestion({ text: "What is it for?", kind: "text" });
    l.close();
    expect((await orchid(repo, ["question", "answer", "1", "--choice", "3"])).err).toContain("--choice is a number from 1 to 2 for #1 (1 peg, 2 hand-written)");
    expect((await orchid(repo, ["question", "answer", "1", "peg", "--choice", "1"])).err).toContain("either the answer or --choice");
    expect((await orchid(repo, ["question", "answer", "2", "--choice", "1"])).err).toContain("#2 is not a choice (it takes a typed answer)");
    expect((await orchid(repo, ["question", "answer", "1"])).err).toContain("--choice <n> for a choice");
    expect(await orchid(repo, ["question", "answer", "1", "--choice", "2"])).toMatchObject({ code: 0, out: "#1 answered: hand-written" });
    const after = ledgerOf(repo);
    expect(after.getQuestion(1)!.answer).toBe("hand-written");
    after.close();
  });
});

describe("a stale choice number (#503 review)", () => {
  const listed = async (repo: string, id: number) =>
    (await orchid(repo, ["question", "list"])).out
      .split("\n")
      .filter((l) => l.startsWith(`    orchid question answer ${id} --choice 1 `))
      .map((l) => l.trim().replace(/ {3}\(.*\)$/, "").split(" ").slice(1))[0]!;

  it("refuses the printed command once the choices change, and records the stated option otherwise", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    l.ask({ text: "Which name?", options: ["alpha", "beta"], subject: "name", recommend: "alpha", why: "Shorter." });
    l.close();
    const printed = await listed(repo, 1);
    expect(printed.slice(0, 5)).toEqual(["question", "answer", "1", "--choice", "1"]);
    // Asked again with the choices reordered: the number read before means another option now.
    const l2 = ledgerOf(repo);
    expect(l2.ask({ text: "Which name?", options: ["beta", "alpha"], subject: "name", recommend: "beta", why: "Now first." }).outcome).toBe("updated");
    l2.close();
    const stale = await orchid(repo, printed);
    expect(stale.code).toBe(1);
    expect(stale.err).toContain("#1 was asked again since this command was printed; nothing was recorded. Its choices are now: 1 beta, 2 alpha.");
    const l3 = ledgerOf(repo);
    expect(l3.getQuestion(1)!.status).toBe("open");
    l3.close();
    // The command printed now records what it says.
    expect(await orchid(repo, await listed(repo, 1))).toMatchObject({ code: 0, out: "#1 answered: beta" });
  });

  it("with Discord, the confirm card names the option, and Run refuses if the choices changed in between", async () => {
    const RUN_DISCORD: Supervision = { running: true, pid: 1, token: null, discord: true, at: "" };
    for (const reorder of [true, false]) {
      const repo = tempRepo();
      const l = ledgerOf(repo);
      l.ask({ text: "Which name?", options: ["alpha", "beta"], subject: "name", recommend: "alpha", why: "Shorter." });
      l.close();
      const typed = await orchid(repo, ["question", "answer", "1", "--choice", "1"], {}, RUN_DISCORD);
      expect(typed.out).toContain("Confirm in Discord");
      const l2 = ledgerOf(repo);
      const card = l2.listQuestions("open").find((q) => q.agent_id === "terminal:confirm")!;
      expect(card.text).toContain("(choice 1: alpha)");
      expect(card.action).toEqual(["question", "answer", "--of", choiceStamp(l2.questionRevision(1)), "1", "--choice", "1"]);
      if (reorder) l2.ask({ text: "Which name?", options: ["beta", "alpha"], subject: "name", recommend: "beta", why: "Now first." });
      l2.close();
      // The owner presses Run: the daemon runs the bound command as them.
      const ran = await runAsOwner(repo, card.action!);
      const l3 = ledgerOf(repo);
      if (reorder) {
        expect(ran.code).toBe(1);
        expect(ran.output).toContain("#1 was asked again since this command was printed");
        expect(l3.getQuestion(1)!.status).toBe("open");
      } else {
        expect(ran).toMatchObject({ code: 0, output: "#1 answered: alpha" });
        expect(l3.getQuestion(1)!.answer).toBe("alpha");
      }
      l3.close();
    }
  });

  it("refuses after any re-ask, whatever the choices: a colliding pair, or the same choices with new text", async () => {
    // Two option sets an agent made to share one 8-hex content hash (the reviewer's pair): a content stamp could not tell them apart.
    const pairs: [string[], string[], string?][] = [
      [["Delete the backups (plan 8724)", "Keep the backups"], ["Keep the backups (plan 62951)", "Delete the backups"]],
      [["alpha", "beta"], ["alpha", "beta"], "Which name, now that the release moved?"],
    ];
    for (const [before, after, text] of pairs) {
      const repo = tempRepo();
      const l = ledgerOf(repo);
      l.ask({ text: "Which name?", options: before, subject: "name", recommend: before[0]!, why: "First." });
      l.close();
      const printed = await listed(repo, 1);
      const l2 = ledgerOf(repo);
      expect(l2.ask({ text: text ?? "Which name?", options: after, subject: "name", recommend: after[0]!, why: "First." }).outcome).toBe("updated");
      l2.close();
      const stale = await orchid(repo, printed);
      expect(stale.code, after.join()).toBe(1);
      expect(stale.err).toContain("was asked again since this command was printed; nothing was recorded");
      const l3 = ledgerOf(repo);
      expect(l3.getQuestion(1)!.status).toBe("open");
      l3.close();
    }
  });

  it("binds a confirm card in any argument order commander takes: option first, --choice=, --of=", async () => {
    const RUN_DISCORD: Supervision = { running: true, pid: 1, token: null, discord: true, at: "" };
    const forms = (rev: string): string[][] => [
      ["question", "answer", "--choice", "1", "1"],
      ["question", "answer", "--choice=1", "1"],
      ["question", "answer", "1", "--choice=1", `--of=${rev}`],
      ["question", "answer", `--of=${rev}`, "--choice", "1", "1"],
      ["question", "answer", "--choice=1", "--", "1"],
    ];
    for (const i of [0, 1, 2, 3, 4]) {
      const repo = tempRepo();
      const l = ledgerOf(repo);
      l.ask({ text: "Which name?", options: ["alpha", "beta"], subject: "name", recommend: "alpha", why: "Shorter." });
      l.close();
      const argv = forms(revisionOf(repo, 1))[i]!;
      expect((await orchid(repo, argv, {}, RUN_DISCORD)).out, argv.join(" ")).toContain("Confirm in Discord");
      const l2 = ledgerOf(repo);
      const card = l2.listQuestions("open").find((q) => q.agent_id === "terminal:confirm")!;
      expect(card.text, argv.join(" ")).toContain("(choice 1: alpha)");
      expect(card.action!.join(" "), argv.join(" ")).toMatch(/--of[= ]r\d+/);
      l2.ask({ text: "Which name?", options: ["beta", "alpha"], subject: "name", recommend: "beta", why: "Now first." });
      // The card named the old choice: the re-ask cancels it, so it is not left saying "(choice 1: alpha)".
      expect(l2.getQuestion(card.id)!.status, argv.join(" ")).toBe("cancelled");
      l2.close();
      const ran = await runAsOwner(repo, card.action!);
      expect(ran.code, argv.join(" ")).toBe(1);
      expect(ran.output).toContain("was asked again since this command was printed");
      const l3 = ledgerOf(repo);
      expect(l3.getQuestion(1)!.status).toBe("open");
      l3.close();
    }
    // Unchanged, the `--` form runs as bound: --of went in after `answer`, not after `--`.
    {
      const repo = tempRepo();
      const l = ledgerOf(repo);
      l.ask({ text: "Which name?", options: ["alpha", "beta"], subject: "name", recommend: "alpha", why: "Shorter." });
      l.close();
      await orchid(repo, ["question", "answer", "--choice=1", "--", "1"], {}, RUN_DISCORD);
      const l2 = ledgerOf(repo);
      const card = l2.listQuestions("open").find((q) => q.agent_id === "terminal:confirm")!;
      expect(card.action).toEqual(["question", "answer", "--of", revisionOf(repo, 1), "--choice=1", "--", "1"]);
      l2.close();
      expect(await runAsOwner(repo, card.action!)).toMatchObject({ code: 0, output: "#1 answered: alpha" });
    }
    // A --choice whose question cannot be found is refused (here by the CLI itself, before any confirm), never asked unbound.
    const repo = tempRepo();
    const r = await orchid(repo, ["question", "answer", "--choice", "1", "9"], {}, RUN_DISCORD);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/No such question|No question #9 to pick a choice in/);
    const l = ledgerOf(repo);
    expect(l.listQuestions()).toHaveLength(0);
    l.close();
  });

  it("takes several choices repeated or comma-separated, for a poll that takes more than one", async () => {
    const repo = tempRepo();
    const l = ledgerOf(repo);
    l.askQuestion({ text: "Which days?", kind: "poll", multi: true, options: ["mon", "tue", "wed"], recommend: "mon", why: "Start." });
    l.askQuestion({ text: "Which nights?", kind: "poll", multi: true, options: ["mon", "tue", "wed"], recommend: "mon", why: "Start." });
    l.close();
    expect((await orchid(repo, ["question", "list"])).out).toContain("orchid question answer 1 --choice <n> --choice <n> --of r");
    expect(await orchid(repo, ["question", "answer", "1", "--choice", "1", "--choice", "3"])).toMatchObject({ code: 0, out: "#1 answered: mon, wed" });
    expect(await orchid(repo, ["question", "answer", "2", "--choice", "2,3"])).toMatchObject({ code: 0, out: "#2 answered: tue, wed" });
  });
});

describe("a mistyped question command (#495 review)", () => {
  it("names the mistake and the commands, not \"too many arguments for 'list'\"", async () => {
    const r = await orchid(tempRepo(), ["question", "anwser", "1", "foo"]);
    expect(r.code).toBe(1);
    expect(r.err).toBe('orchid: orchid question has no command "anwser". Its commands: list, show, ask, answer (orchid question answer <id> <answer>).');
  });
});

describe("orchid init asks what the project is for (#495, #97)", () => {
  it("asks them in a repository with no commit yet", async () => {
    const dir = tempDir();
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    const r = await orchid(dir, ["init"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Asked you 3 questions \(#1, #2, #3\)/);
    expect(r.out).toContain('  #2 (a typed answer): orchid question answer 2 "<your answer>"');
    const l = ledgerOf(dir);
    expect(l.listQuestions("open")).toHaveLength(3);
    l.close();
  });

  it("asks the three intent questions on a fresh repo, with the command for each, and not again", async () => {
    const repo = tempRepo();
    const r = await orchid(repo, ["init"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Asked you 3 questions \(#1, #2, #3\): the purpose, what the next release should do, and what is out of scope\./);
    expect(r.out).toContain('  #1 (a typed answer): orchid question answer 1 "<your answer>"');
    expect(r.out).toContain('  #3 (a typed answer): orchid question answer 3 "<your answer>"');
    expect(r.out).not.toContain("Discord");
    const l = ledgerOf(repo);
    expect(l.listQuestions("open").map((q) => q.agent_id)).toEqual(["intent:purpose", "intent:release", "intent:out-of-scope"]);
    l.close();
    // Open already: init again asks nothing more.
    const again = await orchid(repo, ["init"]);
    expect(again.out).not.toContain("Asked you");
    const l2 = ledgerOf(repo);
    expect(l2.listQuestions()).toHaveLength(3);
    l2.close();
  });
});

describe("orchid purpose with an answer on its way (#495)", () => {
  it("points at the open question, then at the answer Orchid applies, never at setting it again", async () => {
    const repo = tempRepo();
    await orchid(repo, ["init"]);
    const asked = await orchid(repo, ["purpose"]);
    expect(asked.out).toBe('No purpose yet: question #1 asks you for it. Answer it: orchid question answer 1 "<one sentence>"');
    expect((await orchid(repo, ["question", "answer", "1", "A Markdown link checker"])).code).toBe(0);
    const pending = await orchid(repo, ["purpose"]);
    expect(pending.out).toBe('No purpose yet: you answered #1 ("A Markdown link checker"). Orchid sets it as the purpose within a minute of orchid supervise running.');
    expect(pending.out).not.toContain("purpose set");
  });
});
