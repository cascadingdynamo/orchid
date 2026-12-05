import path from "node:path";
import { actor as callerOf, applyUndo, requireOwner, restoreAt, worktreesRoot } from "../authority/index.js";
/** A worktree by its folder name under `<project>-worktrees/`, "main" for the main checkout, or a path. */
export function worktreeByName(root, name) {
    if (name === "main")
        return root;
    if (path.isAbsolute(name))
        return name;
    return path.join(worktreesRoot(root), name);
}
/** When: an ISO time, or "10m"/"2h"/"3d" ago. */
export function parseWhen(text, now = Date.now()) {
    const ago = /^(\d+)\s*([mhd])$/.exec(text.trim());
    if (ago)
        return now - Number(ago[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[ago[2]];
    const t = Date.parse(text);
    if (Number.isNaN(t))
        throw new Error(`Not a time: ${text}. Use an ISO time (2026-12-05T09:30) or an age (10m, 2h, 3d).`);
    return t;
}
/** `orchid undo <id>` and `orchid restore`: the owner's way back (docs/guide/sandbox.md). */
export function registerUndoCommands(program, ctx) {
    const { deps } = ctx;
    program
        .command("undo <id>")
        .description("Put back what an approved destructive command changed: the files of its agent's place and the branches and tags it moved. The id is the approval question's number.")
        .action((id) => {
        requireOwner(callerOf(deps.env), "undo");
        const p = ctx.open();
        deps.out(applyUndo(p.ledger, p.paths.root, Number(id)).join("\n"));
    });
    program
        .command("restore")
        .description("Put a worktree's files back as they were in the latest snapshot at or before a time; with --ref, a branch or tag too.")
        .requiredOption("--worktree <name>", "folder name under <project>-worktrees/, main, or a path")
        .requiredOption("--at <time>", "ISO time or an age such as 30m")
        .option("--ref <ref>", "also move this ref (refs/heads/x) back to its saved tip")
        .action((opts) => {
        requireOwner(callerOf(deps.env), "undo");
        const p = ctx.open();
        const ref = opts.ref && !opts.ref.startsWith("refs/") ? `refs/heads/${opts.ref}` : opts.ref;
        deps.out(restoreAt(p.paths.root, { worktree: worktreeByName(p.paths.root, opts.worktree), at: parseWhen(opts.at), ref }).join("\n"));
    });
}
