/** Reuse catalog settings, kept apart from catalog.ts so config.ts can load them without a cycle (#109). */

export interface ReuseConfig {
  /** Globs to index. */
  catalog: string[];
  /** Folders where a new file needs `orchid reuse justify` first (search before create). */
  protected: string[];
  /** Most entries shown to an agent at once. */
  maxShown: number;
  /** The image and asset libraries (pictures, illustrations, fonts) to list. */
  assets: string[];
  /** The icon sets to list. Their SVG and image files are icons. */
  icons: string[];
}

export const DEFAULT_REUSE: ReuseConfig = {
  catalog: ["src/**", "lib/**", "app/**", "apps/**", "packages/**"],
  protected: [],
  maxShown: 80,
  assets: ["assets/**", "public/**", "static/**", "images/**", "src/assets/**", "resources/**"],
  icons: ["**/icons/**"],
};
