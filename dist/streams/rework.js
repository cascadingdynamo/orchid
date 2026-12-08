import { spawnGit } from "../git/daemon-git.js";
import { LINE_BREAK } from "../text/lines.js";
const SUBJECT = /^(fixup!|squash!|amend!)/i;
const REVIEW_FIX = /\b(fix(es|ed|ing)?|address(es|ed|ing)?)\b[^\n]*\breview(er)?(['’]s)? (comments?|feedback|findings?)\b/i;
function git(cwd, args) {
    const r = spawnGit(["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : undefined;
}
/** Line ranges of `parent`'s version of each file that `sha` changed or deleted. */
function touchedRanges(cwd, sha) {
    const out = new Map();
    const diff = git(cwd, ["diff", "-U0", "--no-color", "--no-renames", `${sha}^`, sha]) ?? "";
    let file;
    for (const line of diff.split(LINE_BREAK)) {
        const f = /^--- (?:a\/(.+)|\/dev\/null)$/.exec(line);
        if (f) {
            file = f[1];
            continue;
        }
        const h = /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);
        if (h && file) {
            const start = Number(h[1]);
            const count = h[2] === undefined ? 1 : Number(h[2]);
            if (count > 0)
                out.set(file, [...(out.get(file) ?? []), [start, start + count - 1]]);
        }
    }
    return out;
}
/** Whether `sha` changes lines that one of `earlier` (full shas) added. */
function touchesEarlier(cwd, sha, earlier) {
    for (const [file, ranges] of touchedRanges(cwd, sha)) {
        const args = ["blame", "--porcelain", ...ranges.flatMap(([a, b]) => ["-L", `${a},${b}`]), `${sha}^`, "--", file];
        const blame = git(cwd, args) ?? "";
        for (const line of blame.split(LINE_BREAK)) {
            const m = /^([0-9a-f]{40}) \d+ \d+/.exec(line);
            if (m && earlier.has(m[1]))
                return true;
        }
    }
    return false;
}
/** Measure the commits `from..to` in the checkout `cwd`. */
export function measureRework(cwd, from, to) {
    const log = git(cwd, ["log", "--reverse", "--no-merges", "--format=%H%x09%s", `${from}..${to}`]);
    if (log === undefined)
        return undefined;
    const rows = log
        .split(LINE_BREAK)
        .filter(Boolean)
        .map((l) => {
        const [sha, ...rest] = l.split("\t");
        return { sha: sha, subject: rest.join("\t") };
    });
    const seen = new Set();
    const commits = [];
    for (const r of rows) {
        const why = REVIEW_FIX.test(r.subject) ? undefined : SUBJECT.test(r.subject) ? "message" : seen.size && touchesEarlier(cwd, r.sha, seen) ? "touches earlier lines" : undefined;
        if (why)
            commits.push({ sha: r.sha.slice(0, 10), subject: r.subject, why });
        seen.add(r.sha);
    }
    const total = rows.length;
    return { rework: commits.length, total, ratio: total ? commits.length / total : 0, commits };
}
const key = (stream) => `stream.rework:${stream}`;
/** Measure a stream's branch from where it began, and keep the result for the board and status. */
export function refreshRework(ledger, stream, cwd, start) {
    const branch = ledger.getStream(stream)?.branch;
    if (!branch || !start)
        return undefined;
    const r = measureRework(cwd, start, `refs/heads/${branch}`);
    if (!r)
        return undefined;
    ledger.setSetting(key(stream), JSON.stringify(r));
    return r;
}
/** The stream's last measured rework, if any. */
export function reworkRatio(ledger, stream) {
    try {
        return JSON.parse(ledger.getSetting(key(stream)) ?? "null") ?? undefined;
    }
    catch {
        return undefined;
    }
}
export function landedOutcomes(ledger, stream) {
    // Post-merge findings are REV-<stream>-<n> (blind-review.ts); a revert is the stream <stream>-revert (revert.ts).
    const foundAfterLanding = ledger.listTasks().filter((t) => t.id.startsWith(`REV-${stream}-`)).length;
    const reverted = !!ledger.getStream(`${stream.slice(0, 25)}-revert`);
    return { landed: reverted || ledger.getStream(stream)?.status === "merged", foundAfterLanding, reverted };
}
/** One short line for the owner in `orchid status` once the stream has landed: "rework 2 of 5 · 1 found after landing · not reverted"; empty before. */
export function reworkLine(r, outcomes) {
    if (!r?.total || !outcomes.landed)
        return "";
    return `rework ${r.rework} of ${r.total} · ${outcomes.foundAfterLanding} found after landing · ${outcomes.reverted ? "reverted" : "not reverted"}`;
}
