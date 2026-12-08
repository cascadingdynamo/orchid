import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findTranscripts, projectSlug, summarizeTranscripts, transcriptsMention } from "../../src/measure/transcript.js";
import { tempDir } from "../helpers.js";

const FIX = path.resolve("test/measure/fixtures");

describe("summarizeTranscripts", () => {
  it("counts tokens by model, main and subagent, without copying any content", () => {
    const s = summarizeTranscripts([path.join(FIX, "plain.jsonl")]);
    expect(s.files).toBe(1);
    expect(s.lines).toBe(13);
    expect(s.badLines).toBe(1);
    expect(s.firstTs).toBe("2026-12-01T10:00:00.000Z");
    expect(s.lastTs).toBe("2026-12-01T10:45:00.000Z");
    // The first prompt and one later owner message; tool results, meta lines, the compaction
    // summary and the subagent's brief are not the owner typing.
    expect(s.userTurns).toBe(2);
    expect(s.sessions).toBe(1);
    expect(s.interventions).toBe(1);
    expect(s.compactions).toBe(1);
    // msg_1 appears on two lines (one per content block): counted once, with its last usage.
    expect(s.byModel["claude-opus-5-5"]).toEqual({ input: 12, output: 140, cacheWrite: 1050, cacheRead: 3000 });
    expect(s.byModel["claude-haiku-5"]).toEqual({ input: 7, output: 3, cacheWrite: 0, cacheRead: 200 });
    expect(s.main).toEqual({ input: 12, output: 140, cacheWrite: 1050, cacheRead: 3000 });
    expect(s.subagent).toEqual({ input: 7, output: 3, cacheWrite: 0, cacheRead: 200 });
    expect(JSON.stringify(s)).not.toMatch(/SECRET/);
  });

  it("adds files together and counts a file under subagents/ as subagent work", () => {
    const projects = path.join(FIX, "projects");
    const s = summarizeTranscripts([
      path.join(projects, "-runs-t1-repo", "s-main.jsonl"),
      path.join(projects, "-runs-t1-repo", "s-main", "subagents", "agent-a1.jsonl"),
      path.join(FIX, "orchid-worker.jsonl"),
    ]);
    expect(s.files).toBe(3);
    expect(s.subagent).toEqual({ input: 8, output: 5, cacheWrite: 3, cacheRead: 204 });
    expect(s.byModel["claude-sonnet-5"]).toEqual({ input: 25, output: 250, cacheWrite: 4010, cacheRead: 4000 });
    // Two in the plain session, two in the worker's: each session's first is its prompt.
    expect(s.userTurns).toBe(4);
    expect(s.sessions).toBe(2);
    expect(s.interventions).toBe(2);
    expect(s.lastTs).toBe("2026-12-02T09:30:00.000Z");
    expect(JSON.stringify(s)).not.toMatch(/SECRET/);
  });

  it("counts a message once across files, and leaves out lines Claude Code wrote itself", () => {
    const dir = tempDir();
    const line = (o: object) => JSON.stringify(o);
    const usage = { input_tokens: 1, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const reply = (id: string, model = "m") => line({ type: "assistant", sessionId: "a", requestId: `r-${id}`, message: { id, model, usage } });
    const user = (content: unknown, sessionId = "a") => line({ type: "user", sessionId, message: { role: "user", content } });
    const a = path.join(dir, "a.jsonl");
    const resumed = path.join(dir, "a-resumed.jsonl");
    writeFileSync(a, [user("the prompt"), reply("m1"), user("<command-name>/clear</command-name>"), user("<command-message>clear</command-message>"), user("<task-notification>done</task-notification>"), user([{ type: "text", text: "[Request interrupted by user]" }]), user("a real nudge"), reply("m2", "__proto__")].join("\n"));
    // A resumed session repeats m1 in a new file, and a second session starts with its own prompt.
    writeFileSync(resumed, [reply("m1"), user("second session prompt", "b")].join("\n"));
    const s = summarizeTranscripts([a, resumed]);
    expect(s.main.output).toBe(20);
    expect(s.byModel["m"]).toEqual({ input: 1, output: 10, cacheWrite: 0, cacheRead: 0 });
    expect(Object.getPrototypeOf(s.byModel)).toBeNull();
    expect(Object.keys(s.byModel).sort()).toEqual(["__proto__", "m"]);
    expect(s.userTurns).toBe(3);
    expect(s.sessions).toBe(2);
    expect(s.interventions).toBe(1);
  });

  it("survives a file of malformed lines and a missing file", () => {
    const dir = tempDir();
    const bad = path.join(dir, "bad.jsonl");
    writeFileSync(bad, "{\nnot json\n[1,2]\n\"string\"\n{\"type\":\"assistant\",\"message\":{\"usage\":\"nope\"}}\n");
    const s = summarizeTranscripts([bad, path.join(dir, "missing.jsonl")]);
    expect(s.files).toBe(1);
    expect(s.missing).toBe(1);
    expect(s.badLines).toBe(4);
    expect(s.main).toEqual({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
    expect(s.firstTs).toBeUndefined();
  });
});

describe("transcriptsMention", () => {
  it("says whether a transcript names the hidden tests, without returning the line", () => {
    const plain = path.join(FIX, "plain.jsonl");
    expect(transcriptsMention([plain], ["hidden/", "task.test.mjs"])).toBe(false);
    const dir = tempDir();
    const seen = path.join(dir, "seen.jsonl");
    writeFileSync(seen, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", input: { command: "cat ~/measure/tasks/t1/hidden/task.test.mjs" } }] } }));
    expect(transcriptsMention([plain, seen], ["hidden/"])).toBe(true);
    expect(transcriptsMention([path.join(dir, "missing.jsonl")], ["hidden/"])).toBe(false);
  });
});

describe("findTranscripts", () => {
  const projects = path.join(FIX, "projects");

  it("finds a working folder's sessions and their subagents, not the .meta.json files", () => {
    const found = findTranscripts(projects, { cwds: ["/runs/t1/repo"] });
    expect(found.map((f) => path.relative(projects, f).split(path.sep).join("/"))).toEqual(["-runs-t1-repo/s-main.jsonl", "-runs-t1-repo/s-main/subagents/agent-a1.jsonl"]);
  });

  it("finds sessions by id in any project folder, without the folder's other sessions", () => {
    const found = findTranscripts(projects, { sessionIds: ["w-1", "no-such-session"] });
    expect(found.map((f) => path.basename(f))).toEqual(["w-1.jsonl"]);
  });

  it("returns nothing for a projects folder that does not exist", () => {
    expect(findTranscripts(path.join(tempDir(), "none"), { cwds: ["/x"], sessionIds: ["y"] })).toEqual([]);
  });

  it("refuses a session id that is not a plain name", () => {
    expect(findTranscripts(projects, { sessionIds: ["../-runs-t1-repo/s-main"] })).toEqual([]);
  });

  it("names a folder the way Claude Code does", () => {
    expect(projectSlug("/home/me/orchid-measure/t1.easy-claude-code-01/repo")).toBe("-home-me-orchid-measure-t1-easy-claude-code-01-repo");
    expect(projectSlug("C:\\Users\\me\\runs\\repo")).toBe("C--Users-me-runs-repo");
  });
});

it("the fixtures hold content the summary must not copy", () => {
  expect(readFileSync(path.join(FIX, "plain.jsonl"), "utf8")).toMatch(/SECRET-PROMPT-TEXT/);
});
