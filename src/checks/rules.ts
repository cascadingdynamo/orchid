/**
 * The rule shapes and defaults for `checks` in orchid.config.json. Kept apart from
 * checks.ts so the config module can import them without an import cycle.
 */

export interface PatternRule {
  id: string;
  /** A regular expression matched against each added line. */
  pattern: string;
  /** Files it applies to (globs). Default: every file. */
  paths?: string[];
  /** Files it never applies to, such as the tokens file itself. */
  exclude?: string[];
  message: string;
  /** "<file>: <trimmed line>" → reason. */
  optOuts?: Record<string, string>;
}

export interface BoundaryRule {
  id: string;
  /** Files the rule is about (globs). */
  from: string[];
  /** Imports they may not make: path globs from the root, or package names. */
  to: string[];
  /** Exceptions inside `to`, such as a module's public entry. */
  allow?: string[];
  message: string;
  optOuts?: Record<string, string>;
}

export interface ChecksConfig {
  patterns: PatternRule[];
  boundaries: BoundaryRule[];
  /** Imports from one open stream's area into another's are flagged. */
  streamBoundaries: boolean;
  /** Smallest run of matching lines that counts as a duplicate. 0 turns the scan off. */
  duplicateMinLines: number;
  /** Run kinds the done gate needs besides a passing test, such as ["check", "lint"]. */
  requiredKinds: string[];
}

export const DEFAULT_CHECKS: ChecksConfig = {
  patterns: [],
  boundaries: [],
  streamBoundaries: true,
  duplicateMinLines: 8,
  requiredKinds: [],
};

/** Ready-made rules a project can copy into `checks.patterns`, from the look guards of a large UI project. */
export const PATTERN_PRESETS: Record<string, PatternRule> = {
  "raw-colour": {
    id: "raw-colour",
    pattern: String.raw`#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(`,
    paths: ["**/*.css", "**/*.tsx", "**/*.jsx"],
    exclude: ["**/tokens.css"],
    message: "Colours come from the design tokens (var(--…)), not raw values.",
  },
  "inline-svg": {
    id: "inline-svg",
    pattern: String.raw`<svg[\s>]`,
    paths: ["**/*.tsx", "**/*.jsx"],
    exclude: ["**/icons.tsx"],
    message: "Icons come from the icons module; don't draw an SVG in place.",
  },
  "inline-style": {
    id: "inline-style",
    pattern: String.raw`\bstyle=\{\{`,
    paths: ["**/*.tsx", "**/*.jsx"],
    message: "Style through the kit's classes and tokens, not an inline style object.",
  },
};
