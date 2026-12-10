import { ghComments } from "../github/issues.js";
import { execRunner } from "./cli.js";
/**
 * The label Orchid keeps on its own PR while the PR's head is going back for fixes
 * (src/streams/verify-stage.ts). Orchid's CI reads it in .github/ci-plan.json.
 */
export const NOT_READY_LABEL = "orchid: not ready to land";
const ghPull = (r) => ({
    number: r.number,
    url: r.html_url,
    title: r.title,
    body: r.body ?? "",
    state: r.state,
    merged: !!r.merged_at,
    head: r.head.ref,
    base: r.base.ref,
    headSha: r.head.sha,
    ...(r.merged_at && r.merge_commit_sha ? { mergeCommitSha: r.merge_commit_sha } : {}),
    labels: r.labels?.map((l) => l.name),
});
/** GitHub through `gh api`. */
export class GhPullRequests {
    repo;
    run;
    bin;
    constructor(repo, run = execRunner, bin = "gh") {
        this.repo = repo;
        this.run = run;
        this.bin = bin;
    }
    async api(args) {
        const out = await this.run(this.bin, ["api", ...args]);
        return out.trim() ? JSON.parse(out) : undefined;
    }
    async find(branch) {
        const owner = this.repo.split("/")[0];
        const rows = (await this.api(["-X", "GET", `repos/${this.repo}/pulls`, "-f", `head=${owner}:${branch}`, "-f", "state=all", "-f", "per_page=5"]));
        return rows[0] ? ghPull(rows[0]) : undefined;
    }
    async get(number) {
        try {
            return ghPull((await this.api(["-X", "GET", `repos/${this.repo}/pulls/${number}`])));
        }
        catch {
            return undefined;
        }
    }
    async create(pr) {
        return ghPull((await this.api(["-X", "POST", `repos/${this.repo}/pulls`, "-f", `head=${pr.head}`, "-f", `base=${pr.base}`, "-f", `title=${pr.title}`, "-f", `body=${pr.body}`])));
    }
    async update(number, patch) {
        const args = [];
        if (patch.title !== undefined)
            args.push("-f", `title=${patch.title}`);
        if (patch.body !== undefined)
            args.push("-f", `body=${patch.body}`);
        if (args.length)
            await this.api(["-X", "PATCH", `repos/${this.repo}/pulls/${number}`, ...args]);
    }
    async merge(number, sha) {
        await this.api(["-X", "PUT", `repos/${this.repo}/pulls/${number}/merge`, "-f", `sha=${sha}`, "-f", "merge_method=merge"]);
    }
    async changesRequested(number) {
        const rows = (await this.api(["-X", "GET", `repos/${this.repo}/pulls/${number}/reviews`, "-f", "per_page=100"]));
        return latestReviewers(rows.map((r) => ({ who: r.user?.login ?? "someone", state: r.state })), "CHANGES_REQUESTED", ["COMMENTED", "PENDING"]);
    }
    async trustedChangesRequested(number) {
        const rows = (await this.api(["-X", "GET", `repos/${this.repo}/pulls/${number}/reviews`, "-f", "per_page=100"]));
        return latestReviewers(rows.filter((r) => r.user && WRITE_ACCESS.has(r.author_association ?? "")).map((r) => ({ who: r.user.login, state: r.state })), "CHANGES_REQUESTED", ["COMMENTED", "PENDING"]);
    }
    async requiredChecks(branch) {
        try {
            const r = (await this.api(["-X", "GET", `repos/${this.repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`]));
            const names = [...(r.contexts ?? []), ...(r.checks ?? []).map((c) => c.context)];
            return names.length ? [...new Set(names)] : undefined;
        }
        catch {
            // Not protected, or this login may not read protection: the config's list stands in.
            return undefined;
        }
    }
    async branchHead(branch) {
        let r;
        try {
            r = (await this.api(["-X", "GET", `repos/${this.repo}/git/ref/heads/${branch}`]));
        }
        catch (err) {
            if (/HTTP 404|Not Found/i.test(String(err.stderr ?? err.message)))
                return undefined;
            throw err;
        }
        // A prefix match returns a list: only the exact ref counts.
        return !Array.isArray(r) && r?.object?.type === "commit" ? r.object.sha : undefined;
    }
    comments(number, limit) {
        return ghComments((args) => this.run(this.bin, ["api", ...args]), this.repo, number, limit);
    }
    async setReadyToLand(number, ready) {
        if (!ready) {
            // GitHub makes the label the first time it is used.
            await this.api(["-X", "POST", `repos/${this.repo}/issues/${number}/labels`, "-f", `labels[]=${NOT_READY_LABEL}`]);
            return;
        }
        try {
            await this.api(["-X", "DELETE", `repos/${this.repo}/issues/${number}/labels/${encodeURIComponent(NOT_READY_LABEL)}`]);
        }
        catch (err) {
            // Not on the PR: it is ready already.
            if (!/HTTP 404|Not Found|Label does not exist/i.test(String(err.stderr ?? err.message)))
                throw err;
        }
    }
}
/** In-memory PRs for tests. `merge` marks the PR merged and calls `onMerge`, if set. */
export class FakePullRequests {
    prs = [];
    calls = [];
    /** What branch protection requires, by branch. */
    protection = new Map();
    /** Comments per PR number, oldest first. */
    conversation = new Map();
    /** The head commit each branch's PR reports; default: whatever `headOf` returns. */
    headOf = () => undefined;
    onMerge;
    async find(branch) {
        this.calls.push(`find ${branch}`);
        const pr = [...this.prs].reverse().find((p) => p.head === branch);
        return pr ? this.fresh(pr) : undefined;
    }
    async get(number) {
        this.calls.push(`get ${number}`);
        const pr = this.prs.find((p) => p.number === number);
        return pr ? this.fresh(pr) : undefined;
    }
    async create(pr) {
        this.calls.push(`create ${pr.head}`);
        const number = 100 + this.prs.length;
        const full = { ...pr, number, url: `https://forge.test/pr/${number}`, state: "open", merged: false };
        this.prs.push(full);
        return this.fresh(full);
    }
    async update(number, patch) {
        this.calls.push(`update ${number}`);
        const pr = this.prs.find((p) => p.number === number);
        if (!pr)
            throw new Error(`No PR #${number}`);
        Object.assign(pr, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    }
    async merge(number, sha) {
        this.calls.push(`merge ${number} ${sha}`);
        const pr = this.prs.find((p) => p.number === number);
        if (!pr)
            throw new Error(`No PR #${number}`);
        if (this.fresh(pr).headSha !== sha)
            throw new Error(`Head of #${number} moved`);
        pr.merged = true;
        pr.state = "closed";
        pr.headSha = sha;
        pr.mergeCommitSha ??= sha;
        this.onMerge?.({ ...pr });
    }
    async requiredChecks(branch) {
        return this.protection.get(branch);
    }
    /** Reviewers asking for changes, by PR number. */
    reviews = new Map();
    async changesRequested(number) {
        return this.reviews.get(number) ?? [];
    }
    /** Reviewers without write access to the repository; everyone else has it. */
    outsiders = new Set();
    async trustedChangesRequested(number) {
        return (this.reviews.get(number) ?? []).filter((r) => !this.outsiders.has(r));
    }
    async comments(number, limit) {
        return (this.conversation.get(number) ?? []).slice(-limit);
    }
    /** The forge's branch heads: `headOf`, which a test points at its bare remote. */
    async branchHead(branch) {
        this.calls.push(`head ${branch}`);
        return this.headOf(branch);
    }
    async setReadyToLand(number, ready) {
        this.calls.push(`ready ${number} ${ready}`);
        const pr = this.prs.find((p) => p.number === number);
        if (!pr)
            throw new Error(`No PR #${number}`);
        const others = (pr.labels ?? []).filter((l) => l !== NOT_READY_LABEL);
        pr.labels = ready ? others : [...others, NOT_READY_LABEL];
    }
    /** An open PR follows its branch; a merged or closed one keeps the head it had. */
    fresh(pr) {
        return { ...pr, headSha: pr.state === "open" ? (this.headOf(pr.head) ?? pr.headSha) : pr.headSha };
    }
}
/** In `changesRequested`: review threads the project requires resolved are still open (GitLab). */
export const OPEN_THREADS = "open review threads";
/**
 * The reviewers whose latest say is `blocking`. Only a review that decides (approve, request
 * changes, dismiss) replaces an earlier one; a comment does not.
 */
/**
 * The GitHub `author_association` values Orchid trusts with a change request (#428 review):
 * - OWNER: the repository's owner;
 * - MEMBER: any member of the organization that owns it, whatever their permission;
 * - COLLABORATOR: anyone invited to the repository, at any permission level, read included.
 * This is not "write access". On a user-owned repository it is enough: MEMBER never appears, and a
 * collaborator is someone the owner invited by name, so a stranger's review never becomes work. On
 * an organization's repository it is wider than write access; #470 confirms the permission there
 * (`repos/{repo}/collaborators/{login}/permission`).
 */
const WRITE_ACCESS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export function latestReviewers(reviews, blocking, ignore) {
    const last = new Map();
    for (const r of reviews)
        if (!ignore.includes(r.state))
            last.set(r.who, r.state);
    return [...last].filter(([, state]) => state === blocking).map(([who]) => who);
}
/** A push the forge refused because the branch is protected: expected for main, never retried. */
export function protectedRejection(text) {
    return /protected branch|GH006|GH013|repository rule|must be made through a pull request|pre-receive hook declined|not allowed to push/i.test(text);
}
const PASSING = new Set(["success", "neutral", "skipped"]);
/** Run statuses that mean the check waits for a runner (GitHub's queued, waiting, requested, pending). */
const WAITING = new Set(["queued", "waiting", "requested", "pending"]);
/**
 * The newest attempt of one check within one run: the highest job id, since a rerun is a new job.
 * Where the forge gives no ids every attempt is kept, as before.
 */
const latest = (list) => (list.every((r) => r.id !== undefined) ? [list.reduce((a, b) => (b.id > a.id ? b : a))] : list);
/** A check's runs in its newest workflow run (the highest run id), or all of them where no run id is known. */
function newestRun(list) {
    const ids = list.map((r) => r.run).filter((n) => n !== undefined);
    if (!ids.length)
        return { runs: list };
    const run = Math.max(...ids);
    return { run, runs: list.filter((r) => r.run === run) };
}
/** A part of a joined check (#525): `<check> · part i of n`. */
const partOf = (name, check) => {
    const prefix = `${check} · part `;
    if (!name.startsWith(prefix))
        return undefined;
    const m = /^(\d+) of (\d+)$/.exec(name.slice(prefix.length));
    return m ? { i: Number(m[1]), n: Number(m[2]) } : { i: 0, n: 0 };
};
/**
 * The jobs of joined check `name`'s parts no runner took (#527), when that is all that kept it
 * from passing: a job that joins the parts of a split platform fails when any part did not pass,
 * so its own failure says nothing about why. The newest workflow run of the check decides, and
 * only the parts of that run count (matched by the forge's run id, never by name alone): a
 * superseded run on the same commit never explains away or rescues anything. The parts must be
 * all there, as many as their names say; each part's newest attempt must have finished and
 * either passed or never started (CheckRun.started === false). One part that really failed, or
 * started and was cancelled, or a part missing, makes the check failed. Undefined then.
 */
function partsNoRunner(name, mine, runs, passing) {
    const { run } = newestRun(mine);
    if (run === undefined)
        return undefined;
    const parts = new Map();
    let count;
    const seen = new Set();
    for (const r of runs) {
        const p = partOf(r.name, name);
        if (!p || r.run !== run)
            continue;
        // A part name that does not parse, or parts that disagree on how many there are: not a split Orchid can read.
        if (!p.n || p.i < 1 || p.i > p.n || (count !== undefined && count !== p.n))
            return undefined;
        count = p.n;
        seen.add(p.i);
        parts.set(r.name, [...(parts.get(r.name) ?? []), r]);
    }
    if (count === undefined || seen.size !== count)
        return undefined;
    const stuck = [];
    for (const list of parts.values()) {
        const now = latest(list);
        if (now.some((r) => r.status !== "completed"))
            return undefined;
        if (now.some(passing))
            continue;
        if (!now.every(neverRan))
            return undefined;
        stuck.push(...now);
    }
    return stuck.length ? stuck : undefined;
}
/** A run cancelled before any of its steps started, as the forge's step data says (never a guess). */
export const neverRan = (r) => r.status === "completed" && r.conclusion === "cancelled" && r.started === false;
/**
 * Whether a commit's checks allow it into main. With a required list, each named check must
 * have passed and others are ignored; without one, every check that ran must pass, and at least
 * one must have run. Where the forge gives run and job ids, a check is its newest run's newest
 * job (a rerun that passed counts, and so does one that failed); without them, any run of it
 * that passed counts. A required check that only skipped has not
 * passed (#339): CI that holds costly checks for a landing candidate must leave them out, never
 * skip them, and a skip is never evidence that the check ran on the commit that lands.
 */
export function checksState(runs, required) {
    const byName = new Map();
    for (const r of runs)
        byName.set(r.name, [...(byName.get(r.name) ?? []), r]);
    const names = required?.length ? required : [...byName.keys()];
    const s = { green: false, passed: [], failed: [], pending: [], queued: [], missing: [], skipped: [], noRunner: [], noRunnerJobs: [] };
    const passing = (r) => PASSING.has(r.conclusion ?? "") && !(required?.length && r.conclusion === "skipped");
    for (const name of names) {
        // Latest wins where the forge says which run and job is newest: the newest run's newest job
        // decides, as GitHub's merge box does, so an older pass never hides a newer failure (review of
        // #530). Without ids (GitLab, Gitea) every run is kept and any one that passed counts.
        const all = byName.get(name);
        const mine = all?.length ? latest(newestRun(all).runs) : all;
        if (!mine?.length)
            s.missing.push(name);
        else if (mine.some((r) => r.status !== "completed"))
            (mine.some((r) => r.status !== "completed" && !WAITING.has(r.status)) ? s.pending : s.queued).push(name);
        else if (mine.some(passing))
            s.passed.push(name);
        else if (required?.length && mine.every((r) => r.conclusion === "skipped"))
            s.skipped.push(name);
        // A run that started and was then cancelled or timed out is a real result: only runs that
        // never started a step are capacity. One run that started makes the check failed.
        else if (mine.every(neverRan)) {
            s.noRunner.push(name);
            s.noRunnerJobs.push(...mine);
        }
        else {
            // A joined check (#525) fails when a part no runner took: that is capacity too, rerun through its parts (#527).
            const parts = partsNoRunner(name, mine, runs, passing);
            if (parts) {
                s.noRunner.push(name);
                s.noRunnerJobs.push(...parts);
            }
            else
                s.failed.push(name);
        }
    }
    s.green = names.length > 0 && s.passed.length === names.length;
    return s;
}
/** "failed: a, b; still running: c; waiting for a CI runner: d; not reported: e; no runner took: f", for refusals. */
export function describeChecks(s) {
    const parts = [
        s.failed.length ? `failed: ${s.failed.join(", ")}` : "",
        s.pending.length ? `still running: ${s.pending.join(", ")}` : "",
        s.queued.length ? `waiting for a CI runner: ${s.queued.join(", ")}` : "",
        s.missing.length ? `not reported: ${s.missing.join(", ")}` : "",
        s.noRunner.length ? `no runner took: ${s.noRunner.join(", ")}` : "",
        s.skipped.length ? `skipped, which is not a pass: ${s.skipped.join(", ")}` : "",
    ].filter(Boolean);
    return parts.length ? parts.join("; ") : "no checks ran";
}
