/**
 * Model choice per role (#256), kept apart so config.ts loads it without a cycle. Models are named
 * by capability tier; the tiers map to model names here, in one place, so a new lineup is a config
 * change. Unset (no `models` key) means today's behaviour: every session runs on the `model`
 * setting, or Claude Code's default (docs/decisions/2026-12-08-models-per-role.md).
 */
/** The ladder, weakest first. `top` is optional and off by default. */
export const TIERS = ["small", "standard", "strong", "top"];
/** Tiers a floor may name: a floor must hold when the top tier declines, so it is never `top`. */
export const FLOOR_TIERS = ["small", "standard", "strong"];
/** The roles a session runs as: the orchestrator, and the worker types of Orchid's plugin (plugin/agents). */
export const MODEL_ROLES = ["orchestrator", "implementer", "reviewer", "verifier", "diagnoser", "blind-reviewer"];
/** Claude Code's aliases follow each family's newest model, so the defaults need no update for a new release. */
export const DEFAULT_TIERS = { small: "haiku", standard: "sonnet", strong: "opus", top: "fable" };
/**
 * Starting preferences per role (the owner's guideline table on #242): planning and orchestration,
 * investigating failures and blind reviews on the strong tier; implementing, reviewing and
 * verifying on the standard tier. Never the top tier: the owner opts work into it.
 */
export const ROLE_DEFAULTS = {
    orchestrator: "strong",
    implementer: "standard",
    reviewer: "standard",
    verifier: "standard",
    diagnoser: "strong",
    "blind-reviewer": "strong",
};
export const DEFAULT_MODELS = { tiers: DEFAULT_TIERS, roles: {}, floor: "strong", criticalAreas: [], allowTop: false };
/** The tier's place on the ladder. */
export const tierRank = (t) => TIERS.indexOf(t);
const isTier = (v) => TIERS.includes(v);
const plainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
/** The models section, checked; undefined when the config has none. Throws with the key and the fix. */
export function modelsConfig(raw, file, model) {
    if (raw === undefined)
        return undefined;
    if (!plainObject(raw))
        throw new Error(`${file}: models must be an object, such as {"roles": {"implementer": "standard"}}.`);
    if (model !== undefined)
        throw new Error(`${file}: "model" and "models" both pick the orchestrator's model. Remove "model", and set models.roles.orchestrator to a tier if you want another one.`);
    const tiers = { ...DEFAULT_TIERS };
    if (raw.tiers !== undefined) {
        if (!plainObject(raw.tiers))
            throw new Error(`${file}: models.tiers must map tiers (${TIERS.join(", ")}) to model names.`);
        for (const [k, v] of Object.entries(raw.tiers)) {
            if (!isTier(k))
                throw new Error(`${file}: models.tiers.${k} is not a tier. The tiers are ${TIERS.join(", ")}.`);
            if (typeof v !== "string" || !v.trim())
                throw new Error(`${file}: models.tiers.${k} must be a model name, such as "sonnet" or "claude-sonnet-5".`);
            tiers[k] = v.trim();
        }
    }
    const roles = {};
    if (raw.roles !== undefined) {
        if (!plainObject(raw.roles))
            throw new Error(`${file}: models.roles must map roles (${MODEL_ROLES.join(", ")}) to tiers.`);
        for (const [k, v] of Object.entries(raw.roles)) {
            if (!MODEL_ROLES.includes(k))
                throw new Error(`${file}: models.roles.${k} is not a role. The roles are ${MODEL_ROLES.join(", ")}.`);
            if (!isTier(v))
                throw new Error(`${file}: models.roles.${k} must be one of ${TIERS.join(", ")}.`);
            roles[k] = v;
        }
    }
    const floor = raw.floor ?? DEFAULT_MODELS.floor;
    if (!FLOOR_TIERS.includes(floor))
        throw new Error(`${file}: models.floor must be small, standard or strong (the top tier can decline work, so it is never a floor).`);
    const allowTop = raw.allowTop ?? false;
    if (typeof allowTop !== "boolean")
        throw new Error(`${file}: models.allowTop must be true or false.`);
    const criticalAreas = raw.criticalAreas ?? [];
    if (!Array.isArray(criticalAreas) || criticalAreas.some((a) => typeof a !== "string"))
        throw new Error(`${file}: models.criticalAreas must be a list of area names from docs/doc-map.json, such as ["sandbox"].`);
    return { tiers, roles, floor: floor, criticalAreas: criticalAreas, allowTop };
}
