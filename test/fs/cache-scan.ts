import path from "node:path";
// The TypeScript parser the test runner's bundler carries: an AST, so formatting, comments and strings
// cannot hide a declaration. A test-only use of a dev dependency's own parser; nothing in src uses it.
import { parseAst } from "rolldown/parseAst";

/**
 * What the cache guard (cache-guard.test.ts) reads in src: every place that keeps state past one
 * call and so could answer after what it describes has changed (#324; #317 class 3).
 *
 * Module level:
 * - any `let` or `var`;
 * - a `const` holding a container (Map, Set, WeakMap, WeakSet, WeakRef, Array, Object.create, an
 *   object or array literal) that is empty, is a WeakRef, holds a Map, Set, WeakRef or
 *   Object.create(...) in a property, or is changed anywhere in src (`x.set(...)`, `x.push(...)`, `x.y = ...`, `delete x.y`,
 *   through an import or a re-export too);
 * - a `const` made by calling a function that keeps state in a closure (it declares a `let` or a
 *   container that a function it makes refers to), in src or written in place.
 * Classes: a static field that is not readonly, or a static or instance field holding a Map, Set,
 * WeakMap, WeakSet, WeakRef or Object.create(...).
 * Any depth: a variable or field named for a cache (cache, memo) holding a container, or made by a
 * call of a function whose name starts with cache or memo.
 *
 * `new StampCache(...)` is the sanctioned form and is never reported.
 */

type Node = { type: string; start: number; end: number; [k: string]: unknown };

const CONTAINERS = new Set(["Map", "Set", "WeakMap", "WeakSet", "WeakRef", "Array"]);
const MUTATORS = new Set(["set", "add", "delete", "clear", "push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin", "assign"]);
const SAYS_CACHE = /cache|memo(?!ry)/i;
const STARTS_CACHE = /^(cache|memo(?!ry))/i;

const isNode = (v: unknown): v is Node => !!v && typeof v === "object" && typeof (v as Node).type === "string";

function children(n: Node): Node[] {
  const out: Node[] = [];
  for (const [k, v] of Object.entries(n)) {
    if (k === "parent") continue;
    if (Array.isArray(v)) for (const c of v) isNode(c) && out.push(c);
    else if (isNode(v)) out.push(v);
  }
  return out;
}

function walk(n: Node, visit: (n: Node) => void): void {
  visit(n);
  for (const c of children(n)) walk(c, visit);
}

/** An expression without TS wrappers and parentheses. */
function bare(n: Node | null | undefined): Node | undefined {
  let e = n ?? undefined;
  while (e && ["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression", "TSTypeAssertion"].includes(e.type)) e = e.expression as Node;
  return e;
}

const nameOf = (n: Node | undefined): string | undefined => (n?.type === "Identifier" ? (n.name as string) : undefined);

/** The identifier at the root of a member chain (a.b.c -> a), with the first property (b). */
function root(n: Node | undefined): { name?: string; first?: string } {
  let e = bare(n);
  let first: string | undefined;
  while (e?.type === "MemberExpression") {
    const p = e.property as Node;
    first = !e.computed && p.type === "Identifier" ? (p.name as string) : undefined;
    e = bare(e.object as Node);
  }
  return { name: nameOf(e), first };
}

/** The kind of container an expression makes, if any: "new" (a constructor), "empty", "literal" (with contents), or undefined. */
function container(n: Node | undefined): "empty" | "literal" | "new" | "weakref" | undefined {
  const e = bare(n);
  if (!e) return undefined;
  if (e.type === "NewExpression") {
    const c = nameOf(e.callee as Node);
    if (c === "WeakRef") return "weakref";
    if (c && CONTAINERS.has(c)) return (e.arguments as Node[]).length ? "new" : "empty";
    return undefined;
  }
  if (e.type === "CallExpression") {
    const c = e.callee as Node;
    if (c.type === "MemberExpression" && nameOf(c.object as Node) === "Object" && nameOf(c.property as Node) === "create") return "empty";
    return undefined;
  }
  if (e.type === "ObjectExpression") return (e.properties as Node[]).length ? "literal" : "empty";
  if (e.type === "ArrayExpression") return (e.elements as Node[]).length ? "literal" : "empty";
  return undefined;
}

const isStampCache = (n: Node | undefined) => {
  const e = bare(n);
  return e?.type === "NewExpression" && nameOf(e.callee as Node) === "StampCache";
};

/** Whether a function keeps state in a closure: a `let` or container in its own body that a function made inside refers to. */
function keepsState(fn: Node): boolean {
  const body = fn.body as Node | undefined;
  if (!body || body.type !== "BlockStatement") return false;
  const state = new Set<string>();
  for (const s of body.body as Node[]) {
    if (s.type !== "VariableDeclaration") continue;
    for (const d of s.declarations as Node[]) {
      const id = nameOf(d.id as Node);
      if (id && (s.kind !== "const" || container(d.init as Node))) state.add(id);
    }
  }
  if (!state.size) return false;
  let found = false;
  walk(body, (n) => {
    if (found || !["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(n.type)) return;
    walk(n, (m) => {
      if (m.type === "Identifier" && state.has(m.name as string)) found = true;
    });
  });
  return found;
}

export interface CacheLike {
  file: string;
  name: string;
  line: string;
  why: string;
}

interface Parsed {
  file: string;
  text: string;
  program: Node;
  /** local name -> [file, exported name] for named imports; local -> file for namespace imports. */
  imports: Map<string, [string, string]>;
  namespaces: Map<string, string>;
  /** exported name -> [file, local name] (re-exports resolved by `resolve`). */
  reexports: Map<string, [string, string]>;
  /** Module-level functions (declared or const = arrow/function) by name. */
  functions: Map<string, Node>;
}

function resolveSpec(from: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  return path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)).replace(/\.js$/, ".ts");
}

/** The likely caches in `files` (path under src -> text), across files for imports. */
export function cacheLikeIn(files: Record<string, string>): CacheLike[] {
  const parsed = new Map<string, Parsed>();
  for (const [file, text] of Object.entries(files)) {
    const program = parseAst(text, { lang: file.endsWith(".tsx") ? "tsx" : "ts" }, file) as unknown as Node;
    const p: Parsed = { file, text, program, imports: new Map(), namespaces: new Map(), reexports: new Map(), functions: new Map() };
    for (const s of program.body as Node[]) {
      if (s.type === "ImportDeclaration") {
        const from = resolveSpec(file, (s.source as Node).value as string);
        if (!from) continue;
        for (const sp of (s.specifiers as Node[]) ?? []) {
          const local = nameOf(sp.local as Node)!;
          if (sp.type === "ImportSpecifier") p.imports.set(local, [from, nameOf(sp.imported as Node) ?? ((sp.imported as Node).value as string)]);
          else if (sp.type === "ImportNamespaceSpecifier") p.namespaces.set(local, from);
        }
      }
      if ((s.type === "ExportNamedDeclaration" || s.type === "ExportAllDeclaration") && s.source) {
        const from = resolveSpec(file, (s.source as Node).value as string);
        if (from) for (const sp of (s.specifiers as Node[]) ?? []) p.reexports.set(nameOf(sp.exported as Node)!, [from, nameOf(sp.local as Node)!]);
      }
      const d = s.type === "ExportNamedDeclaration" || s.type === "ExportDefaultDeclaration" ? (s.declaration as Node | null) : s;
      if (d?.type === "FunctionDeclaration" && d.id) p.functions.set(nameOf(d.id as Node)!, d);
      if (d?.type === "VariableDeclaration")
        for (const v of d.declarations as Node[]) {
          const init = bare(v.init as Node);
          if (init && (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression")) p.functions.set(nameOf(v.id as Node)!, init);
        }
    }
    parsed.set(file, p);
  }

  /** Where a name a file exports is declared: [file, local name], following re-exports. */
  const resolve = (file: string, name: string, depth = 0): [string, string] => {
    const p = parsed.get(file);
    const r = p?.reexports.get(name);
    return r && depth < 8 ? resolve(r[0], r[1], depth + 1) : [file, name];
  };
  /** The declaration a name used in `file` refers to: [file, name]. */
  const binding = (file: string, name: string): [string, string] => {
    const imp = parsed.get(file)?.imports.get(name);
    return imp ? resolve(imp[0], imp[1]) : [file, name];
  };

  // Every module-level binding changed anywhere: "file name".
  const changed = new Set<string>();
  for (const p of parsed.values()) {
    const mark = (n: Node | undefined) => {
      const { name, first } = root(n);
      if (!name) return;
      const ns = p.namespaces.get(name);
      if (ns && first) changed.add(resolve(ns, first).join(" "));
      else changed.add(binding(p.file, name).join(" "));
    };
    walk(p.program, (n) => {
      if (n.type === "CallExpression") {
        const c = bare(n.callee as Node);
        if (c?.type === "MemberExpression" && !c.computed && MUTATORS.has(nameOf(c.property as Node) ?? "")) mark(c.object as Node);
        // Object.assign(x, ...)
        if (c?.type === "MemberExpression" && nameOf(c.object as Node) === "Object" && nameOf(c.property as Node) === "assign") mark((n.arguments as Node[])[0]);
      }
      if ((n.type === "AssignmentExpression" || n.type === "UpdateExpression") && bare((n.left ?? n.argument) as Node)?.type === "MemberExpression") mark((n.left ?? n.argument) as Node);
      if (n.type === "UnaryExpression" && n.operator === "delete") mark(n.argument as Node);
    });
  }

  const out: CacheLike[] = [];
  for (const p of parsed.values()) {
    const lineOf = (n: Node) => {
      const before = p.text.slice(0, n.start);
      const at = before.split("\n").length - 1;
      return p.text.split("\n")[at]!.trim();
    };
    const add = (name: string, n: Node, why: string) => {
      if (!out.some((o) => o.file === p.file && o.name === name)) out.push({ file: p.file, name, line: lineOf(n), why });
    };
    const keepsStateCall = (init: Node | undefined): boolean => {
      const e = bare(init);
      if (e?.type !== "CallExpression") return false;
      const callee = bare(e.callee as Node);
      if (callee && (callee.type === "ArrowFunctionExpression" || callee.type === "FunctionExpression")) return keepsState(callee);
      const n = nameOf(callee);
      if (!n) return false;
      const [f, local] = binding(p.file, n);
      const fn = parsed.get(f)?.functions.get(local);
      return !!fn && keepsState(fn);
    };

    // Module level.
    for (const s of p.program.body as Node[]) {
      const d = s.type === "ExportNamedDeclaration" ? (s.declaration as Node | null) : s;
      if (d?.type !== "VariableDeclaration") continue;
      for (const v of d.declarations as Node[]) {
        const name = nameOf(v.id as Node);
        if (!name) continue;
        const init = v.init as Node | undefined;
        if (isStampCache(init)) continue;
        if (d.kind !== "const") {
          add(name, v, "a module-level let or var");
          continue;
        }
        const kind = container(init);
        const e = bare(init);
        // A Map, Set, WeakRef or Object.create(...) inside an object: an empty [] or {} in a
        // default config is a constant (it is changed only if the object is, caught above).
        const holdsNew = e?.type === "ObjectExpression" && (e.properties as Node[]).some((pr) => {
          const v = bare(pr.value as Node);
          return (v?.type === "NewExpression" || v?.type === "CallExpression") && !!container(v);
        });
        if (kind === "empty" || kind === "weakref") add(name, v, `a module-level ${kind === "weakref" ? "WeakRef" : "empty container"}`);
        else if (kind && changed.has(`${p.file} ${name}`)) add(name, v, "a module-level container that is changed");
        else if (holdsNew) add(name, v, "a module-level object holding a container");
        else if (keepsStateCall(init)) add(name, v, "made by a function that keeps state in a closure");
      }
    }

    // Classes, and names that say cache, at any depth.
    walk(p.program, (n) => {
      if (n.type === "PropertyDefinition") {
        const name = nameOf(n.key as Node) ?? ((n.key as Node).name as string | undefined);
        if (!name || isStampCache(n.value as Node)) return;
        const k = container(n.value as Node);
        if (n.static && !n.readonly) add(name, n, "a class static that is not readonly");
        else if (k === "empty" || k === "new" || k === "weakref") {
          const e = bare(n.value as Node);
          if (e?.type === "NewExpression" || e?.type === "CallExpression") add(name, n, `a class ${n.static ? "static" : "field"} holding a container`);
        } else if (SAYS_CACHE.test(name) && k) add(name, n, "a field named for a cache");
      }
      if (n.type === "VariableDeclarator") {
        const name = nameOf(n.id as Node);
        const init = n.init as Node | undefined;
        if (!name || isStampCache(init)) return;
        const e = bare(init);
        const callee = e?.type === "CallExpression" ? bare(e.callee as Node) : undefined;
        const calleeName = nameOf(callee) ?? (callee?.type === "MemberExpression" ? nameOf(callee.property as Node) : undefined);
        if ((SAYS_CACHE.test(name) && container(init)) || (calleeName && STARTS_CACHE.test(calleeName))) add(name, n, "named for a cache, or made by a cache-named call");
      }
    });
  }
  return out;
}
