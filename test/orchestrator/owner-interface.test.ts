import path from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, loadConfig, type OrchidConfig } from "../../src/config.js";
import { applyIntent, askIntent } from "../../src/direction/intent.js";
import { proposeGoal } from "../../src/direction/plan-pieces.js";
import { plainWord } from "../../src/ledger/answer-how.js";
import { ownerAction } from "../../src/ledger/owner-actions.js";
import { OWNER_VISIBLE } from "../../src/ledger/questions.js";
import { buildOrchestratorPrompt, draftCommands, firstPlanSection } from "../../src/orchestrator/prompt.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { bashPrograms, decidePermission } from "../../src/supervisor/permissions.js";
import { READ_ONLY_NAMES } from "../../src/supervisor/readonly.js";
import { tempDir, tempRepo, testLedger, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/**
 * Two classes (#495): a prompt that doesn't know which interface the owner uses, and a prompt that
 * states capabilities by hand instead of from their source.
 */

const build = (discord: boolean, config?: OrchidConfig) => {
  const repo = tempRepo();
  return buildOrchestratorPrompt(testProject(repo), config ?? loadConfig(repo), { discord });
};

// How the prompt names each field the ledger checks for a command (OWNER_VISIBLE's stored names).
const CHECKED_FLAG: Record<string, string> = { text: "text", options: "options", recommended: "--recommend", recommend_why: "--why", unblocks: "--unblocks" };

// The Discord-mode lines about the owner, as they were before #495: they must not change.
const DISCORD_OWNER_LINES = [
  '- Questions for the human go through `orchid question ask "..." --type <kind>`, and nothing else reaches Discord:',
  "  confirm (yes or no), choose with --options a,b,... (2 to 25), text (a typed answer, such as an edited plan), poll with",
  "  --options and --expires <hours> for something that can wait (no votes means nothing is picked), or action with",
  '  --run "<orchid command>" for an owner-only command (--force, promote, release): the owner presses a button',
  "  and Orchid runs it as them. Never ask the owner to type a command; they are remote. One question per decision: give",
  '  --about <key> (e.g. landing:web) and --unblocks "<what>"; asking again with the same key, or restating #<n>, updates it.',
  '  Always recommend: --recommend <the answer you would pick> (an option, approve|reject, run|decline) --why "<one line>";',
  "  required for every kind but text. The owner usually takes it; it is shown first and never picked for them.",
  "  Orchid decides how each looks; do not describe buttons or reactions. Do not wait idle; carry on with other work.",
  '- To show the human a picture (a worker\'s UI screenshot, say), use `orchid image <file> --caption "..."` (add --question <id>',
  "  to put it beside a question). Tell workers they can too. Discord shows only what Orchid posts; your own text does not reach it.",
].join("\n");

describe("the orchestrator prompt follows the owner's interface (#495)", () => {
  it("with Discord off, says nothing of Discord, buttons or threads, and tells how the terminal owner answers", () => {
    const text = build(false);
    // `supervise --no-discord` is the command the owner runs; any other mention of Discord is wrong here.
    expect(text.replace(/supervise --no-discord/g, "")).not.toMatch(/discord/i);
    expect(text).not.toMatch(/button|reaction|thread|#inbox|presses/i);
    expect(text).not.toContain("they are remote");
    expect(text).toContain('Orchid prints each question there with\n  the exact command that answers it (`orchid question answer <n> "<answer>"`)');
    expect(text).toContain("never tell the owner to accept, approve or resume something without the command that does it");
    // The one path that works while agents run without Discord (src/cli/owner-confirm.ts): stop, run, start.
    expect(text).toContain("the owner stops Orchid (Ctrl+C), runs the command, and starts it again with `orchid supervise --no-discord`");
  });

  it("with Discord off, says a question that holds a command is refused, for every field the ledger checks (#503)", () => {
    const text = build(false);
    expect(text).toContain("Put no command in a question's text, options,\n  --recommend, --why or --unblocks: Orchid refuses that question");
    // The fields the prompt names, and the ones the ledger checks (from its own list): the same set, so
    // a field dropped from the checks, or added to them, fails here.
    const named = text.match(/Put no command in a question's ([^:]*): Orchid refuses that question/)![1]!.replace(/\s+/g, " ").split(/, | or /);
    const checked = Object.entries(OWNER_VISIBLE).filter(([, how]) => how === "checked").map(([field]) => field);
    expect(checked.map((f) => CHECKED_FLAG[f] ?? `(${f} has no line in CHECKED_FLAG)`).sort()).toEqual([...named].sort());
    // The --run rule as answer-how.ts prints it: plain words only (plainWord).
    expect(text).toContain("each word starts with a letter, or is a number or a flag, and\n  has no space inside");
    // Every example the prompt gives goes through the real path (ownerAction, as `question ask --run`
    // does, then plainWord, as answer-how.ts does), and must have the outcome the prompt states.
    const examples = [...text.matchAll(/`([^`]+)` (is printed|never is)/g)].map((m) => ({ line: m[1]!, printed: m[2] === "is printed" }));
    expect(examples.map((e) => e.printed).sort()).toEqual([false, true]);
    for (const { line, printed } of examples) {
      const { argv } = ownerAction(line);
      expect(argv.every(plainWord), line).toBe(printed);
    }
    const ledger = testLedger(path.join(tempDir(), "orchid.db"));
    const ask = (fields: Record<string, unknown>) => () => ledger.askQuestion({ text: "Which way?", kind: "choose", options: ["ship", "wait"], recommend: "wait", why: "it is ready", ...fields } as never);
    const command = "run orchid release minor";
    const cases: Record<string, Record<string, unknown>> = {
      text: { text: `Should we ${command}?` },
      options: { options: [command, "wait"] },
      recommended: { recommend: command },
      recommend_why: { why: `then ${command}` },
      unblocks: { unblocks: command },
    };
    for (const field of checked) {
      expect(cases[field], `no refusal case for ${field}`).toBeDefined();
      expect(ask(cases[field]!), field).toThrow(/^Refused: .* asks the owner to run a command/);
    }
    expect(ask({})).not.toThrow();
  });

  it("with Discord on, keeps the owner lines exactly as they were, and has none of the terminal guidance", () => {
    const text = build(true);
    expect(text).toContain(DISCORD_OWNER_LINES);
    expect(text).toContain("in the spike's thread");
    expect(text).not.toContain("Ctrl+C");
    expect(text).not.toContain("question answer <n>");
  });
});

describe("the prompt's Bash line comes from the judge's lists (#495)", () => {
  const programs = (text: string) => {
    const m = /- Bash runs only (.+) \(orchestratorBash in orchid\.config\.json\) and the read-only\n {2}(.+) \(with safe arguments/.exec(text);
    expect(m, "the Bash line").toBeTruthy();
    return { allowed: m![1]!.split(", "), readOnly: m![2]!.split(", ") };
  };

  for (const config of [DEFAULT_CONFIG, { ...DEFAULT_CONFIG, orchestratorBash: ["git", "make", "cargo"] }]) {
    it(`names exactly what the judge allows the orchestrator (orchestratorBash ${config.orchestratorBash.join(",")})`, () => {
      const { allowed, readOnly } = programs(build(true, config));
      expect(allowed).toEqual(bashPrograms(config, "orchestrator"));
      expect(readOnly).toEqual(READ_ONLY_NAMES);
      // The judge's own refusal lists the same programs.
      const d = decidePermission("Bash", { command: "node --version" }, {}, config);
      expect(!d.allow && d.reason).toContain(`Allowed: ${allowed.join(", ")}, and the read-only ${readOnly.join(", ")};`);
      // And it lets each through: every listed program with an argument, and `which` for a tool.
      for (const p of allowed) expect(decidePermission("Bash", { command: `${p} status` }, {}, config).allow, p).toBe(true);
      expect(decidePermission("Bash", { command: "which node" }, {}, config).allow).toBe(true);
    });
  }

  it("says to check for a tool with which, that versions and builds are a worker's job, and to run a doubtful command alone", () => {
    const text = build(false);
    expect(text).toContain("Check for a tool with `which <tool>`; versions, builds and installs are a worker's job (`orchid run <kind> --task <id> -- <command>`).");
    expect(text).toContain("Orchid refuses a whole line for one word, and then none of it runs: run a command on its own when it might be refused.");
  });
});

describe("a refused Bash line says none of it ran and names the word (#495)", () => {
  const line = "git status; ls; node --version; npm --version; which git";

  it("names the refused program, says nothing ran, and keeps a short hint for the owner", () => {
    const d = decidePermission("Bash", { command: line }, {}, DEFAULT_CONFIG);
    expect(d.allow).toBe(false);
    if (d.allow) return;
    expect(d.reason).toMatch(/^Orchid refused `node`, `npm`, so none of this line ran \(orchestrator\)/);
    expect(d.reason).toContain("The owner can add programs in orchid.config.json (orchestratorBash).");
    expect(d.alert).toMatch(/^Orchid refused `node`, `npm`, so none of this line ran \(orchestrator: `git status; ls; node --version/);
    expect(d.alert).toContain("orchestratorBash");
    expect(d.alert).not.toContain("Allowed:");
    expect(d.alert!.length).toBeLessThan(250);
  });

  it("names only a program that isn't allowed; a refused argument, variable or redirect keeps its own problem and no config hint", () => {
    for (const [command, problem] of [
      ["git log > out.txt", "`> out.txt` writes a file"],
      ["sed -i s/a/b/ x.md", "`sed -i s/a/b/ x.md`"],
      ["FOO=x git status", "`FOO=x` sets a variable"],
    ] as const) {
      const d = decidePermission("Bash", { command }, {}, DEFAULT_CONFIG);
      expect(d.allow, command).toBe(false);
      if (d.allow) continue;
      expect(d.reason, command).toMatch(/^Orchid refused this line, so none of it ran \(orchestrator\)/);
      expect(d.reason, command).not.toContain("orchestratorBash");
      expect(d.alert, command).toContain(problem);
      expect(d.alert, command).not.toContain("orchestratorBash");
    }
  });
});

describe("the first plan while the owner's answers wait to be applied (#495)", () => {
  function project() {
    const root = tempDir();
    return { ledger: testLedger(path.join(root, "orchid.db")), root };
  }

  it("says each answered question is answered, Orchid applies it shortly, and shows the drafting commands", () => {
    const { ledger } = project();
    const asked = askIntent(ledger, "app", { headings: [{ file: "ROADMAP.md", heading: "Parser" }], milestones: [], purpose: undefined }).asked;
    for (const q of asked) ledger.answerQuestion(q.id, "x", OWNER);
    const text = firstPlanSection(ledger, "orchid", 1).join("\n");
    const id = (kind: string) => asked.find((q) => q.agent_id === `intent:${kind}`)!.id;
    expect(text).toContain(`- Purpose: answered (question #${id("purpose")}), Orchid applies it shortly.`);
    expect(text).toContain(`- The owner's answer about the next release: answered (question #${id("release")}), Orchid applies it shortly.`);
    expect(text).not.toMatch(/not set yet|not given yet/);
    expect(text).toContain("Never apply an answer yourself.");
    for (const c of draftCommands("orchid")) expect(text).toContain(c);
  });

  /** A supervised project with the intent questions asked, and a way to wait until the supervisor read every event. */
  async function supervisedIntent() {
    const repo = tempRepo();
    const project = testProject(repo);
    const runner = new FakeSessionRunner();
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner, idleCheckMs: 5 });
    const { ledger } = project;
    const asked = askIntent(ledger, "app", { headings: [{ file: "ROADMAP.md", heading: "Parser" }], milestones: [], purpose: undefined }).asked;
    const q = (kind: string) => asked.find((x) => x.agent_id === `intent:${kind}`)!;
    const apply = (...kinds: string[]) => {
      for (const k of kinds) ledger.answerQuestion(q(k).id, k === "release" ? "Fix the crash on export" : `the ${k}`, OWNER);
      applyIntent(ledger, path.join(repo, "ROADMAP.md"), OWNER, "approvals");
    };
    const settled = async () => {
      const last = ledger.listEvents({}).at(-1)!.id;
      const start = Date.now();
      while (Number(ledger.getSetting("heal.lastEvent") ?? "0") < last) {
        if (Date.now() - start > 3000) throw new Error("the supervisor did not read the events");
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    const notices = () => runner.current!.received.filter((m) => m.includes("Draft the first plan now"));
    await supervisor.start();
    return { ledger, supervisor, q, apply, settled, notices };
  }

  it("tells the orchestrator to draft only once the release answer is applied, and only once", async () => {
    const t = await supervisedIntent();
    try {
      // The purpose applies on its own while the release answer is still awaited: the prompt still says wait, so no notice.
      t.apply("purpose");
      await t.settled();
      expect(t.notices()).toEqual([]);
      t.apply("release", "out-of-scope");
      await t.settled();
      expect(t.notices()).toHaveLength(1);
      expect(t.notices()[0]).toContain(`release (#${t.q("release").id}): Fix the crash on export`);
      for (const c of draftCommands("orchid")) expect(t.notices()[0]).toContain(c);
      // A later applied answer does not repeat it.
      t.ledger.logEvent("intent.applied", { kind: "purpose", text: "again", question: 99 }, "approvals");
      await t.settled();
      expect(t.notices()).toHaveLength(1);
    } finally {
      await t.supervisor.stop();
    }
  });

  it("sends no draft notice once a piece of the first plan exists", async () => {
    const t = await supervisedIntent();
    try {
      proposeGoal(t.ledger, { name: "Export" }, "orchestrator");
      t.apply("purpose", "release", "out-of-scope");
      await t.settled();
      expect(t.notices()).toEqual([]);
    } finally {
      await t.supervisor.stop();
    }
  });
});
