/** Health metric settings, kept apart from health.ts so config.ts can load them without a cycle. */
export const METRICS = ["fileLines", "complexity", "duplication", "coverage", "lintErrors", "lintWarnings", "typeErrors"];
/** Behavioural metrics may block; the rest are vanity metrics and warn unless health.blockVanity. */
export const BEHAVIOURAL = new Set(["lintErrors", "typeErrors"]);
/**
 * Build output, vendored and generated files: never measured, and never the subject or the corpus
 * of the code checks (duplicates, patterns, modularity). Orchid commits its own dist/. The folders
 * count at any depth (a workspace package's dist/), as the reuse catalog's walk already skips them.
 */
export const GENERATED_OUTPUT = ["**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**", "**/*.min.js", "**/*.d.ts", "**/generated/**"];
export const DEFAULT_HEALTH = {
    baseline: "orchid.health.json",
    blockVanity: false,
    include: String.raw `\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|c|cc|cpp|h|hpp|cs|vue|svelte)$`,
    exclude: [...GENERATED_OUTPUT],
    metrics: {
        fileLines: { on: false, budget: 400 },
        complexity: { on: false, budget: 15, pattern: String.raw `(?<file>[\w./-]+\.\w+)\S*\s.*?complexity of (?<value>\d+)` },
        duplication: { on: false, budget: 0 },
        coverage: { on: false, budget: 80, summary: "coverage/coverage-summary.json", minLines: 200 },
        lintErrors: { on: false, budget: 0, command: "npm run lint" },
        lintWarnings: { on: false, budget: 0, command: "npm run lint" },
        typeErrors: { on: false, budget: 0, command: "npx tsc --noEmit" },
    },
};
export function healthConfig(raw) {
    const metrics = { ...DEFAULT_HEALTH.metrics };
    for (const [k, v] of Object.entries(raw?.metrics ?? {})) {
        if (!METRICS.includes(k))
            throw new Error(`orchid.config.json: health.metrics.${k} is not a metric (${METRICS.join(", ")})`);
        metrics[k] = { ...DEFAULT_HEALTH.metrics[k], ...v };
    }
    return { ...DEFAULT_HEALTH, ...(raw ?? {}), metrics };
}
