import { blobAt, changedFiles, isAncestor, mergeBase, parentsOf } from "../git/gate-read.js";
import { effectiveMode, taskModes } from "../ledger/modes.js";
import { baseOf, streamTasks } from "./merge.js";
import { ownsPath } from "./next.js";
/**
 * The documentation a base change may touch and still leave a passed review valid: the user guides
 * (docs/guide/**.md). Orchid's code reads them only to check the docs themselves (`docs check`, the
 * docs walk), and the tests that read a guide only check it says what the code does, which the
 * required checks on the final commit run again. Left out, each because code decides on it:
 * docs/decisions/ (parsed for recall and to refuse a duplicate decision record), docs/principles.md
 * (the modularity and comment checks follow it), docs/doc-map.json (the areas, and which are held),
 * README.md (the project's stated purpose and the README install checks), ROADMAP.md (the purpose
 * and the roadmap's tasks), CHANGELOG.md (release notes), CLAUDE.md and .orchid-rules/ (agents'
 * rules), and every other file. A path not matched here is not allowed.
 */
export const READ_ONLY_DOCS = /^docs\/guide\/(?:[^/]+\/)*[^/]+\.md$/;
const READ_ONLY_DOCS_RULE = "only docs/guide/**.md is";
export const isReadOnlyDoc = (file) => READ_ONLY_DOCS.test(file);
const short = (sha) => sha.slice(0, 7);
const list = (files) => files.slice(0, 5).join(", ") + (files.length > 5 ? `, and ${files.length - 5} more` : "");
/**
 * The stream's tasks that are high-risk or strict: complete, independent review of every head. Risk
 * high makes a task strict (modes.ts), so the task's mode says both; a gate made strict alone counts too.
 */
function strictWork(ledger, config, stream) {
    return streamTasks(ledger, stream)
        .filter((t) => effectiveMode(ledger, config, undefined, t) === "strict" || Object.values(taskModes(ledger, t.id).gates).includes("strict"))
        .map((t) => t.id);
}
/**
 * Whether the passed pre-merge review `prior` still covers the PR's new head `pr.headSha`, by the
 * conditions above, or undefined when there is no passed review of an earlier head to reuse.
 * `map` is the doc map at the forge's base (pre-merge.ts mapAt).
 */
export function reviewReuse(ledger, root, config, stream, prior, pr, map) {
    if (prior?.when !== "before-merge" || prior.status !== "done" || prior.verdict !== "clean" || !prior.head || prior.head === pr.headSha)
        return undefined;
    const reviewed = prior.head;
    const head = pr.headSha;
    const base = baseOf(config);
    const no = (why) => ({ reuse: false, why });
    const unsure = (why) => no(`Orchid can't tell whether the review of ${short(reviewed)} still holds: ${why}`);
    // (e) An owner's yes covers the one commit it was given for.
    if (prior.byOwner)
        return no(`the review of ${short(reviewed)} was the owner's own, which covers that commit only`);
    // (e) A reused review is never the evidence for another.
    if (prior.reused)
        return no(`the review of ${short(reviewed)} was itself reused from ${short(prior.reused.from)}, and a reuse is never reused`);
    // (d) High-risk work keeps complete, independent review of every head.
    const strict = strictWork(ledger, config, stream);
    if (strict.length)
        return no(`it has high-risk or strict work (${strict.join(", ")}), which keeps a full review of every head`);
    // (e) The new head is one merge on top of the reviewed head.
    const parents = parentsOf(root, head);
    if (!parents.ok)
        return unsure(parents.why);
    if (parents.out.length !== 2 || parents.out[0] !== reviewed)
        return no(`${short(head)} is not one merge on top of the reviewed ${short(reviewed)}`);
    const merged = parents.out[1];
    const onBase = isAncestor(root, merged, pr.baseSha);
    if (!onBase.ok)
        return unsure(onBase.why);
    if (!onBase.out)
        return no(`the commit ${short(head)} merges, ${short(merged)}, is not on ${base}`);
    const from = mergeBase(root, [merged], reviewed);
    if (!from.ok)
        return unsure(from.why);
    if (!from.out)
        return no(`${short(merged)} shares no history with ${short(reviewed)}`);
    const prRead = changedFiles(root, from.out, reviewed);
    if (!prRead.ok)
        return unsure(prRead.why);
    const mainRead = changedFiles(root, from.out, merged);
    if (!mainRead.ok)
        return unsure(mainRead.why);
    const reviewedRead = changedFiles(root, reviewed, head);
    if (!reviewedRead.ok)
        return unsure(reviewedRead.why);
    const mergedRead = changedFiles(root, merged, head);
    if (!mergedRead.ok)
        return unsure(mergedRead.why);
    const [prFiles, mainFiles, fromReviewed, fromMerged] = [prRead.out, mainRead.out, reviewedRead.out, mergedRead.out];
    // (b) The base changed none of the PR's files.
    const prSet = new Set(prFiles);
    const both = mainFiles.filter((f) => prSet.has(f));
    if (both.length)
        return no(`${base} changed files the PR changes too (${list(both)})`);
    // (a) With (b), nothing could conflict; the merge is the clean merge only when each file is one side's.
    const mainSet = new Set(mainFiles);
    const extra = [...fromReviewed.filter((f) => !mainSet.has(f)), ...fromMerged.filter((f) => !prSet.has(f))];
    if (extra.length)
        return no(`the merge is not a clean merge: it changes ${list([...new Set(extra)])} beyond what either side has`);
    // (d) The base's changes touch no before-merge area.
    if (map.problem)
        return unsure(map.problem);
    const critical = map.areas.filter((a) => a.review === "before-merge" && mainFiles.some((f) => ownsPath([...(a.code ?? []), ...(a.docs ?? [])], f))).map((a) => a.name);
    if (critical.length)
        return no(`${base}'s changes touch before-merge areas (${critical.join(", ")})`);
    // (d) A guide may state a promise the PR's code was never reviewed against: the PR's own areas' docs.
    const own = map.areas.filter((a) => prFiles.some((f) => ownsPath(a.code ?? [], f)) && mainFiles.some((f) => ownsPath(a.docs ?? [], f))).map((a) => a.name);
    if (own.length)
        return no(`${base} changed the docs of the PR's own areas (${own.join(", ")}), which may promise something of its code`);
    // (c) The base changed only documentation no Orchid code decides on.
    const code = mainFiles.filter((f) => !isReadOnlyDoc(f));
    if (code.length)
        return no(`${base} changed ${list(code)}, which is not documentation Orchid decides nothing on (${READ_ONLY_DOCS_RULE})`);
    for (const f of mainFiles) {
        const entry = blobAt(root, merged, f);
        if (!entry.ok)
            return unsure(entry.why);
        if (entry.out.kind === "other")
            return no(`${f} is ${entry.out.what} on ${base}, not a documentation file`);
    }
    return {
        reuse: true,
        merge: merged,
        files: mainFiles,
        why: `${short(head)} only merges ${short(merged)} from ${base} into the reviewed ${short(reviewed)}: no file changed on both sides, nothing else changed in the merge, and the ${mainFiles.length} file(s) it brings are only documentation (${list(mainFiles)})`,
    };
}
