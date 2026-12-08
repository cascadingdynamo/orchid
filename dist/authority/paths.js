import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
/**
 * What an agent may not edit, for the orchestrator and workers alike: one list, read by the
 * supervisor's permission callback and the PreToolUse hook. Before, the orchestrator's limits
 * lived in the hook and a worker had none (it could rewrite the main checkout's gates).
 */
/** Files no agent edits in the main checkout. */
export const PROTECTED_FILES = ["orchid.config.json", ".claude/settings.json", ".claude/settings.local.json"];
/** Settings files match by name anywhere (`.claude/settings*.json`), in any checkout. */
const SETTINGS = /(^|\/)\.claude\/settings[^/]*\.json$/;
/** The config keys only the owner changes, in any checkout (a worktree's config lands on main). */
export const OWNER_CONFIG_KEYS = [
    "gates", "enforcement", "actors", "attribution", "questions", "idle", "discord",
    "allowedTools", "workerBash", "orchestratorBash", "skillBash", "orchestratorEditable", "permissionMode", "requireLedgerEntryForAgents",
    "agentSandbox", "backups",
];
/**
 * The only places under `.orchid/` an agent edits with the Edit tools: task plans, stream notes,
 * and drafts for the owner. Everything else there is the daemon's own (the ledger, the lock,
 * backup.git, run/, staging/, mirrors, STATE.md): it changes only through `orchid` commands.
 * The default orchestratorEditable names these, not all of `.orchid/`.
 */
export const AGENT_STATE = [".orchid/plans/", ".orchid/streams/", ".orchid/skills/drafts/", ".orchid/decisions/drafts/"];
export const PURPOSE_START = "<!-- orchid:purpose";
export const PURPOSE_END = "<!-- /orchid:purpose -->";
/**
 * `p` with `..` and every symlink resolved, also where the path does not exist yet: each component
 * that is a symlink is followed (a dangling one too, to where it points), and the components past
 * the last existing one are kept as written. Gives up after 40 links (a loop) and returns `p`
 * resolved as far as it got.
 */
export function real(p) {
    const todo = path.resolve(p).split(path.sep).filter(Boolean);
    let done = path.parse(path.resolve(p)).root;
    let hops = 0;
    while (todo.length) {
        const part = todo.shift();
        if (part === "..") {
            done = path.dirname(done);
            continue;
        }
        const next = path.join(done, part);
        let link;
        try {
            if (lstatSync(next).isSymbolicLink())
                link = readlinkSync(next);
        }
        catch {
            link = undefined;
        }
        if (link === undefined || ++hops > 40) {
            done = next;
            continue;
        }
        const target = path.resolve(done, link);
        todo.unshift(...target.split(path.sep).filter(Boolean));
        done = path.parse(target).root;
    }
    return done;
}
function inside(dir, file) {
    const rel = path.relative(real(dir), real(file));
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep).join("/") : undefined;
}
/** The file as it would be after the edit, or undefined when Orchid cannot tell. */
export function contentAfter(tool, input, current) {
    if (tool === "Write")
        return typeof input.content === "string" ? input.content : undefined;
    const apply = (text, e) => {
        const from = String(e.old_string ?? "");
        const to = String(e.new_string ?? "");
        if (!from)
            return to + text;
        return e.replace_all ? text.split(from).join(to) : text.replace(from, () => to);
    };
    if (tool === "Edit")
        return apply(current, input);
    if (tool === "MultiEdit" && Array.isArray(input.edits))
        return input.edits.reduce(apply, current);
    return undefined;
}
function purposeOf(text) {
    const a = text.indexOf(PURPOSE_START);
    const b = text.indexOf(PURPOSE_END);
    return a >= 0 && b > a ? text.slice(a, b) : a >= 0 ? text.slice(a) : "";
}
function ownerKeys(text) {
    try {
        const raw = JSON.parse(text);
        return JSON.stringify(OWNER_CONFIG_KEYS.map((k) => raw[k] ?? null));
    }
    catch {
        return undefined;
    }
}
const segments = (rel) => rel.split("/");
export const PROTECTED = [
    { match: (rel) => segments(rel).includes(".git"), why: () => "Agents do not edit .git." },
    // Git's own config can name programs git runs (aliases with !, pagers, hooks).
    { match: (rel) => /(^|\/)\.gitconfig$|(^|\/)\.config\/git\//.test(rel), why: () => "Git's config can run programs; only the owner changes it." },
    { match: (rel) => SETTINGS.test(rel), why: (rel) => `${rel} holds Claude Code's permissions; only the owner changes it.` },
    // The ledger and the supervisor's lock are written only through Orchid, by every agent.
    { match: (rel) => /^\.orchid\/(orchid\.db.*|supervisor\.json)$/.test(rel), why: () => "Orchid's ledger and lock change only through `orchid` commands." },
    // The rest of the daemon's state (backup.git, run/, staging/, mirrors ...), by every agent.
    {
        match: (rel) => segments(rel)[0] === ".orchid" && !AGENT_STATE.some((p) => rel.startsWith(p)),
        why: (rel) => `${rel} is the daemon's own state; it changes only through \`orchid\` commands. Agents edit only ${AGENT_STATE.join(", ")}.`,
    },
    { match: (rel, kind) => kind === "worker" && segments(rel)[0] === ".orchid", why: () => ".orchid/ is Orchid's state; workers record through `orchid` commands." },
    {
        match: (rel) => path.posix.basename(rel) === "orchid.config.json",
        why: () => `${OWNER_CONFIG_KEYS.slice(0, 6).join(", ")} and the permission lists in orchid.config.json are the owner's: change other keys only, with the Edit tool.`,
        partial: "config",
    },
    { match: (rel) => path.posix.basename(rel) === "ROADMAP.md", why: () => "The purpose section of ROADMAP.md is the owner's (orchid purpose set); edit the rest with the Edit tool.", partial: "purpose" },
];
/** A path relative to the main checkout or the worktree, or as written when it is in neither. */
function relativeTo(file, root, worktree) {
    const inTree = worktree ? inside(worktree, file) : undefined;
    if (inTree !== undefined)
        return { rel: inTree, mainCheckout: false };
    const inRoot = inside(root, file);
    if (inRoot !== undefined)
        return { rel: inRoot, mainCheckout: true };
    return { rel: file.split(path.sep).join("/"), mainCheckout: false };
}
/**
 * Why an agent's shell may not write `file`, or undefined. A shell write's result cannot be read
 * before it happens, so files an edit may change in part (the config, ROADMAP.md) are refused
 * whole here. `file` is absolute, or relative when Orchid cannot tell where the command runs: it
 * is then judged by its name.
 */
export function shellWriteProblem(file, scope) {
    const { rel, mainCheckout } = path.isAbsolute(file) ? relativeTo(file, scope.root, scope.worktree) : { rel: path.posix.normalize(file.split(path.sep).join("/")), mainCheckout: false };
    const hit = PROTECTED.find((p) => p.match(rel, scope.kind, mainCheckout));
    return hit ? hit.why(rel) : undefined;
}
/**
 * Why a change to `rel` (relative to the repository) on a branch must wait for the owner before it
 * lands, or undefined. The same list as for edits, as seen from the main checkout once merged: for
 * the root orchid.config.json only its owner keys count, and for ROADMAP.md only the purpose.
 * `before`/`after` are the file's text on the base and the branch (undefined: absent).
 */
export function protectedChange(rel, before, after) {
    const hit = PROTECTED.find((p) => p.match(rel, "orchestrator", true));
    if (!hit)
        return undefined;
    if (hit.partial === "config") {
        if (rel !== "orchid.config.json")
            return undefined;
        const a = ownerKeys(before ?? "{}");
        const b = ownerKeys(after ?? "{}");
        return a !== undefined && a === b ? undefined : hit.why(rel);
    }
    if (hit.partial === "purpose") {
        if (rel !== "ROADMAP.md")
            return undefined;
        return purposeOf(before ?? "") === purposeOf(after ?? "") ? undefined : "The purpose section of ROADMAP.md is the owner's.";
    }
    return hit.why(rel);
}
/** Why an agent may not make this edit, or undefined when it may. */
export function editProblem(req) {
    const file = String(req.input.file_path ?? req.input.notebook_path ?? "");
    if (!file)
        return undefined;
    const abs = path.isAbsolute(file) ? file : path.resolve(req.worktree ?? req.root, file);
    const inTree = req.worktree ? inside(req.worktree, abs) : undefined;
    if (req.kind === "worker" && req.worktree && inTree === undefined)
        return `${file} is outside your worktree (${req.worktree}). Workers edit only inside their own worktree.`;
    const rel = inTree ?? inside(req.root, abs);
    if (rel === undefined)
        return req.kind === "worker" ? undefined : `${file} is outside the project.`;
    const mainCheckout = inTree === undefined;
    const hit = PROTECTED.find((p) => p.match(rel, req.kind, mainCheckout));
    if (!hit)
        return undefined;
    if (hit.partial === "config" && rel === "orchid.config.json") {
        if (mainCheckout)
            return "orchid.config.json in the main checkout is the owner's. Ask with `orchid question ask`.";
        const current = existsSync(abs) ? readFileSync(abs, "utf8") : "{}";
        const after = contentAfter(req.tool, req.input, current);
        if (after === undefined || ownerKeys(after) === undefined || ownerKeys(after) !== ownerKeys(current))
            return hit.why(rel);
        return undefined;
    }
    if (hit.partial === "purpose" && rel === "ROADMAP.md") {
        const current = existsSync(abs) ? readFileSync(abs, "utf8") : "";
        const after = contentAfter(req.tool, req.input, current);
        if (after === undefined || purposeOf(after) !== purposeOf(current))
            return "The purpose section of ROADMAP.md is the owner's (orchid purpose set); leave it as it is.";
        return undefined;
    }
    // A config or roadmap deeper in the tree is the project's own file, not Orchid's.
    if (hit.partial)
        return undefined;
    return hit.why(rel);
}
