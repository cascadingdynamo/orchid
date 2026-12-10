import { modelLabel } from "./label.js";
import { settingsModelOverride } from "./subagent.js";
import { ROLE_DEFAULTS, tierRank } from "./config.js";
import { AREAS_UNKNOWN } from "./critical.js";
/** The tier the top tier falls back to. */
export const BELOW_TOP = "strong";
export function pickModel(config, input) {
    const m = config.models;
    // Unset: exactly today's behaviour, one model for every session.
    if (!m)
        return config.model ? { model: config.model, reason: "the model setting", why: "the model setting" } : { reason: "Claude Code's default", why: "Claude Code's default" };
    const own = m.roles[input.role];
    let tier = own ?? ROLE_DEFAULTS[input.role];
    const steps = [`${own ? "owner override" : "role default"} (${input.role}: ${tier})`];
    let why = own ? `your ${input.role} setting` : `the ${input.role} default`;
    if (input.critical && tierRank(tier) < tierRank(m.floor)) {
        tier = m.floor;
        steps.push(`raised to the floor for ${input.critical} (${tier})`);
        why = input.critical === AREAS_UNKNOWN ? "raised, since Orchid can't tell which areas the work touches" : `raised for ${input.critical}`;
    }
    if (tier === "top" && !m.allowTop) {
        tier = BELOW_TOP;
        steps.push(`top tier is off, so ${tier}`);
        why = `${modelLabel(m.tiers.top)} is turned off in orchid.config.json`;
    }
    else if (tier === "top" && input.declinedTop) {
        tier = BELOW_TOP;
        steps.push(`the top tier declined this work before, so ${tier}`);
        why = `${modelLabel(m.tiers.top)} declined this work before`;
    }
    return { model: m.tiers[tier], ...(tier === "top" ? { fallbackModel: m.tiers[BELOW_TOP] } : {}), tier, reason: steps.join("; "), why };
}
/** What a spawn that names its own model is told while Orchid picks models per role. */
export const SPAWN_MODEL_REFUSAL = "Orchid: the model is picked per role; leave `model` out.";
/**
 * Why an Agent/Task call is refused while `models` is set, or undefined (#256). The orchestrator's
 * session forces subagents onto its own model (subagentModelEnv, src/models/subagent.ts), so a
 * definition that pins a lower one (claude-code-guide's haiku, a plugin reviewer's sonnet) doesn't
 * count. Two things are still refused: a spawn that names its own `model`, for the clear message;
 * and any spawn while a settings file's `env` would undo the force, since Claude Code applies that
 * over the session's environment. One rule for both places a spawn is judged: canUseTool
 * (decidePermission) and the PreToolUse hook. Without `models` a spawn keeps today's behaviour.
 */
export function spawnModelRefusal(config, tool, input, place) {
    if (!config.models || (tool !== "Agent" && tool !== "Task"))
        return undefined;
    if (input.model !== undefined)
        return SPAWN_MODEL_REFUSAL;
    const found = place ? settingsModelOverride(place.dirs, place.env, place.home) : undefined;
    return found ? settingsRefusal(found.key, found.file) : undefined;
}
/** What a spawn is told while a setting would move subagents off the orchestrator's model. */
export function settingsRefusal(key, file) {
    return file
        ? `Orchid: subagents run on the orchestrator's model, and ${key} in the env of ${file} would change that. Ask the owner to remove it.`
        : `Orchid: subagents run on the orchestrator's model, and this session's environment doesn't hold them to it (${key}). A settings file may set it; once it's removed, the next session picks that up.`;
}
