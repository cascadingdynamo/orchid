/** Identity settings, kept apart from identity.ts so config.ts can load them without a cycle (#109). */
export const DEFAULT_IDENTITY = {
    ui: ["**/*.css", "**/*.scss", "**/*.less", "**/*.tsx", "**/*.jsx", "**/*.vue", "**/*.svelte", "**/*.html"],
    lookTests: [],
    screenshots: "strict",
};
export function identityConfig(raw) {
    const c = { ...DEFAULT_IDENTITY, ...(raw ?? {}) };
    if (!["strict", "always", "off"].includes(c.screenshots))
        throw new Error("identity.screenshots must be strict, always or off");
    for (const k of ["ui", "lookTests"])
        if (!Array.isArray(c[k]))
            throw new Error(`identity.${k} must be a list`);
    return c;
}
