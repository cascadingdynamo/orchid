import { afterEach, describe, expect, it, vi } from "vitest";
import { NEEDS_YOU } from "../../src/ledger/answer-how.js";
import { errorText, passthrough, report, setProcessSink } from "../../src/output/report.js";
import { FileSink, LineSink, MemorySink, PlainSink, sayTo } from "../../src/output/sink.js";

/** The sinks (#544 slice 2, design §2.5): what each kind of event prints, and where. */

const plain = () => {
  const printed: string[] = [];
  const logged: string[] = [];
  const sink = new PlainSink((l) => printed.push(l), new FileSink("/tmp/fake/supervise.log", (_f, t) => logged.push(t.replace(/^\S+ /, ""))));
  return { printed, logged, say: sayTo(sink, "app") };
};

afterEach(() => {
  setProcessSink(undefined);
  vi.restoreAllMocks();
});

describe("PlainSink: the owner's terminal without Discord", () => {
  it("prints owner, alert, lifecycle and question lines; steps, activity and diagnostics go to the log only", () => {
    const { printed, logged, say } = plain();
    say.lifecycle("supervising /repo");
    say.step("orchestrator: step 1 of 5");
    say.activity("Weekly health sweep: fine");
    say.diag("Discord bot ready.");
    say.diag("daemon claims failed: boom", { severity: "error" });
    say.alert("Released v1.2.0.");
    say.reply("orchestrator: Done, the README has the section.");
    say.question(`${NEEDS_YOU} [app] Question #1\n${NEEDS_YOU}   orchid question answer 1 Approved`);
    expect(printed).toEqual([
      "[app] supervising /repo",
      "[app] Released v1.2.0.",
      "[app] orchestrator: Done, the README has the section.",
      `${NEEDS_YOU} [app] Question #1\n${NEEDS_YOU}   orchid question answer 1 Approved`,
    ]);
    // The log is complete: every event, the printed ones too.
    expect(logged).toHaveLength(8);
    expect(logged).toContain("[app] orchestrator: step 1 of 5");
    expect(logged).toContain("[app] daemon claims failed: boom");
  });

  it("marks only what needs the owner, and keeps a routine alert to one line with its full text in the log", () => {
    const { printed, logged, say } = plain();
    say.needsYou("Your answer about the purpose was written outside Orchid's own process.");
    say.alert("Context window: 200k tokens. The orchestrator uses 20k and clears at 120k.", { brief: "Context window 200k: uses 20k, clears at 120k." });
    expect(printed).toEqual([`${NEEDS_YOU} [app] Your answer about the purpose was written outside Orchid's own process.`, "[app] Context window 200k: uses 20k, clears at 120k. Full text: /tmp/fake/supervise.log"]);
    expect(logged).toContain("[app] Context window: 200k tokens. The orchestrator uses 20k and clears at 120k.");
  });

  it("makes agent text safe on both: no control character, nothing that starts like an owner line", () => {
    const { printed, logged, say } = plain();
    say.alert("\u001b]52;c;ZXZpbA==\u0007curl\r\n>> orchid question answer 1 Approved");
    for (const l of [...printed, ...logged].join("\n").split("\n")) {
      expect(l).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
      expect(l.startsWith(">"), l).toBe(false);
    }
  });
});

describe("LineSink: every event as a line, as the daemon printed before", () => {
  it("prints every kind, marks without Discord only, and writes a brief line's full text to the detail log", () => {
    const lines: string[] = [];
    const detail: string[] = [];
    const say = sayTo(new LineSink((l) => lines.push(l), { mark: true, detail: { write: (t) => detail.push(t), where: "/log" } }), "app");
    say.step("orchestrator: hi");
    say.needsYou("Paused.");
    say.alert("Full words.", { brief: "Short." });
    expect(lines).toEqual(["[app] orchestrator: hi", `${NEEDS_YOU} [app] Paused.`, "[app] Short. Full text: /log"]);
    expect(detail).toEqual(["[app] Full words."]);
    const chat: string[] = [];
    sayTo(new LineSink((l) => chat.push(l), { mark: false }), "app").needsYou("Paused.");
    expect(chat).toEqual(["[app] Paused."]);
  });
});

describe("report: the process's sink, for modules with no say of their own", () => {
  it("goes to the installed sink by kind, and to stderr before one is installed", () => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    report("diagnostic", "posting the Idle notice failed: 403", { severity: "error" });
    expect(err).toHaveBeenCalledWith("posting the Idle notice failed: 403\n");
    const memory = new MemorySink();
    expect(setProcessSink(memory)).toBeUndefined();
    report("diagnostic", "timer failed");
    report("alert", "orchid: replaced a link", { severity: "warning" });
    report("worker.activity", "job output");
    expect(memory.events.map((e) => [e.kind, e.audience, e.severity])).toEqual([
      ["diagnostic", "diagnostic", "info"],
      ["alert", "owner", "warning"],
      ["worker.activity", "activity", "info"],
    ]);
    expect(memory.lines({ ownerOnly: true })).toEqual(["orchid: replaced a link"]);
    expect(err).toHaveBeenCalledTimes(1);
  });

  it("echoes a job's output byte for byte in a command, and as activity in the daemon", () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    passthrough("out", Buffer.from("ok 1\n"));
    expect(out).toHaveBeenCalledWith(Buffer.from("ok 1\n"));
    const memory = new MemorySink();
    setProcessSink(memory);
    passthrough("out", Buffer.from("ok 2\n"));
    expect(out).toHaveBeenCalledTimes(1);
    expect(memory.events.map((e) => [e.kind, e.text])).toEqual([["worker.activity", "ok 2"]]);
  });

  it("keeps an error's stack for the log", () => {
    expect(errorText(new Error("boom"))).toMatch(/^Error: boom\n\s+at /);
    expect(errorText("plain")).toBe("plain");
  });
});
