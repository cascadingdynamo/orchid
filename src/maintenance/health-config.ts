/** Health metric settings, kept apart from health.ts so config.ts can load them without a cycle. */

export type MetricName = "fileLines" | "complexity" | "duplication" | "coverage" | "lintErrors" | "lintWarnings" | "typeErrors";
export const METRICS: MetricName[] = ["fileLines", "complexity", "duplication", "coverage", "lintErrors", "lintWarnings", "typeErrors"];
/** Behavioural metrics may block; the rest are vanity metrics and warn unless health.blockVanity. */
export const BEHAVIOURAL: ReadonlySet<MetricName> = new Set(["lintErrors", "typeErrors"]);

export interface MetricConfig {
  on: boolean;
  budget: number;
  /** A command whose output names files and values (complexity, lint, type check). */
  command?: string;
  /** For complexity: a regex with (file) and (value) groups, one match per finding. */
  pattern?: string;
  /** For coverage: istanbul's json-summary file, relative to the worktree. */
  summary?: string;
  /** For coverage: an area is judged once it has this many lines. */
  minLines?: number;
}

export interface HealthConfig {
  /** The committed baseline, relative to the worktree. */
  baseline: string;
  /** Let vanity metrics block (they warn otherwise, even in block streams). */
  blockVanity: boolean;
  /** Files measured: a regex on the path. */
  include: string;
  exclude: string[];
  metrics: Record<MetricName, MetricConfig>;
}

/**
 * Build output, vendored and generated files: never measured, and never the subject or the corpus
 * of the code checks (duplicates, patterns, modularity). Orchid commits its own dist/. The folders
 * count at any depth (a workspace package's dist/), as the reuse catalog's walk already skips them.
 */
export const GENERATED_OUTPUT: readonly string[] = ["**/dist/**", "**/build/**", "**/node_modules/**", "**/vendor/**", "**/*.min.js", "**/*.d.ts", "**/generated/**"];

export const DEFAULT_HEALTH: HealthConfig = {
  baseline: "orchid.health.json",
  blockVanity: false,
  include: String.raw`\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|c|cc|cpp|h|hpp|cs|vue|svelte)$`,
  exclude: [...GENERATED_OUTPUT],
  metrics: {
    fileLines: { on: false, budget: 400 },
    complexity: { on: false, budget: 15, pattern: String.raw`(?<file>[\w./-]+\.\w+)\S*\s.*?complexity of (?<value>\d+)` },
    duplication: { on: false, budget: 0 },
    coverage: { on: false, budget: 80, summary: "coverage/coverage-summary.json", minLines: 200 },
    lintErrors: { on: false, budget: 0, command: "npm run lint" },
    lintWarnings: { on: false, budget: 0, command: "npm run lint" },
    typeErrors: { on: false, budget: 0, command: "npx tsc --noEmit" },
  },
};

export function healthConfig(raw: Partial<HealthConfig> | undefined): HealthConfig {
  const metrics = { ...DEFAULT_HEALTH.metrics };
  for (const [k, v] of Object.entries(raw?.metrics ?? {})) {
    if (!METRICS.includes(k as MetricName)) throw new Error(`orchid.config.json: health.metrics.${k} is not a metric (${METRICS.join(", ")})`);
    metrics[k as MetricName] = { ...DEFAULT_HEALTH.metrics[k as MetricName], ...(v as Partial<MetricConfig>) };
  }
  return { ...DEFAULT_HEALTH, ...(raw ?? {}), metrics };
}

