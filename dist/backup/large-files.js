import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { eachPiece } from "../fs/regular-file.js";
import { COARSE_MTIME_MS, stampPaths } from "../fs/stamp-cache.js";
import { blobIds } from "../git/gate-read.js";
/**
 * The files a snapshot of `place` left out for size, compared with `head` as git would (#707). One git
 * for all of them, and a file is read only when its size could be HEAD's, and again only after its
 * inode, size or times changed: the ledger keeps the last answer, since each hook is a process of its own.
 */
export function largeFiles(ledger, repo, place, head, files) {
    if (!files.length)
        return [];
    const held = head ? blobIds(repo, head, files) : undefined;
    if (held && !held.ok)
        throw new Error(held.why);
    const key = `backup.large:${path.resolve(place)}`;
    const before = ledger.getSetting(key);
    const known = (before ? JSON.parse(before) : {});
    const kept = {};
    const out = files.map((file) => {
        const at = path.join(place, file);
        const blob = held?.out.get(file);
        const stamp = stampPaths([at]);
        if (!blob)
            return { path: file, status: "A", id: stamp.text };
        const last = known[file];
        const same = last?.stamp === stamp.text && last.oid === blob.oid ? last.same : holds(at, blob) && stampPaths([at]).text === stamp.text;
        if (stamp.newest < Date.now() - COARSE_MTIME_MS)
            kept[file] = { stamp: stamp.text, oid: blob.oid, same };
        return same ? { path: file, id: blob.oid } : { path: file, status: "M", id: stamp.text };
    });
    const now = JSON.stringify(kept);
    if (now !== (before ?? "{}"))
        ledger.setSetting(key, now);
    return out;
}
/** Whether the file holds what `blob` does, as it is or as the file a Git LFS pointer names. shortcut: a text file checked out with CRLF counts as changed; compare without the CRs if one this large is ever real. */
function holds(file, blob) {
    try {
        const { size } = lstatSync(file);
        const pointer = (sha) => `version https://git-lfs.github.com/spec/v1\noid sha256:${sha}\nsize ${size}\n`;
        const lfs = blob.size === pointer("0".repeat(64)).length;
        if (!lfs && size !== blob.size)
            return false;
        const content = createHash("sha256");
        const id = createHash(blob.oid.length === 64 ? "sha256" : "sha1").update(`blob ${blob.size}\0`);
        eachPiece(file, Number.MAX_SAFE_INTEGER, (piece) => void (lfs ? content : id).update(piece));
        if (lfs)
            id.update(pointer(content.digest("hex")));
        return id.digest("hex") === blob.oid;
    }
    catch {
        // Not readable: it can't be shown to be HEAD's, so it counts as changed.
        return false;
    }
}
