import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentSocketPath } from "../daemon/rpc.js";
import { orchestratorPlace, SESSION_FILES, worktreesRoot } from "../git/admin.js";
import { placesIn } from "../git/daemon-git.js";
import { enabledPluginDirs } from "../skills/skills.js";
import { allowEntryProblem } from "../supervisor/restricted.js";
import { appMenuDirs, orchidPrivateDirs, orchidStateDirs, orchidStateFiles } from "../setup/user-paths.js";
import { orchidEnvFile } from "../setup/env.js";
import { pathKey, streamless, tryReal } from "./real-path.js";
export const DEFAULT_AGENT_SANDBOX = { required: true, extraWrite: [], extraDenyRead: [], restricted: { allow: [] } };
/** Validate the `agentSandbox` section; `file` names the config in errors. */
function restrictedAllow(entries, file) {
    for (const e of entries) {
        const problem = allowEntryProblem(e);
        if (problem)
            throw new Error(`${file}: agentSandbox.restricted.allow: ${problem}.`);
    }
    return entries;
}
export function agentSandboxConfig(raw, file) {
    if (raw === undefined)
        return { ...DEFAULT_AGENT_SANDBOX, restricted: { allow: [] } };
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error(`${file}: agentSandbox must be an object`);
    const r = raw;
    const known = new Set(["required", "allowedDomains", "extraWrite", "extraDenyRead", "restricted"]);
    const extra = Object.keys(r).find((k) => !known.has(k));
    if (extra)
        throw new Error(`${file}: agentSandbox.${extra} is not a setting. Settings: ${[...known].join(", ")}`);
    if (r.required !== undefined && typeof r.required !== "boolean")
        throw new Error(`${file}: agentSandbox.required must be true or false`);
    const list = (key, v, check, what) => {
        if (v === undefined)
            return [];
        if (!Array.isArray(v) || v.some((s) => typeof s !== "string" || !check(s)))
            throw new Error(`${file}: agentSandbox.${key} must be a list of ${what}`);
        return v;
    };
    const absolute = (s) => path.isAbsolute(s) || s.startsWith("~/");
    const domain = (s) => /^(\*\.)?[A-Za-z0-9.-]+(:\d+)?$/.test(s) && s !== "*";
    const restricted = r.restricted === undefined ? {} : r.restricted;
    if (!restricted || typeof restricted !== "object" || Array.isArray(restricted))
        throw new Error(`${file}: agentSandbox.restricted must be an object`);
    return {
        required: r.required ?? true,
        ...(r.allowedDomains !== undefined ? { allowedDomains: list("allowedDomains", r.allowedDomains, domain, "host names such as registry.npmjs.org (no bare *)") } : {}),
        extraWrite: list("extraWrite", r.extraWrite, absolute, "absolute or ~/ paths"),
        extraDenyRead: list("extraDenyRead", r.extraDenyRead, absolute, "absolute or ~/ paths"),
        restricted: { allow: restrictedAllow(list("restricted.allow", restricted.allow, (s) => s.trim() !== "", "exact commands"), file) },
    };
}
/**
 * Secrets no agent reads, in the sandbox (denyRead) and in restricted mode (refused before it
 * runs). Claude Code itself reads its own login outside the sandbox, so denying
 * ~/.claude/.credentials.json to commands does not log the session out. Use credentialPaths(), which
 * adds Orchid's private folder wherever this environment puts it.
 */
export const CREDENTIAL_PATHS = [
    "~/.ssh",
    "~/.gnupg",
    "~/.aws",
    "~/.azure",
    "~/.config/gcloud",
    "~/.kube",
    "~/.docker/config.json",
    "~/.config/gh",
    "~/.config/glab-cli",
    "~/.config/tea",
    "~/.config/orchid",
    "~/.git-credentials",
    "~/.config/git/credentials",
    "~/.netrc",
    "~/.npmrc",
    "~/.yarnrc.yml",
    "~/.pypirc",
    "~/.cargo/credentials.toml",
    "~/.cargo/credentials",
    "~/.local/share/keyrings",
    "~/.local/share/kwalletd",
    "~/.kde/share/apps/kwallet",
    "~/.password-store",
    "~/.claude/.credentials.json",
    "~/.claude.json",
    "~/.local/share/orchid",
];
/** `~/x` to an absolute path. */
export function expandHome(p, home = os.homedir()) {
    return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}
/**
 * The credential paths, absolute: CREDENTIAL_PATHS plus Orchid's private user folder wherever it
 * may be ($XDG_CONFIG_HOME/orchid, %APPDATA%\orchid), from the same helper
 * the write side uses (src/setup/user-paths.ts), and the secrets file itself where ORCHID_ENV_FILE
 * puts it elsewhere (it holds the GitHub token, #80). Also Orchid's machine state wherever it may
 * be, and the account database (spend and usage of every project) and job queue with their SQLite
 * side files where ORCHID_ACCOUNT_DB and ORCHID_JOBS_DB put them elsewhere (#221): resolved by the
 * same helpers that open them, so the hidden file is the opened one.
 */
export function credentialPaths(env = process.env, home = os.homedir()) {
    return [...new Set([...CREDENTIAL_PATHS.map((p) => expandHome(p, home)), ...orchidPrivateDirs(env, home), path.resolve(orchidEnvFile(env)), ...orchidStateDirs(env, home), ...orchidStateFiles(env, home)])];
}
/**
 * Folders no agent writes, in the sandbox (denyWrite) and in every mode's refusals: the app menu,
 * where an entry's Exec runs as the owner, and Orchid's machine state, which holds the empty folder
 * git takes hooks from on Windows and tools run in (src/setup/empty-dir.ts, #184).
 */
export function writeDeniedPaths(env = process.env, home = os.homedir()) {
    return [...new Set([...appMenuDirs(env, home), ...orchidStateDirs(env, home)])];
}
/**
 * Whether `file` is one of `list` (or under one), judged where it really leads and as written;
 * undefined when not or when `allowed` covers it. A path that cannot be resolved (a link loop)
 * counts as a hit unless `unresolved` is "pass" (a caller whose other checks refuse it already).
 */
function pathUnder(file, list, home, allowed, unresolved = "hit") {
    const raw = expandHome(file, home);
    // Judged where it really leads (links followed, `link/..` as the OS walks it) and as written.
    // A stream (`id_rsa::$DATA`, or `https:` from a URL in a command) is judged as its file (#180).
    const real = tryReal(streamless(path.isAbsolute(raw) ? raw : process.cwd() + path.sep + raw));
    if (real === undefined)
        return unresolved === "hit" ? file : undefined;
    // Compared by pathKey (#180): on Windows and macOS `~/.SSH/id_rsa` is ~/.ssh/id_rsa, made yet or not.
    const judge = (at) => {
        const abs = pathKey(at);
        const under = (place) => {
            const dir = pathKey(place);
            return abs === dir || abs.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
        };
        // Orchid's own install lives under ~/.local/share/orchid (the keeper's copy) and must stay readable.
        if (allowed.some((a) => under(path.resolve(expandHome(a, home)))))
            return undefined;
        return list.find((c) => under(path.resolve(expandHome(c, home))));
    };
    return judge(real) ?? judge(path.resolve(raw));
}
/** Whether `file` is one of the credential paths (or under one), for restricted mode and the Read tool. */
export function credentialPath(file, extra = [], home = os.homedir(), allowed = [], env = process.env) {
    return pathUnder(file, [...credentialPaths(env, home), ...extra], home, allowed);
}
/** Whether `file` is in a folder no agent writes (writeDeniedPaths), for the Write/Edit tools and Bash. */
export function writeDeniedPath(file, env = process.env, home = os.homedir()) {
    // An unresolvable path is refused by the edit and shell checks, with their own reason.
    return pathUnder(file, writeDeniedPaths(env, home), home, [], "pass");
}
/** Where a project's stream worktrees go: `<project>-worktrees/` next to it, like `<project>-checks/`. */
export { worktreesRoot };
export function checksRoot(root) {
    return path.join(path.dirname(root), `${path.basename(root)}-checks`);
}
/** Agents' own package caches, so a poisoned cache never reaches the owner's own npm or tools. */
export function agentCacheDir(root) {
    return path.join(worktreesRoot(root), ".agent-cache");
}
/** One agent's own package caches, inside agentCacheDir: a session's sandbox writes only its own (#106). */
export function sessionCacheDir(root, agent) {
    return path.join(agentCacheDir(root), agent);
}
/** The other agents' caches beside `own` in agentCacheDir. */
function otherCaches(root, own) {
    const dir = agentCacheDir(root);
    if (!existsSync(dir))
        return [];
    return readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(dir, e.name))
        .filter((p) => p !== own);
}
/**
 * Unix sockets that reach past the sandbox: the session and system buses (`systemd-run --user`
 * starts a process outside it), Docker, the SSH and GPG agents. On Linux the sandbox's seccomp
 * filter blocks every Unix socket unless all are allowed (allowUnixSockets is honoured on macOS
 * only), and agents need one, the daemon's; so all are allowed and these are hidden instead.
 * Abstract sockets are bound to the network namespace, which the sandbox does not share.
 */
export function socketDenies(env = process.env, uid = process.getuid?.()) {
    return [
        ...(uid !== undefined ? [`/run/user/${uid}`] : []),
        ...(env.XDG_RUNTIME_DIR ? [env.XDG_RUNTIME_DIR] : []),
        "/run/dbus",
        "/var/run/dbus",
        "/run/docker.sock",
        "/var/run/docker.sock",
        "/run/containerd",
        "/run/podman",
        "/run/systemd/private",
        ...(env.SSH_AUTH_SOCK ? [path.dirname(env.SSH_AUTH_SOCK)] : []),
        "/tmp/.X11-unix",
    ];
}
/** The hosts each lockfile's package manager downloads from. */
const REGISTRIES = [
    ["package-lock.json", ["registry.npmjs.org"]],
    ["npm-shrinkwrap.json", ["registry.npmjs.org"]],
    ["pnpm-lock.yaml", ["registry.npmjs.org"]],
    ["yarn.lock", ["registry.yarnpkg.com", "registry.npmjs.org", "repo.yarnpkg.com"]],
    ["bun.lockb", ["registry.npmjs.org"]],
    ["requirements.txt", ["pypi.org", "files.pythonhosted.org"]],
    ["poetry.lock", ["pypi.org", "files.pythonhosted.org"]],
    ["uv.lock", ["pypi.org", "files.pythonhosted.org"]],
    ["Cargo.lock", ["crates.io", "index.crates.io", "static.crates.io"]],
    ["go.sum", ["proxy.golang.org", "sum.golang.org"]],
];
/** The default allowlist: the registries the project's lockfiles name, else npm's. */
export function defaultDomains(root, exists = existsSync) {
    const hosts = REGISTRIES.filter(([f]) => exists(path.join(root, f))).flatMap(([, h]) => h);
    return hosts.length ? [...new Set(hosts)] : ["registry.npmjs.org"];
}
/** Whether a program is on PATH. */
export function onPath(name, env = process.env) {
    const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
    return dirs.some((d) => existsSync(path.join(d, name)));
}
/**
 * Checked against Claude Code's docs (sandboxing.md, 2026-12-05) and the SDK's types (0.3.336):
 * macOS uses Seatbelt, Linux and WSL2 bubblewrap plus socat, native Windows has no sandbox.
 */
export function sandboxSupport(platform = process.platform, has = (n) => onPath(n)) {
    if (platform === "darwin")
        return { supported: true, missing: [] };
    if (platform === "linux") {
        const missing = ["bwrap", "socat"].filter((p) => !has(p));
        return missing.length ? { supported: false, missing, reason: `the sandbox needs ${missing.join(" and ")}, which ${missing.length > 1 ? "are" : "is"} not installed` } : { supported: true, missing: [] };
    }
    if (platform === "win32")
        return { supported: false, missing: [], reason: "Claude Code has no sandbox on native Windows (it needs WSL2)" };
    return { supported: false, missing: [], reason: `Claude Code has no sandbox on ${platform}` };
}
/** The two ways forward on native Windows (#111): WSL2 with the sandbox, or restricted mode. */
const WINDOWS_FIX = [
    "Either run Orchid under WSL2, where the sandbox works: `wsl -l -v` must show VERSION 2; keep the project on WSL's own disk (not under /mnt/<drive>, e.g. /mnt/c or /mnt/d) and install Claude Code inside WSL.",
    'Or set "agentSandbox": { "required": false } in orchid.config.json to run agents unsandboxed in restricted mode, where every command past reading asks you first.',
];
/** The install commands doctor and the alert give for missing Linux programs. */
export function installHelp(support) {
    if (!support.missing.length)
        return [];
    return [
        "Arch-based: sudo pacman -S bubblewrap socat",
        "Ubuntu-based: sudo apt install bubblewrap socat",
        "On Ubuntu 24.04 and later AppArmor may stop bubblewrap: if `sysctl kernel.apparmor_restrict_unprivileged_userns` prints 1, add the bwrap profile from https://code.claude.com/docs/en/sandboxing (Set up Linux and WSL2), then `sudo systemctl reload apparmor`.",
    ];
}
/** The folders under ~/.claude/plugins that hold plugin code; the rest (data/, the plugin lists) stays hidden. */
const PLUGIN_CODE = ["cache", "marketplaces", "synced"];
/**
 * What commands may read inside Claude Code's hidden folder, read-only (#264): ~/.claude/skills and
 * the folders of the plugins the session loads, so a skill's bundled scripts run. A plugin folder
 * counts only strictly inside one of PLUGIN_CODE, judged where it really leads (the sandbox binds a
 * link's target), so no entry can show transcripts, credentials, plugin data or anything outside.
 */
export function skillReadPaths(root, home, plugins = []) {
    const claude = path.join(home, ".claude");
    const real = tryReal;
    const claudeReal = real(claude);
    if (!claudeReal)
        return [];
    const inside = (p, dir) => p.startsWith(dir + path.sep);
    const out = [];
    const skills = path.join(claude, "skills");
    if (real(skills) === path.join(claudeReal, "skills"))
        out.push(skills);
    const areas = PLUGIN_CODE.map((a) => path.join(claudeReal, "plugins", a));
    for (const dir of [...enabledPluginDirs(root, home), ...plugins]) {
        const at = real(path.resolve(dir));
        if (at && areas.some((a) => inside(at, a)))
            out.push(at);
    }
    return [...new Set(out)];
}
/** Error text that means a file could not be read. */
const READ_FAILED = /No such file|cannot access|can't open|cannot find|not found|does not exist/i;
/** Absolute or ~/ paths in a piece of text. */
const PATH_WORDS = /(?<![\w.\-/~$])(?:~(?=\/)|\/)[^\s'"`:;,()<>|&]+/g;
/** A redirect and its target (`>`, `>>`, `2>`, `&>`, `>|`). */
const REDIRECT = /[0-9&]?>>?\|?\s*\S+/g;
/** A `tee` and its arguments, up to the end of its command. */
const TEE = /(?<![\w.\-/])tee\b[^|;&<>\n]*/g;
/**
 * The command after quote removal, with $HOME and ${HOME} replaced by `home` where the shell expands
 * them (unquoted or in double quotes, not in single quotes or escaped), and for each character of
 * the result whether it was quoted or escaped, so a ~ the shell leaves alone is told apart (#296).
 * Close enough for spotting paths; the shell reader (src/shell) keeps no per-character quoting.
 */
function homeExpanded(command, home) {
    let text = "";
    const quoted = [];
    const put = (s, q) => {
        text += s;
        for (let k = 0; k < s.length; k++)
            quoted.push(q);
    };
    let state = "none";
    for (let i = 0; i < command.length; i++) {
        const c = command.charAt(i);
        if (state === "single" || state === "ansi") {
            if (c === "'")
                state = "none";
            else if (c === "\\" && state === "ansi")
                put(command.charAt(++i), true);
            else
                put(c, true);
            continue;
        }
        // In double quotes a backslash escapes only $ ` " \ and a newline; elsewhere any character.
        if (c === "\\" && (state === "none" || /[$`"\\\n]/.test(command.charAt(i + 1)))) {
            put(command.charAt(++i), true);
            continue;
        }
        const name = /^\$(?:HOME(?!\w)|\{HOME\})/.exec(command.slice(i));
        if (name) {
            put(home, state === "double");
            i += name[0].length - 1;
            continue;
        }
        if (state === "double") {
            if (c === '"')
                state = "none";
            else
                put(c, true);
            continue;
        }
        if (c === "'")
            state = "single";
        else if (c === '"')
            state = "double";
        else if (c === "$" && command[i + 1] === "'") {
            state = "ansi";
            i++;
        }
        else
            put(c, false);
    }
    return { text, quoted };
}
/**
 * Whether a failed command's "No such file" was the sandbox hiding a path, not a missing file (#264):
 * a path that a denied folder covers and no allowed read does. The path comes from the error lines
 * themselves when they name any, so a failure elsewhere is never blamed on a hidden path the command
 * only wrote to; only when they name none, the paths the command reads (redirect and tee targets
 * left out). Of several hidden paths, one the command names comes first (#296).
 */
export function hiddenRead(command, output, fs, home = os.homedir()) {
    const errors = output.split("\n").filter((l) => READ_FAILED.test(l));
    if (!errors.length)
        return undefined;
    const expand = (word) => path.resolve(word.startsWith("~") ? path.join(home, word.slice(1)) : word);
    const { text: cmd, quoted } = homeExpanded(command, home);
    const targets = [...cmd.matchAll(REDIRECT), ...cmd.matchAll(TEE)].filter((m) => !quoted[m.index]).map((m) => [m.index, m.index + m[0].length]);
    const writes = [];
    const reads = [];
    for (const m of cmd.matchAll(PATH_WORDS)) {
        // The shell expands ~ only unquoted and unescaped: a quoted one is the text "~", no path (#296).
        if (m[0].startsWith("~") && quoted[m.index])
            continue;
        (targets.some(([a, b]) => m.index >= a && m.index < b) ? writes : reads).push(expand(m[0]));
    }
    const inErrors = errors.flatMap((l) => l.match(PATH_WORDS) ?? []).map(expand);
    const inError = inErrors.length > 0;
    const under = (p, dir) => p === dir || p.startsWith(dir + path.sep);
    const hits = [];
    for (const p of inError ? inErrors : reads) {
        const folder = fs.denyRead.find((d) => under(p, d));
        if (!folder || fs.allowRead.some((a) => under(p, a)))
            continue;
        const names = (list) => list.some((c) => under(p, c) && under(c, folder));
        const read = names(reads);
        const write = !read && names(writes);
        hits.push({ path: p, folder, inError, named: read || write, access: write ? "write" : "read" });
    }
    return hits.find((h) => h.named) ?? hits[0];
}
/**
 * What the sandbox allows, for one project. Agents write only their own places (clones beside the
 * project, src/git/admin.ts), the temp folder and their caches: the main repository, its `.git`
 * included, is read-only to them, and so is Orchid's machine state. The orchestrator's cwd is its
 * own place, so Claude Code's always-writable cwd is not the main checkout. With `session`, the plan
 * is that one session's: only its place, cache and temp folder are writable, and of the daemon's
 * sockets it reaches only its own.
 */
export function sandboxPlan(input) {
    const home = input.home ?? os.homedir();
    const session = input.session;
    const tmp = session?.tmp ?? input.tmp ?? os.tmpdir();
    const root = input.root;
    const cache = session?.cache ?? agentCacheDir(root);
    const env = { npm_config_cache: path.join(cache, "npm"), XDG_CACHE_HOME: cache, PIP_CACHE_DIR: path.join(cache, "pip"), YARN_CACHE_FOLDER: path.join(cache, "yarn"), ...(session ? { TMPDIR: tmp } : {}) };
    const support = input.support ?? sandboxSupport();
    const fix = installHelp(support);
    if (!support.supported) {
        if (input.config.required) {
            return {
                mode: "refused",
                env,
                mkdirs: [],
                reason: `${support.reason}, and agentSandbox.required is on, so Orchid starts no agents.`,
                fix: fix.length ? fix : (input.platform ?? process.platform) === "win32" ? WINDOWS_FIX : ["Run Orchid under WSL2 (Windows) or Linux, or set agentSandbox.required to false in orchid.config.json to run agents unsandboxed in restricted mode."],
            };
        }
        return { mode: "restricted", env, mkdirs: [cache], reason: `${support.reason}; agentSandbox.required is off, so agents run unsandboxed in restricted mode.`, fix };
    }
    const exists = input.exists ?? existsSync;
    const expand = (p) => expandHome(p, home);
    const wt = worktreesRoot(root);
    // Each place Orchid made, never the areas themselves: only Orchid creates places (a folder an
    // agent made at an area's top, or its .git, would be somewhere Orchid's git might run). The plan
    // is made again before every command, so a place made mid-session is writable from then on.
    const allPlaces = input.places ?? [...placesIn(root, "worktrees"), ...placesIn(root, "checks")];
    const places = session ? [session.place] : allPlaces;
    // A session's own place and cache only, whatever extraWrite covers: every other place and agent
    // cache stays read-only to it (denyWrite wins over allowWrite).
    const others = session ? [...allPlaces.filter((p) => p !== session.place), ...otherCaches(root, session.cache)] : [];
    const allowWrite = [...places, cache, tmp, ...input.config.extraWrite.map(expand)];
    // The whole main checkout (and its .git, .orchid with the ledger, mirrors and backup.git), and the
    // Claude Code files the orchestrator's session reads from its cwd.
    const place = orchestratorPlace(root);
    const planEnv = input.env ?? process.env;
    const denyWrite = [root, ...others, ...SESSION_FILES.map((f) => path.join(place, f)), ...writeDeniedPaths(planEnv, home)];
    // Other projects next to this one stay unread; this project, its worktrees and checks do not.
    const parent = path.dirname(root);
    // Only a folder of projects inside the home directory (~/Projects): never home itself, /tmp or /.
    const underHome = path.relative(home, parent);
    // (On Windows a temp folder on another drive is a path, not `..`: it is outside too.)
    const toTmp = path.relative(parent, tmp);
    const holdsTmp = toTmp === "" || (!toTmp.startsWith("..") && !path.isAbsolute(toTmp));
    const siblings = underHome && !underHome.startsWith("..") && !path.isAbsolute(underHome) && !holdsTmp ? [parent] : [];
    const linux = (input.platform ?? process.platform) === "linux";
    const sockets = linux ? socketDenies(planEnv).filter((p) => p !== tmp && !tmp.startsWith(p + path.sep)) : [];
    // Claude Code's own folder (transcripts of every session, settings) and the daemon's mirrors of
    // agents' clones. Orchid's machine state (the job queue, account readings, update requests) is in
    // credentialPaths, so the Read tool and the shell's name check refuse it too.
    const private_ = [path.join(home, ".claude"), path.join(root, ".orchid", "mirrors"), path.join(root, ".orchid", "backup.git"), path.join(root, ".orchid", "staging")];
    // A session reaches the daemon only through its own socket: the others in .orchid/run/ are hidden.
    const run = session ? [path.join(root, ".orchid", "run")] : [];
    const denyRead = [...credentialPaths(planEnv, home), ...private_, ...siblings, ...sockets, ...run, ...input.config.extraDenyRead.map(expand)];
    // Claude Code sources its shell snapshot from ~/.claude before each command.
    // Skills' and plugins' own folders, read-only, so a skill's bundled scripts run (#264).
    const allowRead = [...(siblings.length ? [root, wt, checksRoot(root)] : []), ...(input.orchidRoot ? [input.orchidRoot] : []), path.join(home, ".claude", "shell-snapshots"), ...skillReadPaths(root, home, input.plugins), ...(session ? [session.socket] : [])];
    return {
        mode: "sandboxed",
        env,
        mkdirs: session ? [wt, checksRoot(root), cache, tmp] : [wt, checksRoot(root), cache].filter((d) => d !== tmp),
        fix: [],
        settings: {
            enabled: true,
            // The SDK's default for enabled: true is already true; set it so a change of default cannot run agents unsandboxed.
            failIfUnavailable: true,
            // False: every sandboxed command still goes through Orchid's canUseTool (judgeBash, the destructive and approval checks).
            autoAllowBashIfSandboxed: false,
            // False: Claude Code ignores dangerouslyDisableSandbox, so no allow rule can approve an unsandboxed retry.
            allowUnsandboxedCommands: false,
            excludedCommands: [],
            filesystem: { allowWrite: [...new Set(allowWrite)], denyWrite: [...new Set(denyWrite)], denyRead: [...new Set(denyRead)], allowRead: [...new Set(allowRead)].filter((p) => exists(p) || p === root || p === session?.socket) },
            network: {
                allowedDomains: input.config.allowedDomains ?? defaultDomains(root, exists),
                strictAllowlist: true,
                allowLocalBinding: false,
                // The daemon's socket (a session's own, with `session`), through which agents' `orchid` commands run (src/daemon/rpc.ts). Honoured
                // on macOS; on Linux the list is ignored, so all Unix sockets are open and socketDenies hides the dangerous ones.
                allowUnixSockets: [session?.socket ?? agentSocketPath(root)],
                allowAllUnixSockets: linux,
            },
        },
    };
}
/** The lasting label for agents running without the OS sandbox: Discord presence, the board, `orchid status`, doctor. */
export const UNSANDBOXED_BADGE = "Unsandboxed: restricted";
/** Where the ledger keeps the mode the current session runs in, for `orchid status`, Discord and doctor. */
export const MODE_SETTING = "sandbox.mode";
/** The lasting badge for status and Discord, or undefined when agents run sandboxed (or not at all). */
export function modeBadge(ledger) {
    return ledger.getSetting(MODE_SETTING) === "restricted" ? UNSANDBOXED_BADGE : undefined;
}
