/** Identity settings, kept apart from identity.ts so config.ts can load them without a cycle (#109). */

export interface IdentityConfig {
  /** Paths that make a task UI work when its branch changes them. */
  ui: string[];
  /** The project's own look tests (such as a look-guard script). When set, UI work needs a passing `orchid run look` on its commit. */
  lookTests: string[];
  /** Before and after screenshots for UI work: "strict" tasks only (default), "always", or "off". */
  screenshots: "strict" | "always" | "off";
}

export const DEFAULT_IDENTITY: IdentityConfig = {
  ui: ["**/*.css", "**/*.scss", "**/*.less", "**/*.tsx", "**/*.jsx", "**/*.vue", "**/*.svelte", "**/*.html"],
  lookTests: [],
  screenshots: "strict",
};

export function identityConfig(raw: Partial<IdentityConfig> | undefined): IdentityConfig {
  const c = { ...DEFAULT_IDENTITY, ...(raw ?? {}) };
  if (!["strict", "always", "off"].includes(c.screenshots)) throw new Error("identity.screenshots must be strict, always or off");
  for (const k of ["ui", "lookTests"] as const) if (!Array.isArray(c[k])) throw new Error(`identity.${k} must be a list`);
  return c;
}
