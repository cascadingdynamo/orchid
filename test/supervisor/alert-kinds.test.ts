import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { setPaused } from "../../src/actors/pause.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { FakeSessionRunner } from "../../src/supervisor/fake.js";
import { ALERT_KINDS, type AlertKind, type AlertOptions } from "../../src/supervisor/supervisor.js";
import { tempRepo, testProject } from "../helpers.js";
import { testSupervisor } from "../test-supervisor.js";

/**
 * #503: whether an alert needs the owner (the terminal's NEEDS_YOU mark) is decided by its kind, in
 * one table, never per call site. This guard keeps every alert classified: a new one cannot reach the
 * owner without saying whether they have to act.
 */
const source = readFileSync(path.resolve("src/supervisor/supervisor.ts"), "utf8");

describe("every supervisor alert is classified by its kind (#503)", () => {
  it("each kind is either needs-you or information", () => {
    for (const [kind, c] of Object.entries(ALERT_KINDS)) expect(["needs-you", "information"], kind).toContain(c);
  });

  it("what stops work until the owner acts, or needs their check, is needs-you", () => {
    const needs: AlertKind[] = ["halt", "paused", "budgetStop", "limitOverButPaused", "orchestratorSandboxFailed", "mainCheckoutChanged", "decisionsNotHeard"];
    for (const k of needs) expect(ALERT_KINDS[k], k).toBe("needs-you");
    expect(Object.entries(ALERT_KINDS).filter(([, c]) => c === "needs-you").map(([k]) => k).sort()).toEqual([...needs].sort());
  });

  it("only Supervisor.alert emits an alert, and every call names a kind from the table", () => {
    // The one emit is inside alert(); any other would bypass the classification.
    expect(source.match(/emit\(\s*"alert"/g)).toHaveLength(1);
    expect(source).toMatch(/private alert\(kind: AlertKind, text: string[^)]*\): void \{\n\s+this\.emit\("alert"/);
    const used = new Set([...source.matchAll(/this\.alert\(\s*"(\w+)"/g), ...source.matchAll(/this\.alertOnce\([^;]*?,\s*"(\w+)",/g)].map((m) => m[1]!));
    expect(used.size).toBeGreaterThan(10);
    for (const k of used) expect(Object.keys(ALERT_KINDS), k).toContain(k);
    // Every kind in the table is used, so the table describes what the supervisor actually says.
    for (const k of Object.keys(ALERT_KINDS)) expect([...used], k).toContain(k);
    // No call site sets the mark itself: the one place is alert(), from the table.
    expect(source.match(/needsYou:\s*true/g)).toHaveLength(1);
  });

  it("an alert carries its kind, and the mark exactly when the kind needs the owner", async () => {
    const project = testProject(tempRepo());
    setPaused(project.ledger, true);
    project.ledger.startSession("stale", "orchestrator");
    const supervisor = testSupervisor({ project, config: DEFAULT_CONFIG, runner: new FakeSessionRunner(), checkpointTimeoutMs: 500, restartDelayMs: 5, idleCheckMs: 10, terminal: true });
    const seen: { text: string; o?: AlertOptions }[] = [];
    supervisor.on({ alert: (text, o) => seen.push({ text, o }) });
    await supervisor.start();
    expect(seen.length).toBeGreaterThan(0);
    for (const { text, o } of seen) {
      expect(o?.kind, text).toBeDefined();
      expect(!!o?.needsYou, text).toBe(ALERT_KINDS[o!.kind!] === "needs-you");
    }
    expect(seen.find((a) => a.o?.kind === "paused")?.o?.needsYou).toBe(true);
  });
});
