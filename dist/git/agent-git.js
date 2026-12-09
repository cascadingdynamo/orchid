import path from "node:path";
import { agentRepoGit, globalConfigValues } from "./daemon-git.js";
import { GIT_LINE } from "../text/lines.js";
/** Variables that change which config or repository git reads beyond GIT_DIR and GIT_WORK_TREE: Orchid cannot follow them. */
const UNFOLLOWED = /^GIT_(COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_NOSYSTEM|CONFIG_PARAMETERS|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/;
/**
 * A config key as git compares it: section and name in lower case, a subsection as written.
 * `branch.Feat.pushRemote` is `branch.Feat.pushremote`.
 */
export function configKey(key) {
    const first = key.indexOf(".");
    const last = key.lastIndexOf(".");
    if (first < 0)
        return key.toLowerCase();
    if (first === last)
        return key.toLowerCase();
    return `${key.slice(0, first).toLowerCase()}${key.slice(first, last)}${key.slice(last).toLowerCase()}`;
}
/** `k=v` (or a bare `k`, which git reads as true) as a pair. */
function pair(kv) {
    const eq = kv.indexOf("=");
    return eq < 0 ? [configKey(kv), "true"] : [configKey(kv.slice(0, eq)), kv.slice(eq + 1)];
}
/**
 * Read an agent's git command (`options` as git-args.ts read them, `env` the variables it sets) as
 * where Orchid's git may work. `resolve` turns a path word into a path from a folder, or undefined
 * when it is only known when the command runs; the default joins plainly.
 */
export function agentGitWhere(dir, options, vars, resolve = (from, p) => (path.isAbsolute(p) ? p : from === undefined ? undefined : path.resolve(from, p))) {
    const w = { dir, config: [], unknown: false, args: [] };
    const at = (p) => resolve(w.dir, p);
    // Windows reads variable names in any case (`git_dir` is GIT_DIR).
    const env = process.platform === "win32" ? Object.fromEntries(Object.entries(vars).map(([k, v]) => [k.toUpperCase(), v])) : vars;
    for (const k of Object.keys(env))
        if (UNFOLLOWED.test(k))
            w.unknown = true;
    const count = Number(env.GIT_CONFIG_COUNT) || 0;
    for (let i = 0; i < count; i++) {
        const key = env[`GIT_CONFIG_KEY_${i}`];
        if (key === undefined)
            w.unknown = true;
        else
            w.config.push([configKey(key), env[`GIT_CONFIG_VALUE_${i}`] ?? ""]);
    }
    // Git applies every -C first, then reads a relative --git-dir, --work-tree, GIT_DIR or
    // GIT_WORK_TREE from the last one; an option beats its variable.
    const places = [];
    for (const o of options) {
        const value = o.value ?? "";
        if (o.name === "-C")
            w.dir = at(value);
        else if (o.name === "-c")
            w.config.push(pair(value));
        else if (o.name === "--config-env") {
            const [key, name] = pair(value);
            const variable = env[process.platform === "win32" ? name.toUpperCase() : name];
            if (variable === undefined)
                w.unknown = true;
            else
                w.config.push([key, variable]);
        }
        else if (o.name === "--git-dir" || o.name === "--work-tree")
            places.push([o.name, value]);
        else if (o.name === "--bare")
            places.push(["--git-dir", w.dir ?? ""]);
        // Everything else (--exec-path, --attr-source, --shallow-file, --namespace, -p ...) stays out.
    }
    if (env.GIT_DIR !== undefined && !places.some(([f]) => f === "--git-dir"))
        places.push(["--git-dir", env.GIT_DIR]);
    if (env.GIT_WORK_TREE !== undefined && !places.some(([f]) => f === "--work-tree"))
        places.push(["--work-tree", env.GIT_WORK_TREE]);
    for (const [flag, value] of places) {
        const p = value === "" ? undefined : at(value);
        if (p === undefined)
            w.unknown = true;
        else if (flag === "--git-dir")
            w.gitDir = p;
        else
            w.workTree = p;
    }
    if (w.dir !== undefined)
        w.args.push("-C", w.dir);
    if (w.gitDir !== undefined)
        w.args.push(`--git-dir=${w.gitDir}`);
    if (w.workTree !== undefined)
        w.args.push(`--work-tree=${w.workTree}`);
    return w;
}
/** The words that stand for `w` in front of a subcommand (for an alias read again): location and `-c`, as git would read them. */
export function agentGitWords(w) {
    return [...w.args, ...w.config.flatMap(([k, v]) => ["-c", `${k}=${v}`])];
}
/**
 * Orchid's git where the command works, with nothing else of the command's: its output trimmed, or
 * undefined when git fails or where is not known.
 */
export function agentGitOut(w, args) {
    if (w.unknown || w.dir === undefined)
        return undefined;
    try {
        // The repository may be one the agent made: through the one hardened entry (#317).
        return agentRepoGit([...w.args, ...args], { cwd: w.dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    }
    catch {
        return undefined;
    }
}
const gitDirs = new WeakMap();
/** The git folder the command works in, asked of git through the hardened entry (once per `w`). */
function gitDirOf(w) {
    if (!gitDirs.has(w))
        gitDirs.set(w, agentGitOut(w, ["rev-parse", "--absolute-git-dir"]));
    return gitDirs.get(w);
}
/**
 * A config value as the command's git would read it: the last `-c` that sets it, else the
 * repository's, else the owner's global config's. Orchid's git reads each as data: the repository's
 * through the hardened entry, which reads no global config (#317), so the global value is read on
 * its own (globalConfigValues), with the files it includes and the `includeIf` conditions that
 * match in the command's git folder. `all`: every value, the global ones first.
 */
export function agentConfig(w, key, all = false) {
    const k = configKey(key);
    const set = w.config.filter(([ck]) => ck === k).map(([, v]) => v);
    if (!all && set.length)
        return set.at(-1);
    if (w.unknown || w.dir === undefined)
        return undefined;
    const stored = agentGitOut(w, ["config", all ? "--get-all" : "--get", key]);
    const global = globalConfigValues(key, gitDirOf(w));
    if (!all)
        return stored ?? global.at(-1);
    const values = [...global, ...(stored ? stored.split(GIT_LINE) : []), ...set];
    return values.length ? values.join("\n") : stored;
}
