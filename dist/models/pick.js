import { modelLabel } from "./label.js";
import { ROLE_DEFAULTS, tierRank } from "./config.js";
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
        why = input.critical;
    }
    if (tier === "top" && !m.allowTop) {
        tier = BELOW_TOP;
        steps.push(`top tier is off, so ${tier}`);
        why = "the top tier is off";
    }
    else if (tier === "top" && input.declinedTop) {
        tier = BELOW_TOP;
        steps.push(`the top tier declined this work before, so ${tier}`);
        why = `${modelLabel(m.tiers.top)} declined this work before`;
    }
    return { model: m.tiers[tier], ...(tier === "top" ? { fallbackModel: m.tiers[BELOW_TOP] } : {}), tier, reason: steps.join("; "), why };
}
/** What a spawn that names its own model is told while Orchid picks models per role. */
export const SPAWN_MODEL_REFUSAL = "Orchid picks the model per role; leave `model` out.";
/**
 * Why an Agent/Task call is refused for its `model` input, or undefined (#256 review). The SDK lets
 * a spawn's `model` override the agent's frontmatter and the default, so while `models` is set a
 * spawn that names one could run a role, a blind reviewer among them, below its floor. One rule for
 * both places a spawn is judged: canUseTool (decidePermission) and the PreToolUse hook. Without
 * `models` a spawn keeps today's behaviour.
 */
export function spawnModelRefusal(config, tool, input) {
    if (!config.models || (tool !== "Agent" && tool !== "Task"))
        return undefined;
    return input.model === undefined ? undefined : SPAWN_MODEL_REFUSAL;
}
