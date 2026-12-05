import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { ownsPath } from "../streams/next.js";
import { assetEntries, imageSize } from "../identity/identity.js";

/**
 * The reuse catalog (design: "make reuse the easy path"). Agents write their own icon,
 * styling or helper mostly because they don't know one exists. The catalog lists what the
 * code already exports, its components, icons, style tokens and utilities, so a worker sees
 * it before it writes anything, and the search-before-create check can point at it.
 *
 * Exports come from the TypeScript compiler's parser when the project has `typescript`
 * installed (the same symbols the TypeScript language server reports), and from a plain
 * scan otherwise.
 */

export type EntryKind = "component" | "function" | "class" | "constant" | "type" | "token" | "icon" | "style" | "image" | "asset";

export interface CatalogEntry {
  name: string;
  kind: EntryKind;
  /** Path from the project root, with forward slashes. */
  file: string;
  line: number;
  /** The first line of its doc comment, if any. */
  doc?: string;
}

export interface Catalog {
  built_at: string;
  /** "typescript" when the compiler's parser was used, "scan" otherwise. */
  source: "typescript" | "scan";
  entries: CatalogEntry[];
}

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

const SCRIPT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", ".orchid", "coverage", ".next", ".turbo"]);
const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec|d)\.[cm]?[jt]sx?$/;

export function catalogPath(orchidDir: string): string {
  return path.join(orchidDir, "catalog.json");
}

function walk(root: string, dir: string, out: string[], limit = 20_000): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (out.length >= limit) return;
    if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(root, full, out, limit);
    else if (st.size < 1_000_000) out.push(path.relative(root, full).split(path.sep).join("/"));
  }
}

/** The files the catalog covers, test files left out. */
export function catalogFiles(root: string, globs: string[]): string[] {
  const all: string[] = [];
  walk(root, root, all);
  return all.filter((f) => ownsPath(globs, f) && !TEST_FILE.test(f) && (SCRIPT.test(f) || /\.(css|scss|less|svg)$/.test(f)));
}

/**
 * The classic TypeScript compiler API (TypeScript 5 and 6). TypeScript 7, the native
 * compiler, has no stable JavaScript API yet, so with it (or without TypeScript) Orchid
 * falls back to a plain scan of `export` lines.
 */
// biome-ignore lint/suspicious/noExplicitAny: the project's own TypeScript, loaded at run time, of unknown version
type TS = any;
// biome-ignore lint/suspicious/noExplicitAny: a node of that compiler's tree
type TsNode = any;

/** The project's own TypeScript, if it has the classic compiler API. */
export function projectTypeScript(root: string): TS | undefined {
  try {
    const req = createRequire(path.join(root, "package.json"));
    const ts = req("typescript") as TS;
    return typeof ts?.createSourceFile === "function" ? ts : undefined;
  } catch {
    return undefined;
  }
}

const isComponentName = (n: string) => /^[A-Z][A-Za-z0-9]*$/.test(n);

function kindFor(name: string, decl: "function" | "class" | "const" | "type", file: string): EntryKind {
  if (decl === "type") return "type";
  if (decl === "class") return "class";
  const jsx = /\.(tsx|jsx)$/.test(file);
  if (jsx && isComponentName(name)) return /Icon$/.test(name) || /icons?\.(tsx|jsx)$/.test(file) ? "icon" : "component";
  if (decl === "const" && /^[A-Z0-9_]+$/.test(name)) return "constant";
  return decl === "const" && !jsx ? "function" : "function";
}

/** Exports of one script, through the TypeScript parser (no type checking, so it is quick). */
function exportsWithTs(ts: TS, file: string, text: string): CatalogEntry[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.(tsx|jsx)$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: CatalogEntry[] = [];
  const exported = (n: TsNode) =>
    (ts.canHaveModifiers(n) ? ts.getModifiers(n) : undefined)?.some((m: TsNode) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
  const doc = (n: TsNode) => {
    const jsDoc = (n as unknown as { jsDoc?: { comment?: unknown }[] }).jsDoc;
    const c = jsDoc?.[0]?.comment;
    return typeof c === "string" ? c.split("\n")[0]!.trim() : undefined;
  };
  const line = (n: TsNode) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const push = (name: string, decl: "function" | "class" | "const" | "type", n: TsNode) =>
    out.push({ name, kind: kindFor(name, decl, file), file, line: line(n), doc: doc(n) });
  for (const st of sf.statements) {
    if (!exported(st)) continue;
    if (ts.isFunctionDeclaration(st) && st.name) push(st.name.text, "function", st);
    else if (ts.isClassDeclaration(st) && st.name) push(st.name.text, "class", st);
    else if ((ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) push(st.name.text, "type", st);
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) push(d.name.text, "const", st);
    }
  }
  return out;
}

const EXPORT_RE = /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;

function exportsWithScan(file: string, text: string): CatalogEntry[] {
  const out: CatalogEntry[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((l, i) => {
    const m = EXPORT_RE.exec(l.trim());
    if (!m) return;
    const decl = m[1]!.startsWith("function") ? "function" : m[1] === "class" ? "class" : /interface|type|enum/.test(m[1]!) ? "type" : "const";
    const prev = lines[i - 1]?.trim() ?? "";
    const doc = /^\/\*\*(.*)\*\/$/.exec(prev)?.[1]?.trim();
    out.push({ name: m[2]!, kind: kindFor(m[2]!, decl, file), file, line: i + 1, doc });
  });
  return out;
}

/** Custom properties a stylesheet defines: the design tokens. */
function cssTokens(file: string, text: string): CatalogEntry[] {
  const out: CatalogEntry[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((l, i) => {
    for (const m of l.matchAll(/(--[\w-]+)\s*:/g)) {
      if (seen.has(m[1]!)) continue;
      seen.add(m[1]!);
      const doc = /\/\*\s*(.*?)\s*\*\//.exec(l)?.[1];
      out.push({ name: m[1]!, kind: "token", file, line: i + 1, doc });
    }
  });
  return out;
}

export function buildCatalog(root: string, config: ReuseConfig, now = new Date()): Catalog {
  const ts = projectTypeScript(root);
  const entries: CatalogEntry[] = [];
  for (const file of catalogFiles(root, config.catalog)) {
    let text: string;
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    if (SCRIPT.test(file)) {
      try {
        entries.push(...(ts ? exportsWithTs(ts, file, text) : exportsWithScan(file, text)));
      } catch {
        entries.push(...exportsWithScan(file, text));
      }
    } else if (file.endsWith(".svg")) {
      const size = imageSize(path.join(root, file));
      entries.push({ name: path.basename(file, ".svg"), kind: "icon", file, line: 1, ...(size ? { doc: `${size.width}×${size.height} svg` } : {}) });
    } else {
      entries.push(...cssTokens(file, text));
    }
  }
  // Image, icon and font libraries, with their sizes. A file the code scan already listed (an SVG icon in src/) is not listed twice.
  const seen = new Set(entries.map((e) => e.file));
  entries.push(...assetEntries(root, config).filter((e) => !seen.has(e.file)));
  return { built_at: now.toISOString(), source: ts ? "typescript" : "scan", entries };
}

export function saveCatalog(orchidDir: string, catalog: Catalog): void {
  writeFileSync(catalogPath(orchidDir), JSON.stringify(catalog, null, 1));
}

export function loadCatalog(orchidDir: string): Catalog | undefined {
  try {
    return JSON.parse(readFileSync(catalogPath(orchidDir), "utf8")) as Catalog;
  } catch {
    return undefined;
  }
}

/** Split a name or path into lower-case words: `UserAvatarIcon` → user, avatar, icon. */
export function words(name: string): string[] {
  return name
    .replace(/\.[a-z]+$/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 1 && !["src", "index", "ts", "tsx", "js", "lib", "ui", "the"].includes(w));
}

/** Catalog entries whose names share words with `query`, best first. */
export function similar(catalog: Catalog, query: string, limit = 8): CatalogEntry[] {
  const q = new Set(words(query));
  if (!q.size) return [];
  return catalog.entries
    .map((e) => {
      const w = new Set([...words(e.name), ...words(path.basename(e.file))]);
      let score = 0;
      for (const x of q) if (w.has(x)) score += 2;
      for (const x of q) for (const y of w) if (x !== y && x.length > 3 && (y.startsWith(x) || x.startsWith(y))) score += 1;
      return { e, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.e.name.localeCompare(b.e.name))
    .slice(0, limit)
    .map((x) => x.e);
}

/** The catalog as a short list for an agent: one area's entries first, grouped by kind. */
export function formatCatalog(catalog: Catalog, options: { area?: string[]; query?: string; max: number }): string {
  let entries = catalog.entries;
  if (options.query) entries = similar(catalog, options.query, options.max);
  else if (options.area?.length) {
    const inArea = entries.filter((e) => ownsPath(options.area!, e.file));
    // Shared building blocks (tokens, icons, components) matter wherever the work is.
    const shared = entries.filter((e) => !inArea.includes(e) && (e.kind === "token" || e.kind === "icon" || e.kind === "image" || e.kind === "component"));
    entries = [...inArea, ...shared];
  }
  const shown = entries.slice(0, options.max);
  if (!shown.length) return options.query ? `Nothing in the catalog looks like "${options.query}".` : "The catalog is empty.";
  const order: EntryKind[] = ["component", "icon", "image", "token", "style", "asset", "function", "constant", "class", "type"];
  const lines: string[] = [];
  for (const kind of order) {
    const of = shown.filter((e) => e.kind === kind);
    if (!of.length) continue;
    lines.push(`${kind[0]!.toUpperCase()}${kind.slice(1)}s:`);
    for (const e of of) lines.push(`- ${e.name} (${e.file}:${e.line})${e.doc ? `: ${e.doc}` : ""}`);
  }
  if (entries.length > shown.length) lines.push(`…and ${entries.length - shown.length} more: orchid catalog --query <words>.`);
  return lines.join("\n");
}
