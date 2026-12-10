/**
 * Model choice per role (#256), kept apart so config.ts loads it without a cycle. Models are named
 * by capability tier; the tiers map to model names here, in one place, so a new lineup is a config
 * change. Unset (no `models` key) means today's behaviour: every session runs on the `model`
 * setting, or Claude Code's default (docs/decisions/2026-12-08-models-per-role.md).
 */

/** The ladder, weakest first. `top` is optional and off by default. */
export const TIERS = ["small", "standard", "strong", "top"] as const;
export type Tier = (typeof TIERS)[number];

/** Tiers a floor may name: a floor must hold when the top tier declines, so it is never `top`. */
export const FLOOR_TIERS = ["small", "standard", "strong"] as const satisfies readonly Tier[];

/** The roles a session runs as: the orchestrator, and the worker types of Orchid's plugin (plugin/agents). */
export const MODEL_ROLES = ["orchestrator", "implementer", "reviewer", "verifier", "diagnoser", "blind-reviewer"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

export interface ModelsConfig {
  /** The model name (an alias Claude Code knows, or a full model id) for each tier. */
  tiers: Record<Tier, string>;
  /** The owner's tier per role, over ROLE_DEFAULTS. */
  roles: Partial<Record<ModelRole, Tier>>;
  /** Critical work (security, release, high risk, blind reviews) never runs below this tier. */
  floor: (typeof FLOOR_TIERS)[number];
  /** More area names (docs/doc-map.json) whose work counts as critical, beyond the before-merge ones. */
  criticalAreas: string[];
  /** The top tier runs only when this is on. Off, the ladder ends at `strong`. */
  allowTop: boolean;
}

/** Claude Code's aliases follow each family's newest model, so the defaults need no update for a new release. */
export const DEFAULT_TIERS: Record<Tier, string> = { small: "haiku", standard: "sonnet", strong: "opus", top: "fable" };

/**
 * Starting preferences per role (the owner's guideline table on #242): planning and orchestration,
 * investigating failures and blind reviews on the strong tier; implementing, reviewing and
 * verifying on the standard tier. Never the top tier: the owner opts work into it.
 */
export const ROLE_DEFAULTS: Record<ModelRole, Tier> = {
  orchestrator: "strong",
  implementer: "standard",
  reviewer: "standard",
  verifier: "standard",
  diagnoser: "strong",
  "blind-reviewer": "strong",
};

export const DEFAULT_MODELS: ModelsConfig = { tiers: DEFAULT_TIERS, roles: {}, floor: "strong", criticalAreas: [], allowTop: false };

/** The tier's place on the ladder. */
export const tierRank = (t: Tier): number => TIERS.indexOf(t);

const isTier = (v: unknown): v is Tier => (TIERS as readonly unknown[]).includes(v);
const plainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The models section, checked; undefined when the config has none. Throws with the key and the fix. */
export function modelsConfig(raw: unknown, file: string, model: unknown): ModelsConfig | undefined {
  if (raw === undefined) return undefined;
  if (!plainObject(raw)) throw new Error(`${file}: models must be an object, such as {"roles": {"implementer": "standard"}}.`);
  if (model !== undefined) throw new Error(`${file}: "model" and "models" both pick the orchestrator's model. Remove "model", and set models.roles.orchestrator to a tier if you want another one.`);
  const tiers = { ...DEFAULT_TIERS };
  if (raw.tiers !== undefined) {
    if (!plainObject(raw.tiers)) throw new Error(`${file}: models.tiers must map tiers (${TIERS.join(", ")}) to model names.`);
    for (const [k, v] of Object.entries(raw.tiers)) {
      if (!isTier(k)) throw new Error(`${file}: models.tiers.${k} is not a tier. The tiers are ${TIERS.join(", ")}.`);
      if (typeof v !== "string" || !v.trim()) throw new Error(`${file}: models.tiers.${k} must be a model name, such as "sonnet" or "claude-sonnet-5".`);
      tiers[k] = v.trim();
    }
  }
  const roles: ModelsConfig["roles"] = {};
  if (raw.roles !== undefined) {
    if (!plainObject(raw.roles)) throw new Error(`${file}: models.roles must map roles (${MODEL_ROLES.join(", ")}) to tiers.`);
    for (const [k, v] of Object.entries(raw.roles)) {
      if (!(MODEL_ROLES as readonly string[]).includes(k)) throw new Error(`${file}: models.roles.${k} is not a role. The roles are ${MODEL_ROLES.join(", ")}.`);
      if (!isTier(v)) throw new Error(`${file}: models.roles.${k} must be one of ${TIERS.join(", ")}.`);
      roles[k as ModelRole] = v;
    }
  }
  const floor = raw.floor ?? DEFAULT_MODELS.floor;
  if (!(FLOOR_TIERS as readonly unknown[]).includes(floor)) throw new Error(`${file}: models.floor must be small, standard or strong (the top tier can decline work, so it is never a floor).`);
  const allowTop = raw.allowTop ?? false;
  if (typeof allowTop !== "boolean") throw new Error(`${file}: models.allowTop must be true or false.`);
  const criticalAreas = raw.criticalAreas ?? [];
  if (!Array.isArray(criticalAreas) || criticalAreas.some((a) => typeof a !== "string")) throw new Error(`${file}: models.criticalAreas must be a list of area names from docs/doc-map.json, such as ["sandbox"].`);
  return { tiers, roles, floor: floor as ModelsConfig["floor"], criticalAreas: criticalAreas as string[], allowTop };
}
