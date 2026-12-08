import { ROLE_DEFAULTS, tierRank } from "./config.js";
/** The tier the top tier falls back to. */
const BELOW_TOP = "strong";
export function pickModel(config, input) {
    const m = config.models;
    // Unset: exactly today's behaviour, one model for every session.
    if (!m)
        return config.model ? { model: config.model, reason: "the model setting" } : { reason: "Claude Code's default" };
    const own = m.roles[input.role];
    let tier = own ?? ROLE_DEFAULTS[input.role];
    const why = [`${own ? "owner override" : "role default"} (${input.role}: ${tier})`];
    if (input.critical && tierRank(tier) < tierRank(m.floor)) {
        tier = m.floor;
        why.push(`raised to the floor for ${input.critical} (${tier})`);
    }
    if (tier === "top" && !m.allowTop) {
        tier = BELOW_TOP;
        why.push(`top tier is off, so ${tier}`);
    }
    else if (tier === "top" && input.declinedTop) {
        tier = BELOW_TOP;
        why.push(`the top tier declined this work before, so ${tier}`);
    }
    return { model: m.tiers[tier], ...(tier === "top" ? { fallbackModel: m.tiers[BELOW_TOP] } : {}), tier, reason: why.join("; ") };
}
