/** Reuse catalog settings, kept apart from catalog.ts so config.ts can load them without a cycle (#109). */
export const DEFAULT_REUSE = {
    catalog: ["src/**", "lib/**", "app/**", "apps/**", "packages/**"],
    protected: [],
    maxShown: 80,
    assets: ["assets/**", "public/**", "static/**", "images/**", "src/assets/**", "resources/**"],
    icons: ["**/icons/**"],
};
