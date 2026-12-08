import path from "node:path";

/**
 * Reading JS/TS imports, shared by the boundary check (src/checks), the cross-area import
 * check (modularity.ts) and adopt's test lookup (src/setup/hotspots.ts). Line-based regexes,
 * not a parser: good enough to point at a file, and they never fail on syntax they don't know.
 */

/** One import, export-from, dynamic import, require or side-effect import; the specifier is in one of groups 1 to 4. */
const IMPORT = String.raw`(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|(?:^|[\s;(])import\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|[\s;=(])require\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]`;

/** A re-export: `export * from`, `export * as x from`, `export { a } from`, and their `export type` forms. */
const RE_EXPORT = String.raw`\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*['"]([^'"]+)['"]`;

/** The specifier of the first import on one line, if it has one. */
export function importSpecifier(line: string): string | undefined {
  const m = new RegExp(IMPORT).exec(line);
  return m ? (m[1] ?? m[2] ?? m[3] ?? m[4]) : undefined;
}

/** Every import specifier in a file's text. */
export function importSpecifiers(text: string): string[] {
  return [...text.matchAll(new RegExp(IMPORT, "gm"))].map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4])!);
}

/** Every specifier a file's text re-exports. */
export function reExportSpecifiers(text: string): string[] {
  return [...text.matchAll(new RegExp(RE_EXPORT, "gm"))].map((m) => m[1]!);
}

/** Where an import points: a path from the root for a relative import, else the package name. */
export function importTarget(file: string, spec: string): string {
  if (!spec.startsWith(".")) return spec;
  return path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
}

export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".vue", ".svelte"];

/**
 * The file a relative import names, as a path from the root: `./x.js` may be `x.ts`, and a
 * folder means its index. `exists` says whether a candidate is a file (the filesystem, or a
 * set of tracked files). Package imports resolve to nothing.
 */
export function resolveImport(
  from: string,
  spec: string,
  exists: (file: string) => boolean,
  extensions: string[] = SOURCE_EXTENSIONS,
  indexExtensions: string[] = extensions,
): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = importTarget(from, spec);
  const stem = base.replace(/\.[cm]?[jt]sx?$/, "");
  return [base, ...extensions.map((e) => stem + e), ...indexExtensions.map((e) => `${stem}/index${e}`)].find(exists);
}
