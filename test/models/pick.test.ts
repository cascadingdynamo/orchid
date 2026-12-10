import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig, type OrchidConfig } from "../../src/config.js";
import { DEFAULT_TIERS, MODEL_ROLES, ROLE_DEFAULTS } from "../../src/models/config.js";
import { pickModel } from "../../src/models/pick.js";
import { tempDir } from "../helpers.js";

function load(raw: unknown): OrchidConfig {
  const root = tempDir();
  writeFileSync(path.join(root, "orchid.config.json"), JSON.stringify(raw));
  return loadConfig(root);
}

describe("models config (#256)", () => {
  it("is off when unset, so the config is exactly what it was", () => {
    expect(load({}).models).toBeUndefined();
    expect(DEFAULT_CONFIG.models).toBeUndefined();
  });

  it("fills the tier map, roles, floor and top switch from defaults", () => {
    expect(load({ models: {} }).models).toEqual({ tiers: DEFAULT_TIERS, roles: {}, floor: "strong", criticalAreas: [], allowTop: false });
  });

  it("maps tiers to model ids in one place: a new lineup is a config change", () => {
    const c = load({ models: { tiers: { standard: "claude-sonnet-9" } } });
    expect(c.models!.tiers).toEqual({ ...DEFAULT_TIERS, standard: "claude-sonnet-9" });
    expect(pickModel(c, { role: "implementer" }).model).toBe("claude-sonnet-9");
  });

  it("refuses unknown tiers, roles, floors and kinds of value, naming the fix", () => {
    expect(() => load({ models: { tiers: { huge: "x" } } })).toThrow(/models.tiers.huge is not a tier/);
    expect(() => load({ models: { tiers: { small: "" } } })).toThrow(/models.tiers.small must be a model name/);
    expect(() => load({ models: { roles: { painter: "small" } } })).toThrow(/models.roles.painter is not a role/);
    expect(() => load({ models: { roles: { implementer: "giant" } } })).toThrow(/models.roles.implementer must be one of small, standard, strong, top/);
    expect(() => load({ models: { floor: "top" } })).toThrow(/models.floor must be small, standard or strong/);
    expect(() => load({ models: { allowTop: "yes" } })).toThrow(/models.allowTop must be true or false/);
    expect(() => load({ models: { criticalAreas: "release" } })).toThrow(/models.criticalAreas must be a list of area names/);
    expect(() => load({ models: [] })).toThrow(/models must be an object/);
  });

  it("refuses model and models together: both would pick the orchestrator's model", () => {
    expect(() => load({ model: "opus", models: {} })).toThrow(/"model" and "models" both pick/);
  });
});

describe("pickModel (#256)", () => {
  it("unset config is today's behaviour: the model setting, or Claude Code's default", () => {
    expect(pickModel(DEFAULT_CONFIG, { role: "implementer" })).toEqual({ reason: "Claude Code's default", why: "Claude Code's default" });
    expect(pickModel({ ...DEFAULT_CONFIG, model: "claude-opus-5" }, { role: "orchestrator", critical: "high-risk work" })).toEqual({ model: "claude-opus-5", reason: "the model setting", why: "the model setting" });
  });

  it("gives every role its default tier", () => {
    const c = load({ models: {} });
    for (const role of MODEL_ROLES) {
      const s = pickModel(c, { role });
      expect(s.tier).toBe(ROLE_DEFAULTS[role]);
      expect(s.model).toBe(DEFAULT_TIERS[ROLE_DEFAULTS[role]]);
      expect(s.reason).toBe(`role default (${role}: ${ROLE_DEFAULTS[role]})`);
    }
  });

  it("takes the owner's override for a role", () => {
    const c = load({ models: { roles: { verifier: "small", orchestrator: "standard" } } });
    expect(pickModel(c, { role: "verifier" })).toEqual({ model: "haiku", tier: "small", reason: "owner override (verifier: small)", why: "your verifier setting" });
    expect(pickModel(c, { role: "orchestrator" }).model).toBe("sonnet");
    expect(pickModel(c, { role: "implementer" }).reason).toBe("role default (implementer: standard)");
  });

  it("raises critical work to the floor even when the config asks for less", () => {
    const c = load({ models: { roles: { implementer: "small", reviewer: "small" } } });
    expect(pickModel(c, { role: "implementer", critical: "high-risk work" })).toEqual({ model: "opus", tier: "strong", reason: "owner override (implementer: small); raised to the floor for high-risk work (strong)", why: "raised for high-risk work" });
    expect(pickModel(c, { role: "reviewer", critical: "release work" }).tier).toBe("strong");
    // Not critical: the override stands.
    expect(pickModel(c, { role: "implementer" }).tier).toBe("small");
  });

  it("keeps a higher tier than the floor as it is", () => {
    const c = load({ models: { floor: "standard" } });
    expect(pickModel(c, { role: "blind-reviewer", critical: "a blind review" })).toEqual({ model: "opus", tier: "strong", reason: "role default (blind-reviewer: strong)", why: "the blind-reviewer default" });
  });

  it("uses the top tier only when it is on, with the next tier as the fallback", () => {
    const off = load({ models: { roles: { "blind-reviewer": "top" } } });
    expect(pickModel(off, { role: "blind-reviewer" })).toEqual({ model: "opus", tier: "strong", reason: "owner override (blind-reviewer: top); top tier is off, so strong", why: "Fable is turned off in orchid.config.json" });
    const on = load({ models: { roles: { "blind-reviewer": "top" }, allowTop: true } });
    expect(pickModel(on, { role: "blind-reviewer" })).toEqual({ model: "fable", fallbackModel: "opus", tier: "top", reason: "owner override (blind-reviewer: top)", why: "your blind-reviewer setting" });
    // Plain strong work does not move up when the top tier is turned on.
    expect(pickModel(on, { role: "orchestrator" }).tier).toBe("strong");
  });

  it("starts work the top tier declined on the next tier, never below the floor", () => {
    const on = load({ models: { roles: { implementer: "top" }, allowTop: true } });
    const s = pickModel(on, { role: "implementer", critical: "high-risk work", declinedTop: true });
    expect(s).toEqual({ model: "opus", tier: "strong", reason: "owner override (implementer: top); the top tier declined this work before, so strong", why: "Fable declined this work before" });
  });
});

describe("the SDK options for a session's model (#256)", () => {
  it("passes the model and the top tier's fallback, and nothing when unset", async () => {
    const { sdkOptions } = await import("../../src/supervisor/sdk.js");
    const base = { cwd: "/r", sessionId: "s", systemPromptAppend: "", firstMessage: "", env: {} };
    const unset = sdkOptions(base);
    expect(unset.model).toBeUndefined();
    expect(unset.fallbackModel).toBeUndefined();
    const top = sdkOptions({ ...base, model: "fable", fallbackModel: "opus" });
    expect(top).toMatchObject({ model: "fable", fallbackModel: "opus" });
  });
});

describe("plain words for the owner (#256 review)", () => {
  it("never shows a raw refusal category; a known one is said plainly, an unknown one left out", async () => {
    const { declinedText } = await import("../../src/models/label.js");
    expect(declinedText("fable", "cyber")).toBe("Fable declined this work as security-sensitive");
    expect(declinedText("fable", "new-thing")).toBe("Fable declined this work");
    expect(declinedText("claude-opus-5-5", null)).toBe("Opus 5.5 declined this work");
  });
});
