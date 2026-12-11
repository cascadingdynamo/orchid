import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { runCli } from "../../src/cli/app.js";
import { asksToRunCommand, planAskInput, referencedQuestions, reminderPings } from "../../src/ledger/questions.js";
import { actionLabel, ownerAction } from "../../src/ledger/owner-actions.js";
import { tempRepo, testProject, testEnv } from "../helpers.js";

function setup() {
  const repo = tempRepo();
  const project = testProject(repo);
  const run = async (argv: string[], env: NodeJS.ProcessEnv = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { cwd: repo, env: testEnv(env), out: (x) => out.push(x), err: (x) => err.push(x) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { repo, project, ledger: project.ledger, run };
}

describe("one question per decision", () => {
  it("updates the open question a checkpoint restates by number (first run: q8 and q10)", async () => {
    const t = setup();
    const first = await t.run(["question", "ask", "Thanks for approving Install the README way. There is no PR for fix/install-readme yet. Open it now?", "--recommend", "approve", "--why", "Test reason."]);
    expect(first.out).toBe("1");
    // The same minute, the orchestrator's checkpoint carried it over, restated by number.
    const cp = await t.run(["checkpoint", "--note", "n", "--question", "Question #1: please open and merge the fix/install-readme PR, then answer yes."], { ORCHID_ROLE: "orchestrator" });
    expect(cp.code).toBe(0);
    expect(t.ledger.listQuestions()).toHaveLength(1);
    expect(t.ledger.getQuestion(1)!.text).toBe("please open and merge the fix/install-readme PR, then answer yes.");
    expect(t.ledger.listEvents({ kind: "question.updated" })[0]!.payload).toMatchObject({ id: 1, why: "it restates #1" });
  });

  it("refuses to restate an answered question, and a checkpoint drops it without failing", async () => {
    const t = setup();
    t.ledger.askQuestion({ text: "How should finished branches land?", options: ["PR", "Direct"], recommend: "PR", why: "Test reason." });
    t.ledger.answerQuestion(1, "PR", OWNER);
    const again = await t.run(["question", "ask", "#1: how should the finished branches land?", "--recommend", "approve", "--why", "Test reason."]);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/question #1 is already answered \("PR"\)\. Act on that answer/);
    const cp = await t.run(["checkpoint", "--note", "n", "--question", "#1: how should the finished branches land?"], { ORCHID_ROLE: "orchestrator" });
    expect(cp.code).toBe(0);
    expect(cp.err).toMatch(/Question not carried over/);
    expect(t.ledger.listQuestions()).toHaveLength(1);
  });

  it("treats the same subject as the same decision, and the same words as the same question", async () => {
    const t = setup();
    await t.run(["question", "ask", "Land web with a PR?", "--about", "landing:web", "--recommend", "approve", "--why", "Test reason."]);
    const r = await t.run(["question", "ask", "Land web by squash merge instead?", "--about", "landing:web", "--recommend", "approve", "--why", "Test reason."]);
    expect(r.out).toBe("1");
    expect(r.err).toMatch(/Updated question #1 instead of asking again: it has the same subject \(landing:web\)/);
    expect(t.ledger.getQuestion(1)!.text).toBe("Land web by squash merge instead?");
    // The CLI (no agent id) and a checkpoint (orchestrator) are the same asker.
    t.ledger.askQuestion({ text: "Land web by squash merge instead?", agent_id: "orchestrator", recommend: "approve", why: "Test reason." });
    expect(t.ledger.listQuestions()).toHaveLength(1);
    // Orchid's own tagged questions are never merged by wording.
    t.ledger.askQuestion({ text: "T1 (a) failed 3 times. What next?", agent_id: "heal:T1", options: ["Retry"], recommend: "Retry", why: "Test reason." });
    t.ledger.askQuestion({ text: "T2 (a) failed 3 times. What next?", agent_id: "heal:T2", options: ["Retry"], recommend: "Retry", why: "Test reason." });
    expect(t.ledger.listQuestions()).toHaveLength(3);
  });

  it("never asks the owner to run a command; owner-only ones become owner actions", async () => {
    const t = setup();
    for (const text of ["Question #7: please run the --force stream open command so web can start.", "Please run `orchid stream open web --force`.", "Can you run git push origin main?"]) {
      expect(asksToRunCommand(text), text).toBeTruthy();
      const r = await t.run(["question", "ask", text, "--recommend", "approve", "--why", "Test reason."]);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/Questions never do that.*--type action --run/s);
    }
    expect(asksToRunCommand("T1 failed the same way 3 runs in a row (`npm test`, log x). What next?")).toBeUndefined();
    const ok = await t.run(["question", "ask", "Web is over the stream cap; opening it lets T7 start.", "--type", "action", "--run", "orchid stream open web --task T7 --force", "--unblocks", "T7", "--recommend", "run", "--why", "Test reason."]);
    expect(ok.code).toBe(0);
    expect(t.ledger.getQuestion(1)).toMatchObject({ kind: "action", action: ["stream", "open", "web", "--task", "T7", "--force"], unblocks: "T7" });
    const bad = await t.run(["question", "ask", "Delete it?", "--type", "action", "--run", "agent update w1 --status done", "--recommend", "run", "--why", "Test reason."]);
    expect(bad.err).toMatch(/is not an owner action/);
    expect(() => ownerAction("stream open web --force; rm -rf /")).toThrow(/one plain orchid command/);
    // One exact public host, shown whole on the button (#596).
    expect(actionLabel(ownerAction("network allow api.example.com").argv)).toBe("Let agents reach api.example.com");
    const longest = `${"a".repeat(48)}.example.com`;
    expect(actionLabel(ownerAction(`network allow ${longest}`).argv)).toContain(longest);
    for (const host of ["*.example.com", "https://example.com", "example.com:443", "localhost", "x.localhost", "127.0.0.1", "127.0x1", "0x7f.0x0.0x0.0x1", "example", "EXAMPLE.com", "ex\u0430mple.com", `${"a".repeat(60)}.example.com`]) expect(() => ownerAction(`network allow ${host}`), host).toThrow(/is not an owner action/);
    // A yes/no question about the agents' own access would change nothing; one about the product is asked, at most with a hint.
    const ask = (text: string) => t.run(["question", "ask", text, "--recommend", "approve", "--why", "Test reason."]);
    for (const text of ["Should this worker's sandbox be allowed to reach registry.npmjs.org?", "npm install gets 403 for registry.npmjs.org. Approve?", "Allow access to api.github.com for this task?"]) {
      const r = await ask(text);
      expect(r.code, text).not.toBe(0);
      expect(r.err, text).toMatch(/--type action --run "network allow (registry\.npmjs\.org|api\.github\.com)"/);
    }
    for (const [text, hint] of [
      ["Add registry.npmjs.org to the allow list?", true],
      ["May the worker access the network?", true],
      ["Should the checker reach api.example.com by default?", true],
      ["Should the app show a 403 page when example.com is blocked?", true],
      ["Add example.com to the CORS allowlist?", true],
      ["Should the service worker access the network first or the cache first?", true],
      ["Should the service read its allow list of hosts in config.json?", false],
      ["Should workers in the pool restart on a crash?", false],
      ["Use the sandbox environment of Stripe?", false],
    ] as const) {
      const r = await ask(text);
      expect(r.code, text).toBe(0);
      expect(r.err.includes("--type action --run"), text).toBe(hint);
    }
    // The hint's command puts the button in the posted question's place.
    const posted = await ask("Should the uploader reach files.example.org by default?");
    const hinted = /ask "(#\d+: [^"]+)" --type action --run "([^"]+)"/.exec(posted.err)!;
    const asked = t.ledger.listQuestions("open").length;
    await t.run(["question", "ask", hinted[1]!, "--type", "action", "--run", hinted[2]!, "--recommend", "run", "--why", "Test reason."]);
    expect(t.ledger.listQuestions("open")).toHaveLength(asked);
    expect(t.ledger.getQuestion(Number(posted.out.trim()))).toMatchObject({ kind: "action", action: ["network", "allow", "files.example.org"] });
    expect(referencedQuestions("Fixes #14 in the parser")).toEqual([]);
    expect(referencedQuestions("#14: how?")).toEqual([14]);
  });
});

describe("planAskInput: what planAsk reads, chosen in one place (#248)", () => {
  const q = (id: number, status: "open" | "answered", subject: string | null = null) => ({ id, agent_id: null, text: `q${id}`, status, answer: status === "answered" ? "yes" : null, subject });

  it("reads the open questions and the ones the text names by number, each once, never the whole table", () => {
    const calls: string[] = [];
    const rows = new Map([1, 2, 3].map((id) => [id, q(id, id === 3 ? "open" : "answered")]));
    const source = {
      openQuestions: () => (calls.push("open"), [rows.get(3)!]),
      question: (id: number) => (calls.push(`#${id}`), rows.get(id)),
      answeredWithSubject: (s: string) => (calls.push(`subject:${s}`), [rows.get(2)!]),
    };
    const input = planAskInput("Question #1: still? See question #3 and question #9.", "api", source);
    expect(input.map((x) => x.id)).toEqual([1, 2, 3]);
    // #3 is open, so it is not fetched again; #9 does not exist; the answered ones of the subject come once.
    expect(calls).toEqual(["open", "#1", "#9", "subject:api"]);
  });

  it("reads no answered question when the new one has no subject", () => {
    const source = { openQuestions: () => [], question: () => undefined, answeredWithSubject: () => { throw new Error("read"); } };
    expect(planAskInput("hello", null, source)).toEqual([]);
  });

  it("is what the ledger's ask reads: restating an answered question by number is refused", () => {
    const project = testProject(tempRepo());
    const first = project.ledger.askQuestion({ text: "Ship the parser now?", kind: "text" });
    project.ledger.answerQuestion(first.id, "yes", OWNER);
    expect(() => project.ledger.askQuestion({ text: `Question #${first.id}: ship the parser now?`, kind: "text" })).toThrow(/already answered/);
  });
});

describe("dedup against answered decisions (#285 F2)", () => {
  const ask = (t: ReturnType<typeof setup>, text: string, more: Record<string, unknown> = {}) =>
    t.ledger.askQuestion({ text, subject: "api-shape", options: ["REST", "RPC"], recommend: "REST", why: "Test reason.", ...more });

  it("refuses a repeat of an answered question with the same subject (case and punctuation aside), quoting the answer and asking for a check first", () => {
    const t = setup();
    ask(t, "Should the API use REST or RPC for the task list?");
    t.ledger.answerQuestion(1, "REST", OWNER);
    let message = "";
    try {
      ask(t, "should the API use REST, or RPC, for the task list");
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/#1 already settled this \(api-shape\): "REST"\./);
    expect(message).toMatch(/If your question differs in scope \(an amount, file, commit, command or target\), ask again starting with `Changed since #1:`\. If it is the same question, act on #1's answer\./);
    expect(t.ledger.listQuestions()).toHaveLength(1);
    // The refused repeat is recorded, for the owner-load measure (F7).
    expect(t.ledger.listEvents({ kind: "question.repeat_refused" })[0]!.payload).toMatchObject({ id: 1, subject: "api-shape" });
  });

  it("matches across askers: a fresh worker re-asking what the orchestrator had answered is refused too", () => {
    const t = setup();
    ask(t, "Should the API use REST or RPC for the task list?", { agent_id: "orchestrator" });
    t.ledger.answerQuestion(1, "REST", OWNER);
    expect(() => ask(t, "Should the API use REST or RPC for the task list?", { agent_id: "worker-7" })).toThrow(/already settled/);
  });

  it("asks again when the circumstances differ: other words, other options or another kind", () => {
    const t = setup();
    ask(t, "Should the API use REST or RPC for the task list?");
    t.ledger.answerQuestion(1, "REST", OWNER);
    expect(ask(t, "The task list now streams live updates to the dashboard; does that change REST versus RPC?").id).toBe(2);
    t.ledger.answerQuestion(2, "REST", OWNER);
    expect(ask(t, "Should the API use REST or RPC for the task list?", { options: ["REST", "RPC", "GraphQL"] }).id).toBe(3);
  });

  it("an answer never covers a different amount, dependency, file or commit (#295 review)", () => {
    const t = setup();
    const spend = (text: string) => t.ledger.askQuestion({ text, subject: "api-spend", kind: "confirm", recommend: "approve", why: "Test reason." });
    const a = spend("Approve spending $20 on Anthropic API credits for the benchmark run?");
    t.ledger.answerQuestion(a.id, "Approved", OWNER);
    const b = spend("Approve spending $200 on Anthropic API credits for the benchmark run?");
    expect(b.status).toBe("open");
    t.ledger.answerQuestion(b.id, "Rejected", OWNER);
    const dep = (text: string) => t.ledger.askQuestion({ text, subject: "deps:web", kind: "confirm", recommend: "approve", why: "Test reason." });
    const d = dep("Add the runtime dependency lodash to the web package for the date picker?");
    t.ledger.answerQuestion(d.id, "Approved", OWNER);
    expect(dep("Add the runtime dependency zod to the web package for the date picker?").status).toBe("open");
    const file = (text: string) => t.ledger.askQuestion({ text, subject: "protected", kind: "confirm", recommend: "approve", why: "Test reason." });
    const f = file("Allow editing `src/config.ts` to add the new flag?");
    t.ledger.answerQuestion(f.id, "Approved", OWNER);
    expect(file("Allow editing `src/daemon.ts` to add the new flag?").status).toBe("open");
    const sha = (text: string) => t.ledger.askQuestion({ text, subject: "land-head", kind: "confirm", recommend: "approve", why: "Test reason." });
    const h = sha("Land web at a1b2c3d with the failing lint warning?");
    t.ledger.answerQuestion(h.id, "Approved", OWNER);
    expect(sha("Land web at 9f8e7d6 with the failing lint warning?").status).toBe("open");
    // The identical question (case and punctuation aside) is still refused, with the earlier answer.
    t.ledger.answerQuestion(t.ledger.listQuestions().at(-1)!.id, "Approved", OWNER);
    expect(() => sha("land web at 9f8e7d6 with the failing lint warning")).toThrow(/#\d+ already settled this \(land-head\): "Approved"/);
    expect(() => spend("Approve spending $20 on Anthropic API credits for the benchmark run?")).toThrow(/already settled this \(api-spend\): "Approved"/);
    expect(() => spend("Approve spending $200 on Anthropic API credits for the benchmark run?")).toThrow(/already settled this \(api-spend\): "Rejected"/);
  });

  it("a reworded repeat asks again (the safe side), and so does a mirror image of the answered question (#295 review F2)", () => {
    const t = setup();
    ask(t, "Should the API use REST or RPC for the task list?");
    t.ledger.answerQuestion(1, "REST", OWNER);
    expect(ask(t, "For the task list, should the API use REST or RPC?").status).toBe("open");
    const pairs = [
      ["Delete the web branch and keep the docs branch?", "Keep the web branch and delete the docs branch?"],
      ["Allow network access for the web stream but not the api stream?", "Allow network access for the api stream but not the web stream?"],
      ["Spend 20 dollars, not 200 dollars, on credits?", "Spend 200 dollars, not 20 dollars, on credits?"],
      ["Rebase main onto release?", "Rebase release onto main?"],
    ];
    for (const [i, [a, b]] of pairs.entries()) {
      const one = (text: string) => t.ledger.askQuestion({ text, subject: `mirror-${i}`, kind: "confirm", recommend: "approve", why: "Test reason." });
      t.ledger.answerQuestion(one(a!).id, "Approved", OWNER);
      expect(one(b!).status, b).toBe("open");
    }
  });

  it("an open question is not taken for another that differs in an amount", () => {
    const t = setup();
    const a = t.ledger.ask({ text: "Approve spending $20 on API credits for the benchmark run?", kind: "confirm", recommend: "approve", why: "Test reason." });
    const b = t.ledger.ask({ text: "Approve spending $200 on API credits for the benchmark run?", kind: "confirm", recommend: "approve", why: "Test reason." });
    expect(b.outcome).toBe("new");
    expect(b.question.id).not.toBe(a.question.id);
  });

  it("a question that says what changed since the answer is asked again", () => {
    const t = setup();
    ask(t, "Should the API use REST or RPC for the task list?");
    t.ledger.answerQuestion(1, "REST", OWNER);
    const q = ask(t, "Changed since #1: the client is now a CLI only. Should the API use REST or RPC for the task list?");
    expect(q.id).toBe(2);
    expect(q.status).toBe("open");
  });

  it("never reuses a per-command, per-invocation or per-SHA approval: Orchid's own tagged questions ask every time", () => {
    const t = setup();
    for (const tag of ["approval:7", "terminal:stream-open-web", "landing:web", "ratchet:T1:typeErrors:src"]) {
      const first = t.ledger.askQuestion({ text: "Allow the same thing as before?", agent_id: tag, subject: tag, kind: "confirm", recommend: "approve", why: "Test reason." });
      t.ledger.answerQuestion(first.id, "Approved", OWNER);
      const again = t.ledger.askQuestion({ text: "Allow the same thing as before?", agent_id: tag, subject: tag, kind: "confirm", recommend: "approve", why: "Test reason." });
      expect(again.id).not.toBe(first.id);
      expect(again.status).toBe("open");
    }
  });

  it("never reuses an action question: each press runs a command once", () => {
    const t = setup();
    const first = t.ledger.askQuestion({ text: "Open web over the cap?", subject: "cap:web", run: "stream open web --force", recommend: "run", why: "Test reason." });
    t.ledger.answerQuestion(first.id, "Done: opened", OWNER);
    const again = t.ledger.askQuestion({ text: "Open web over the cap?", subject: "cap:web", run: "stream open web --force", recommend: "run", why: "Test reason." });
    expect(again.id).not.toBe(first.id);
  });

  it("an answer that is not the owner's settles nothing", () => {
    const t = setup();
    ask(t, "Should the API use REST or RPC for the task list?");
    t.ledger.db.prepare("UPDATE questions SET status = 'answered', answer = 'REST', answered_by = 'agent' WHERE id = 1").run();
    expect(ask(t, "Should the API use REST or RPC for the task list?").id).toBe(2);
  });
});

describe("reminders weigh the work a question holds (#285 F5)", () => {
  const q = (more: Partial<Parameters<typeof reminderPings>[0]> = {}) => ({ kind: "confirm" as const, agent_id: null, unblocks: null, ...more });
  const task = (severity: "critical" | "normal" | "minor", status = "blocked") => ({ severity, status }) as Parameters<typeof reminderPings>[1];

  it("pings for a question that holds a task, unless the task is low impact or finished", () => {
    expect(reminderPings(q({ agent_id: "heal:T1" }), task("normal"))).toBe(true);
    expect(reminderPings(q({ agent_id: "heal:T1" }), task("critical"))).toBe(true);
    expect(reminderPings(q({ agent_id: "heal:T1" }), task("minor"))).toBe(false);
    expect(reminderPings(q({ agent_id: "plan:T1" }), task("normal", "done"))).toBe(false);
  });

  it("pings for Orchid's own questions that hold work by nature: a landing, a command approval, the first plan", () => {
    for (const agent_id of ["land:web", "approval:7", "terminal:confirm", "intent:purpose", "piece:goal/m3", "release:M2"]) expect(reminderPings(q({ agent_id }), undefined), agent_id).toBe(true);
  });

  it("an agent's question with no task pings: a boundary question holds the work even without --unblocks", () => {
    expect(reminderPings(q({ agent_id: "orchestrator", unblocks: "the web stream" }), undefined)).toBe(true);
    expect(reminderPings(q({ agent_id: "orchestrator" }), undefined)).toBe(true);
    expect(reminderPings(q({ agent_id: null }), undefined)).toBe(true);
  });

  it("non-urgent matters stay in Waiting on you without a ping: polls, update offers, skill proposals and retirements, decision merges", () => {
    expect(reminderPings(q({ kind: "poll", unblocks: "the review slot" }), task("critical"))).toBe(false);
    for (const agent_id of ["orchid-update:v1.2.0", "skill-proposal:orchid-forms", "archive:3", "decision-merge:4", "maintenance-poll:2"]) {
      expect(reminderPings(q({ agent_id }), undefined), agent_id).toBe(false);
    }
  });
});
