import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guard (#538 class): an owner or orchestrator instruction says "resume" for a state that
 * `orchid resume` does not lift. `orchid resume` lifts only the pause; Idle, working-hours Idle and
 * Maintenance end with `orchid idle off` (or /orchid resume on Discord), which `idleLiftText` names.
 * This reads every line of src/ (comments aside) and fails on the vague "resume" wording, unless the
 * line is listed below with why it is about the pause, which `orchid resume` does lift.
 */

const ROOT = path.join(__dirname, "..", "..", "src");
const CLASS = /waits? for resume|waiting for resume|until resumed?\b|\b(?:you|owner)\s+resumes?\b(?! (?:Orchid|the orchestrator))|\bresume it\b|(?<!\/orchid resume to )turn Idle off|` resumes\./;
const COMMENT = /^\s*(?:\/\/|\*|\/\*)/;

/** Each allowed line: its file, text it holds, and why `orchid resume` (or /orchid resume) lifts what it speaks of. */
const ALLOWED: { file: string; holds: string; why: string }[] = [
  { file: "discord/control.ts", holds: 'description: "Stop all Claude use until you resume"', why: "/orchid pause's description: /orchid resume lifts a pause" },
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
}

describe("no instruction says 'resume' for a state `orchid resume` does not lift (#538)", () => {
  it("every match in src/ is a listed pause line", () => {
    const found: string[] = [];
    for (const file of files(ROOT)) {
      const rel = path.relative(ROOT, file).split(path.sep).join("/");
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (COMMENT.test(line) || !CLASS.test(line)) continue;
        if (!ALLOWED.some((a) => a.file === rel && line.includes(a.holds))) found.push(`${rel}: ${line.trim()}`);
      }
    }
    expect(found, "name the command that lifts it: idleLiftText (src/actors/idle.ts) for Idle, `orchid resume` steps for a pause").toEqual([]);
  });

  it("each allowed line still exists, so the list cannot hide a new one", () => {
    for (const a of ALLOWED) expect(readFileSync(path.join(ROOT, a.file), "utf8")).toContain(a.holds);
  });

  it("the pattern catches the class's wording and passes the fixed wording", () => {
    for (const bad of ["say it waits for resume", "until the owner resumes.", "or the owner resumes", "nothing runs until you resume", "then turn Idle off.", "`orchid idle off` resumes.", "it stays idle until resumed", "nothing starts until resume", "then resume it", "when you resume", "once you resume", "waiting for resume"]) expect(bad).toMatch(CLASS);
    for (const good of ["then send /orchid resume to turn Idle off.", "the owner lifts Idle with `orchid idle off`", "`orchid idle off` turns it off.", "when you resume Orchid, the paused work restarts"]) expect(good).not.toMatch(CLASS);
  });
});
