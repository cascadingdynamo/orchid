import { baseRefs } from "../git/refs.js";
import { execGit } from "../git/daemon-git.js";
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readdirSync, readSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OrchidConfig } from "../config.js";
import type { Ledger, Task } from "../ledger/ledger.js";
import type { Catalog, CatalogEntry } from "../reuse/catalog.js";
import { ownsPath } from "../streams/next.js";

/**
 * Keeping a project's look consistent (Marc: "the identity belongs to the project; Orchid
 * provides the mechanism"). The project owns its images, icons, tokens and look tests. Orchid:
 * - lists the image and icon libraries in the catalog, with sizes and a preview page;
 * - asks for a search note before a new image, icon or colour token lands in a protected area,
 *   checked at the done gate so it covers files made any way (a copy, a download, a script);
 * - wants the project's own look tests as evidence for UI work (`orchid run look`);
 * - wants before and after screenshots (`orchid image`) for UI tasks: strict ones by default.
 */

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

const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/i;
const FONT = /\.(woff2?|ttf|otf)$/i;
const SKIP = new Set(["node_modules", ".git", "dist", "build", "out", ".orchid", "coverage", ".next", ".turbo"]);

function walk(root: string, dir: string, out: string[], limit = 20_000): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (out.length >= limit || SKIP.has(name) || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    try {
      if (statSync(full).isDirectory()) walk(root, full, out, limit);
      else out.push(path.relative(root, full).split(path.sep).join("/"));
    } catch {
      // Unreadable: skip.
    }
  }
}

function head(file: string, bytes: number): Buffer {
  const b = Buffer.alloc(bytes);
  const fd = openSync(file, "r");
  try {
    const n = readSync(fd, b, 0, bytes, 0);
    return b.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Width and height of a PNG, GIF or SVG, read from its header; undefined for other formats. */
export function imageSize(file: string): { width: number; height: number } | undefined {
  try {
    const b = head(file, 4096);
    if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && b.length >= 24) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    if (b.subarray(0, 3).toString("latin1") === "GIF" && b.length >= 10) return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    const text = b.toString("utf8");
    const svg = /<svg\b[^>]*>/i.exec(text)?.[0];
    if (svg) {
      const num = (attr: string) => Number(new RegExp(`\\b${attr}="([\\d.]+)(px)?"`).exec(svg)?.[1]);
      const w = num("width");
      const h = num("height");
      if (w && h) return { width: w, height: h };
      const vb = /viewBox="[\d.-]+[ ,]+[\d.-]+[ ,]+([\d.]+)[ ,]+([\d.]+)"/.exec(svg);
      if (vb) return { width: Number(vb[1]), height: Number(vb[2]) };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Image, icon and font files in the configured asset and icon libraries, as catalog entries. */
export function assetEntries(root: string, reuse: { assets: string[]; icons: string[] }): CatalogEntry[] {
  if (!reuse.assets.length && !reuse.icons.length) return [];
  const files: string[] = [];
  walk(root, root, files);
  const out: CatalogEntry[] = [];
  for (const file of files) {
    const icon = ownsPath(reuse.icons, file);
    if (!icon && !ownsPath(reuse.assets, file)) continue;
    const font = FONT.test(file);
    if (!IMAGE.test(file) && !font) continue;
    const size = font ? undefined : imageSize(path.join(root, file));
    const ext = path.extname(file).slice(1).toLowerCase();
    out.push({
      name: path.basename(file).replace(/\.[^.]+$/, ""),
      kind: icon && !font ? "icon" : font ? "asset" : "image",
      file,
      line: 1,
      doc: size ? `${size.width}×${size.height} ${ext}` : ext,
    });
  }
  return out;
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** A page showing every icon and image in the catalog, to open in a browser. */
export function previewPage(root: string, catalog: Catalog, query?: (e: CatalogEntry) => boolean): string {
  const items = catalog.entries.filter((e) => (e.kind === "icon" || e.kind === "image") && IMAGE.test(e.file) && (!query || query(e)));
  const section = (kind: string, title: string) => {
    const of = items.filter((e) => e.kind === kind);
    if (!of.length) return "";
    const cells = of
      .map((e) => `<figure><img src="${escapeHtml(path.join(root, e.file))}" alt="${escapeHtml(e.name)}" loading="lazy"><figcaption><b>${escapeHtml(e.name)}</b><br>${escapeHtml(e.file)}${e.doc ? `<br>${escapeHtml(e.doc)}` : ""}</figcaption></figure>`)
      .join("\n");
    return `<h2>${title} (${of.length})</h2>\n<div class="grid">\n${cells}\n</div>`;
  };
  return `<!doctype html>
<meta charset="utf-8">
<title>Catalog preview</title>
<style>
body{font:14px system-ui,sans-serif;margin:24px;background:#fff;color:#222}
@media (prefers-color-scheme:dark){body{background:#1b1b1b;color:#ddd}figure{background:#262626!important}}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:12px}
figure{margin:0;padding:10px;background:#f4f4f4;border-radius:8px;text-align:center;word-break:break-all}
img{max-width:96px;max-height:96px;object-fit:contain;display:block;margin:8px auto}
figcaption{font-size:12px}
</style>
<h1>Icons and images</h1>
<p>${items.length} file(s). Reuse one of these before adding a new one.</p>
${section("icon", "Icons")}
${section("image", "Images")}
`;
}

export function writePreview(orchidDir: string, root: string, catalog: Catalog, query?: (e: CatalogEntry) => boolean): string {
  const file = path.join(orchidDir, "catalog-preview.html");
  writeFileSync(file, previewPage(root, catalog, query));
  return file;
}

// ---------------------------------------------------------------------------------------------
// The done gate

function git(cwd: string, ...args: string[]): string | undefined {
  try {
    return execGit(["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

function mergeBase(cwd: string): string | undefined {
  for (const b of baseRefs()) {
    const sha = git(cwd, "merge-base", "HEAD", b)?.trim();
    if (sha) return sha;
  }
  return undefined;
}

/** The search note's key, as `orchid reuse justify` writes it (src/reuse/guard.ts). */
const justifyKey = (rel: string) => `reuse.justified:${rel}`;

const TOKEN_FILE = /\.(css|scss|less|sass|pcss)$/i;

export interface IdentityFindings {
  /** New files in protected areas with no search note. */
  newFiles: string[];
  /** New colour or design tokens (`--name:`) in protected stylesheets with no search note, as "file#--name". */
  newTokens: string[];
  /** The branch changes UI files. */
  ui: boolean;
}

/** What a branch adds to the project's identity, compared with where it left main. */
export function identityFindings(ledger: Ledger, config: Pick<OrchidConfig, "reuse" | "identity">, cwd: string): IdentityFindings {
  const base = mergeBase(cwd);
  const out: IdentityFindings = { newFiles: [], newTokens: [], ui: false };
  if (!base) return out;
  const status = (git(cwd, "diff", "--name-status", "--no-renames", `${base}..HEAD`) ?? "").split("\n").filter(Boolean);
  const changed = status.map((l) => {
    const [s, f] = l.split("\t");
    return { status: s!, file: f! };
  });
  out.ui = changed.some((c) => ownsPath(config.identity.ui, c.file));
  const protectedAreas = config.reuse.protected;
  if (!protectedAreas.length) return out;
  for (const c of changed) {
    if (!ownsPath(protectedAreas, c.file)) continue;
    if (c.status === "A" && !ledger.getSetting(justifyKey(c.file))) out.newFiles.push(c.file);
    // A new file is covered by its own note (or listed above); tokens count in files that existed.
    if (c.status === "M" && TOKEN_FILE.test(c.file)) {
      const before = git(cwd, "show", `${base}:${c.file}`) ?? "";
      const had = new Set([...before.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!));
      const added = (git(cwd, "diff", "-U0", `${base}..HEAD`, "--", c.file) ?? "").split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
      for (const l of added) {
        for (const m of l.matchAll(/(--[\w-]+)\s*:/g)) {
          const key = `${c.file}#${m[1]}`;
          if (!had.has(m[1]!) && !ledger.getSetting(justifyKey(key)) && !out.newTokens.includes(key)) out.newTokens.push(key);
        }
      }
    }
  }
  return out;
}

/** Screenshots posted for a task, with captions. */
function screenshots(ledger: Ledger, taskId: string): { before: boolean; after: boolean } {
  const posts = ledger.listEvents({ kind: "image.posted", limit: 100_000 }).filter((e) => e.payload.task === taskId);
  const caption = (e: (typeof posts)[number]) => String(e.payload.caption ?? e.payload.name ?? "");
  return { before: posts.some((e) => /^\s*before\b/i.test(caption(e))), after: posts.some((e) => /^\s*after\b/i.test(caption(e))) };
}

/**
 * The identity gate at done: search notes for new assets and tokens in protected areas, the
 * project's look tests for UI work, and before and after screenshots where they are required.
 */
export function identityGate(
  ledger: Ledger,
  config: Pick<OrchidConfig, "reuse" | "identity" | "hookCommand">,
  task: Task,
  cwd: string,
  commit: string,
  strict: boolean,
): { ok: false; reason: string; gate: "identity" } | undefined {
  const f = identityFindings(ledger, config, cwd);
  const cmd = config.hookCommand;
  const problems: string[] = [];
  if (f.newFiles.length) {
    problems.push(
      `New file(s) in shared areas with no search note: ${f.newFiles.join(", ")}. Look first (\`${cmd} catalog --query <words>\`, or \`${cmd} catalog --preview\` for icons and images), then record it: \`${cmd} reuse justify <file> --checked "<names>" --reason "<why none fits>"\`.`,
    );
  }
  if (f.newTokens.length) {
    problems.push(
      `New colour or design token(s) with no search note: ${f.newTokens.join(", ")}. Use an existing token (\`${cmd} catalog --query <words>\`), or record it: \`${cmd} reuse justify "<file>#<token>" --checked "<tokens>" --reason "<why>"\`.`,
    );
  }
  if (f.ui && config.identity.lookTests.length && !ledger.passingRun(task.id, commit, "look")) {
    problems.push(`${task.id} changes the UI and needs a passing look test on ${commit.slice(0, 10)}: \`${cmd} run look --task ${task.id} -- ${config.identity.lookTests[0]}\`.`);
  }
  const wants = config.identity.screenshots === "always" || (config.identity.screenshots === "strict" && strict);
  if (f.ui && wants) {
    const shots = screenshots(ledger, task.id);
    const missing = [!shots.before && "before", !shots.after && "after"].filter(Boolean);
    if (missing.length) {
      problems.push(`${task.id} changes the UI${strict ? " and is strict" : ""}, so it needs ${missing.join(" and ")} screenshot(s): \`${cmd} image <file.png> --task ${task.id} --caption "${missing[0]}: <what it shows>"\`.`);
    }
  }
  return problems.length ? { ok: false, reason: problems.join(" "), gate: "identity" } : undefined;
}
