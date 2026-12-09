import { readdirSync } from "node:fs";
import path from "node:path";
import { API, SymbolFlags, TypeFlags, type Checker, type Project, type Symbol } from "typescript/unstable/sync";
import { NodeFlags, SyntaxKind, type Expression, type Identifier, type Node, type SourceFile } from "typescript/unstable/ast";
import {
  isAsExpression,
  isBinaryExpression,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isFunctionDeclaration,
  isIdentifier,
  isNonNullExpression,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isStringLiteral,
  isTypeAssertion,
  isVariableDeclaration,
  isVariableDeclarationList,
} from "typescript/unstable/ast/is";

/**
 * The one check that every timeout a test file states goes through budget() (test/time-budget.ts,
 * #336, #363; #317 class 4: a test guard must not pass vacuously).
 *
 * It reads the test files as TypeScript reads them, through the compiler's own program and checker,
 * not line by line: a timeout is found wherever it is written (a third argument on its own line,
 * `{ timeout }` in an options object, a constant declared elsewhere, `30 * 1000`) and is followed
 * through constants and imports to where its value comes from. Only a call to the real budget() of
 * test/time-budget.ts counts as a budget; any other number is reported.
 *
 * What it reads: the third argument or `timeout` option of it/test/describe/suite/bench (with their
 * modifiers, `.each(...)` and `.skipIf(...)`), the second argument of a hook, and
 * `vi.setConfig({ testTimeout, hookTimeout })`.
 *
 * It also reads whether each timeout's test runs on Windows: a test or hook is skipped there when it,
 * or a describe/suite it is written in, is `.skipIf(<windows>)` or `.runIf(<not windows>)`, where
 * the condition is `process.platform === "win32"` (or `!==`, `!`, a constant set from one). A hard
 * timeout that never starts on Windows does not count against the Windows job (#412).
 */

/** A timeout a test file states that does not come from budget(). */
export interface BareTimeout {
  /** The file, relative to the project root, with forward slashes. */
  file: string;
  /** 1-based. */
  line: number;
  /** The timeout as written. */
  text: string;
  /** Where its value comes from instead. */
  why: string;
}

/** A budget() call a test's timeout comes from, with the budget it states. */
export interface StatedBudget {
  /** The file, relative to the project root, with forward slashes. */
  file: string;
  /** 1-based, where budget() is called. */
  line: number;
  /** Its first argument, the budget in Linux milliseconds; NaN when that is not a number written in place. */
  ms: number;
  /** Whether a test or hook that runs on Windows takes its timeout from this call (see skippedOnWindows). */
  windows: boolean;
}

const TEST_CALLS = new Set(["it", "test", "describe", "suite", "bench"]);
const HOOKS = new Set(["beforeEach", "afterEach", "beforeAll", "afterAll"]);
const BUDGET_FILE = "test/time-budget.ts";

/**
 * Every bare timeout in the project's test files (`*.test.ts` under test/). `extra` adds files the
 * program reads as if they were on disk (absolute path to content): the guard's own self-test
 * gives it test files with each form a timeout can take.
 */
export function bareTimeouts(root: string, extra: Record<string, string> = {}): BareTimeout[] {
  return checkTimeouts(root, extra).bare;
}

/**
 * Every bare timeout, as bareTimeouts(), and every budget() call a timeout comes from, once each
 * (test/env/time-budget.test.ts holds every hard timeout within a share of the CI job's, #412).
 */
export function checkTimeouts(root: string, extra: Record<string, string> = {}): { bare: BareTimeout[]; stated: StatedBudget[] } {
  const api = new API({ cwd: root, fs: overlay(extra) });
  try {
    const snapshot = api.updateSnapshot({ openProject: path.join(root, "tsconfig.json") });
    const project = snapshot.getProject(path.join(root, "tsconfig.json")) ?? snapshot.getProjects()[0];
    if (!project) throw new Error(`TypeScript opened no project at ${root}/tsconfig.json`);
    const files = project.program.getSourceFileNames().filter((f) => slash(path.relative(root, f)).startsWith("test/") && f.endsWith(".test.ts"));
    if (!files.length) throw new Error(`TypeScript found no test files under ${root}/test`);
    const bare: BareTimeout[] = [];
    const stated = new Map<string, StatedBudget>();
    for (const file of files) {
      const sf = project.program.getSourceFile(file);
      if (!sf) throw new Error(`TypeScript could not read ${file}`);
      const check = new FileCheck(root, project, sf);
      bare.push(...check.run());
      // A constant used by several tests is one call: it runs on Windows if any of them does.
      for (const b of check.stated) {
        const key = `${b.file}:${b.line}`;
        stated.set(key, { ...b, windows: b.windows || (stated.get(key)?.windows ?? false) });
      }
    }
    return { bare, stated: [...stated.values()] };
  } finally {
    api.close();
  }
}

class FileCheck {
  private readonly checker: Checker;
  private readonly found: BareTimeout[] = [];
  /** The budget() calls this file's timeouts come from (a constant used twice is listed twice). */
  readonly stated: StatedBudget[] = [];
  /** Arguments that may be a timeout, each checked once its type is known (one batched request). */
  private readonly candidates: { arg: Expression; windows: boolean }[] = [];
  /** Whether the timeout being followed belongs to a test or hook that runs on Windows. */
  private windows = true;

  constructor(
    private readonly root: string,
    private readonly project: Project,
    private readonly sf: SourceFile,
  ) {
    this.checker = project.checker;
  }

  run(): BareTimeout[] {
    // `windows` is false inside a test or describe skipped on Windows, for everything written in it.
    const visit = (node: Node, windows: boolean): void => {
      const inner = isCallExpression(node) ? this.call(node.expression, node.arguments, windows) : windows;
      node.forEachChild((child) => visit(child, inner));
    };
    visit(this.sf, true);
    if (this.candidates.length) {
      const types = this.checker.getTypeAtLocation(this.candidates.map((c) => c.arg));
      this.candidates.forEach(({ arg, windows }, i) => {
        this.windows = windows;
        const t = types[i];
        // A number in an argument's place is a timeout, whatever expression gives it.
        if (t && t.flags & TypeFlags.NumberLike) this.timeout(arg);
        else this.options(arg, "timeout");
      });
    }
    return this.found;
  }

  /** Collect a call's timeout arguments; returns whether what is written inside the call runs on Windows. */
  private call(callee: Expression, args: readonly Expression[], windows: boolean): boolean {
    if (isPropertyAccessExpression(callee) && isIdentifier(callee.expression) && callee.expression.text === "vi" && callee.name.text === "setConfig") {
      // vitest runs a skipped suite's body while collecting, so a setConfig in it applies on Windows too.
      this.windows = true;
      for (const a of args) for (const key of ["testTimeout", "hookTimeout"]) this.options(a, key);
      return windows;
    }
    const root = rootIdentifier(callee);
    if (!root) return windows;
    const test = TEST_CALLS.has(root.text);
    if (!test && !(HOOKS.has(root.text) && root === callee)) return windows;
    // Only vitest's own: a local `test` helper of the same name is not a test.
    if (!this.fromVitest(root)) return windows;
    const runs = windows && !(test && this.skippedOnWindows(callee));
    this.candidates.push(...args.slice(1, test ? 3 : 2).map((arg) => ({ arg, windows: runs })));
    return runs;
  }

  /**
   * Whether a test call's modifiers skip it on Windows: `.skipIf(c)` with c true on Windows, or
   * `.runIf(c)` with c false there, anywhere in its chain (it.skipIf(c).each(t)).
   */
  private skippedOnWindows(callee: Expression): boolean {
    for (let e: Expression = callee; ; ) {
      if (isCallExpression(e) && isPropertyAccessExpression(e.expression) && e.arguments[0]) {
        const onWindows = this.onWindows(e.arguments[0], 0);
        const modifier = e.expression.name.text;
        if ((modifier === "skipIf" && onWindows === true) || (modifier === "runIf" && onWindows === false)) return true;
      }
      if (isPropertyAccessExpression(e) || isCallExpression(e)) e = e.expression;
      else return false;
    }
  }

  /** The value of a platform condition on Windows: true for `process.platform === "win32"`, undefined when it is not one. */
  private onWindows(expr: Expression, depth: number): boolean | undefined {
    if (depth > 20) return undefined;
    const e = unwrap(expr);
    if (isPrefixUnaryExpression(e) && e.operator === SyntaxKind.ExclamationToken) {
      const v = this.onWindows(e.operand, depth + 1);
      return v === undefined ? undefined : !v;
    }
    if (isIdentifier(e)) {
      // Only a const: a `let` may be set to something else before the test reads it.
      const sym = this.symbol(e);
      const decl = sym && this.declaration(sym);
      if (!decl || !isVariableDeclaration(decl) || !decl.initializer) return undefined;
      const list = decl.parent;
      if (!list || !isVariableDeclarationList(list) || (list.flags & NodeFlags.BlockScoped) !== NodeFlags.Const) return undefined;
      return this.onWindows(decl.initializer, depth + 1);
    }
    if (!isBinaryExpression(e)) return undefined;
    // A constant may be declared in another file: read the text from the file the condition is in.
    const sf = e.getSourceFile();
    const op = e.operatorToken.getText(sf);
    if (!["===", "==", "!==", "!="].includes(op)) return undefined;
    const sides = [unwrap(e.left).getText(sf), unwrap(e.right).getText(sf)].sort();
    if (sides[0] !== '"win32"' && sides[0] !== "'win32'") return undefined;
    if (sides[1] !== "process.platform") return undefined;
    return op.startsWith("=");
  }

  private fromVitest(id: Identifier): boolean {
    const sym = this.symbol(id);
    const decl = sym && this.declaration(sym);
    return Boolean(decl && /[\\/]node_modules[\\/](@vitest[\\/][^\\/]+|vitest)[\\/]/.test(decl.getSourceFile().fileName));
  }

  /**
   * The `key` option of an options object, wherever the object is written. A finding is reported
   * where the call names the object (`at`) when the object is written elsewhere (a constant, a spread).
   */
  private options(arg: Expression, key: string, depth = 0, at?: Node): void {
    const obj = this.resolve(arg, depth);
    if (!obj || !isObjectLiteralExpression(obj)) return;
    const where = obj === unwrap(arg) ? at : (at ?? arg);
    for (const p of obj.properties) {
      if (isSpreadAssignment(p)) this.options(p.expression, key, depth + 1, where ?? p);
      else if (isPropertyAssignment(p) && propName(p.name) === key) this.timeout(p.initializer, where);
      else if (isShorthandPropertyAssignment(p) && propName(p.name) === key) {
        const why = this.traced(this.checker.getShorthandAssignmentValueSymbol(p), depth + 1);
        if (why) this.report(where ?? p, why);
      }
    }
  }

  private timeout(expr: Expression, at: Node = expr): void {
    const why = this.why(expr, 0);
    if (why) this.report(at, why);
  }

  /** Why `expr` is not a budget() call, or undefined when it is one. */
  private why(expr: Expression, depth: number): string | undefined {
    if (depth > 20) return "its value could not be followed to budget()";
    const e = unwrap(expr);
    if (isCallExpression(e)) {
      if (!this.isBudget(e.expression)) return `a call to ${text(e.expression, this.sf)}, not budget()`;
      const sf = e.getSourceFile();
      const first = e.arguments[0];
      const written = first ? unwrap(first).getText(sf).replace(/_/g, "") : "";
      this.stated.push({ file: slash(path.relative(this.root, sf.fileName)), line: sf.getLineAndCharacterOfPosition(e.getStart(sf)).line + 1, ms: /^\d+$/.test(written) ? Number(written) : NaN, windows: this.windows });
      return undefined;
    }
    if (isConditionalExpression(e)) return this.why(e.whenTrue, depth + 1) ?? this.why(e.whenFalse, depth + 1);
    if (isIdentifier(e)) return this.traced(this.symbol(e), depth + 1);
    if (isPropertyAccessExpression(e) || isElementAccessExpression(e)) return `${text(e, this.sf)} is not budget()`;
    return `${text(e, this.sf)} is a number written in place, not budget()`;
  }

  /** Follow a constant to its initializer. */
  private traced(sym: Symbol | undefined, depth: number): string | undefined {
    const decl = sym && this.declaration(sym);
    if (decl && isVariableDeclaration(decl) && decl.initializer) {
      const why = this.why(decl.initializer, depth);
      return why && `${sym.name}: ${why}`;
    }
    return `${sym?.name ?? "its value"} is not a constant set from budget()`;
  }

  private isBudget(callee: Expression): boolean {
    const e = unwrap(callee);
    if (!isIdentifier(e) && !isPropertyAccessExpression(e)) return false;
    const sym = this.symbol(isIdentifier(e) ? e : e.name);
    const decl = sym && this.declaration(sym);
    return Boolean(decl && isFunctionDeclaration(decl) && decl.name?.text === "budget" && slash(path.relative(this.root, decl.getSourceFile().fileName)) === BUDGET_FILE);
  }

  /** The object literal or function an argument stands for, through constants. */
  private resolve(arg: Expression, depth: number): Node | undefined {
    const e = unwrap(arg);
    if (!isIdentifier(e)) return e;
    if (depth > 20) return undefined;
    const sym = this.symbol(e);
    const decl = sym && this.declaration(sym);
    if (decl && isVariableDeclaration(decl) && decl.initializer) return this.resolve(decl.initializer, depth + 1);
    return decl;
  }

  private symbol(node: Node): Symbol | undefined {
    const sym = this.checker.getSymbolAtLocation(node);
    return sym && sym.flags & SymbolFlags.Alias ? this.checker.getAliasedSymbol(sym) : sym;
  }

  private declaration(sym: Symbol): Node | undefined {
    return (sym.valueDeclaration ?? sym.declarations[0])?.resolve(this.project);
  }

  private report(node: Node, why: string): void {
    const { line } = this.sf.getLineAndCharacterOfPosition(node.getStart(this.sf));
    this.found.push({ file: slash(path.relative(this.root, this.sf.fileName)), line: line + 1, text: text(node, this.sf), why });
  }
}

/** The name a call chain starts from: `it` in it.skipIf(x).each(t)(...). */
function rootIdentifier(callee: Expression): Identifier | undefined {
  let e: Expression = callee;
  for (;;) {
    if (isIdentifier(e)) return e;
    if (isPropertyAccessExpression(e) || isCallExpression(e)) e = e.expression;
    else return undefined;
  }
}

function unwrap(expr: Expression): Expression {
  let e = expr;
  while (isParenthesizedExpression(e) || isAsExpression(e) || isSatisfiesExpression(e) || isNonNullExpression(e) || isTypeAssertion(e)) e = e.expression;
  return e;
}

function propName(name: Node): string | undefined {
  return isIdentifier(name) || isStringLiteral(name) ? name.text : undefined;
}

function text(node: Node, sf: SourceFile): string {
  return node.getText(sf).replace(/\s+/g, " ");
}

function slash(p: string): string {
  return p.split(path.sep).join("/");
}

/** Files the program reads as if they were on disk, over the real file system. */
function overlay(extra: Record<string, string>) {
  // Windows paths compare without case: the compiler may spell a drive letter differently.
  const key = (f: string) => (process.platform === "win32" ? slash(path.resolve(f)).toLowerCase() : slash(path.resolve(f)));
  const files = new Map(Object.entries(extra).map(([f, content]) => [key(f), content]));
  if (!files.size) return undefined;
  return {
    readFile: (f: string) => files.get(key(f)),
    fileExists: (f: string) => (files.has(key(f)) ? true : undefined),
    getAccessibleEntries: (dir: string) => {
      const added = [...files.keys()].filter((f) => path.posix.dirname(f) === key(dir)).map((f) => path.basename(Object.keys(extra).find((e) => key(e) === f)!));
      if (!added.length) return undefined;
      const real = readdirSync(dir, { withFileTypes: true });
      return { files: [...real.filter((d) => d.isFile()).map((d) => d.name), ...added], directories: real.filter((d) => d.isDirectory()).map((d) => d.name) };
    },
  };
}

