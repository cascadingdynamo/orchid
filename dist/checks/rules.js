/**
 * The rule shapes and defaults for `checks` in orchid.config.json. Kept apart from
 * checks.ts so the config module can import them without an import cycle.
 */
export const DEFAULT_CHECKS = {
    patterns: [],
    boundaries: [],
    streamBoundaries: true,
    duplicateMinLines: 8,
    requiredKinds: [],
};
/** Ready-made rules a project can copy into `checks.patterns`, from the look guards of a large UI project. */
export const PATTERN_PRESETS = {
    "raw-colour": {
        id: "raw-colour",
        pattern: String.raw `#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(`,
        paths: ["**/*.css", "**/*.tsx", "**/*.jsx"],
        exclude: ["**/tokens.css"],
        message: "Colours come from the design tokens (var(--…)), not raw values.",
    },
    "inline-svg": {
        id: "inline-svg",
        pattern: String.raw `<svg[\s>]`,
        paths: ["**/*.tsx", "**/*.jsx"],
        exclude: ["**/icons.tsx"],
        message: "Icons come from the icons module; don't draw an SVG in place.",
    },
    "inline-style": {
        id: "inline-style",
        pattern: String.raw `\bstyle=\{\{`,
        paths: ["**/*.tsx", "**/*.jsx"],
        message: "Style through the kit's classes and tokens, not an inline style object.",
    },
};
