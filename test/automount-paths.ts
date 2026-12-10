import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

/**
 * A test looks up only a few made-up paths under an automounted folder (#482).
 *
 * On macOS, /home, /net and /Network are automount points: looking up /home/u asks the automounter,
 * which takes far longer than an ordinary missing file. Code that resolves real paths (the sandbox
 * plan's holds() and readableAround, src/authority/real-path.ts) looked a made-up project under
 * /home/u up about 7,500 times per test in test/authority/socket-reach.test.ts. On Linux each lookup
 * is a quick ENOENT; on macOS CI the file ran past the 20-minute job timeout with no output, because a
 * test that never yields can't be stopped by its own timeout.
 *
 * So, on every platform, a test gets LOOKUP_LIMIT lookups of made-up paths there (a walk up from a
 * real folder under /home on Linux checks /home/.git and the like, and a test may probe a missing home
 * or two); past that, each lookup fails at once as missing, never reaching the automounter, and the
 * test fails afterwards naming the first path (test/setup-env.ts). Plan against a made-up root
 * outside them instead, such as FICTIONAL_HOME, or a real temp folder.
 *
 * Async fs (promises and callbacks) and child processes are not watched: async code yields, so the
 * test's own timeout still fires.
 */

/** A made-up home folder for tests that plan against paths nobody has: not automounted anywhere. */
export const FICTIONAL_HOME = "/orchid-test-none/u";

/** How many made-up automounted paths one test may look up. The hang was about 7,500 per test. */
export const LOOKUP_LIMIT = 200;

/** Top-level folders that are automount points on macOS. */
const AUTOMOUNTED = ["home", "net", "Network"];

/**
 * Whether `p` is a made-up path under an automounted folder: its first two levels (/home/u) are not
 * there. `there` answers for one such folder; on Linux a real /home/<user> is an ordinary folder.
 */
export function automounted(p: string, there: (folder: string) => boolean): boolean {
  if (!p.startsWith("/")) return false;
  const [top, name] = p.split("/").filter(Boolean);
  if (top === undefined || name === undefined || !AUTOMOUNTED.includes(top)) return false;
  return !there(`/${top}/${name}`);
}

/** One test's made-up automounted lookups so far. */
export interface Lookups {
  count: number;
  first?: string;
}

type Lookup = ((...a: unknown[]) => unknown) & { native?: (...a: unknown[]) => unknown };

const asText = (p: unknown): string | undefined => (typeof p === "string" ? p : p instanceof URL && p.protocol === "file:" ? p.pathname : Buffer.isBuffer(p) ? p.toString() : undefined);

/**
 * `original`, counting its lookups of made-up automounted paths in `seen`; past `limit`, such a lookup
 * fails at once as a missing file (existsSync: false) without reaching the disk.
 */
export function guardLookup(name: string, original: Lookup, madeUp: (p: string) => boolean, seen: Lookups, limit = LOOKUP_LIMIT): Lookup {
  const wrap = (label: string, fn: (...a: unknown[]) => unknown) => (...args: unknown[]) => {
    const p = asText(args[0]);
    if (p === undefined || !madeUp(p)) return fn(...args);
    seen.count++;
    seen.first ??= `${label}(${p})`;
    if (seen.count <= limit) return fn(...args);
    if (label === "existsSync") return false;
    // A caller that asked for undefined on a missing path gets it; the counter fails the test.
    const options = args[1];
    if ((label === "statSync" || label === "lstatSync") && typeof options === "object" && options !== null && (options as { throwIfNoEntry?: boolean }).throwIfNoEntry === false) return undefined;
    throw Object.assign(new Error(`ENOENT: a test looked up more than ${limit} made-up paths under an automounted folder, ${p} the latest (test/automount-paths.ts)`), { code: "ENOENT", errno: -2, syscall: label, path: p });
  };
  const wrapped: Lookup = Object.assign(wrap(name, original), original);
  if (original.native) wrapped.native = wrap(`${name}.native`, original.native);
  return wrapped;
}

/** The synchronous lookups the tripwire watches: everything src and the tests use to look at a path. */
const LOOKUPS = ["statSync", "lstatSync", "existsSync", "accessSync", "realpathSync", "readlinkSync", "readdirSync", "opendirSync", "openSync", "readFileSync"] as const;

/**
 * One counter and one set of wrappers per worker process, kept on globalThis: with `--no-isolate` this
 * module loads again for each test file, and a second install would stack wrappers whose old counters
 * never reset and would fake ENOENT in later files.
 */
const INSTALLED = Symbol.for("orchid.test.automountTripwire");
const shared = globalThis as { [INSTALLED]?: Lookups };
const current: Lookups = (shared[INSTALLED] ??= { count: 0 });
const marked = fs as unknown as { [INSTALLED]?: true };

/** The current test's made-up automounted lookups, and starts counting afresh. */
export function takeAutomountLookups(): Lookups {
  const out = { ...current };
  current.count = 0;
  delete current.first;
  return out;
}

/**
 * Installs the tripwire (test/setup-env.ts). `real`: folders a test may legitimately look in (the real
 * home, the temp folder, the checkout); their /home/<name> counts as there without a lookup. Any other
 * /home/<name> is looked up once per worker: one automounter call, not one per lookup below it.
 */
export function installAutomountTripwire(real: string[]): void {
  if (marked[INSTALLED]) return;
  const lstat = fs.lstatSync;
  const known = new Map<string, boolean>();
  for (const r of real) {
    const [top, name] = r.split("/").filter(Boolean);
    if (top !== undefined && name !== undefined && AUTOMOUNTED.includes(top)) known.set(`/${top}/${name}`, true);
  }
  const there = (folder: string): boolean => {
    let t = known.get(folder);
    if (t === undefined) {
      t = lstat(folder, { throwIfNoEntry: false }) !== undefined;
      known.set(folder, t);
    }
    return t;
  };
  const table = fs as unknown as Record<string, Lookup>;
  for (const name of LOOKUPS) table[name] = guardLookup(name, table[name]!, (p) => automounted(p, there), current);
  marked[INSTALLED] = true;
  // `import { lstatSync } from "node:fs"` sees the wrapped functions too.
  syncBuiltinESMExports();
}

/**
 * The folders a test may look in under /home on Linux: the real home, the temp folder, the checkout,
 * and the PATH's folders (npm puts every parent's node_modules/.bin there, /home/node_modules/.bin
 * included, so each command a test starts is looked for there: the machine's, not made up by a test).
 */
export function realFolders(realHome: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const pathDirs = (env.PATH ?? "").split(":").filter((d) => d.startsWith("/"));
  return [realHome, os.homedir(), os.tmpdir(), process.cwd(), ...pathDirs].filter((p): p is string => !!p);
}
