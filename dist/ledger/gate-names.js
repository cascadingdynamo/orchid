/**
 * Every gate's name (#191). The code names a gate only through this type, so a name with no row in
 * the gate table (src/ledger/gates-report.ts, keyed by it) is a type error, wherever it is written:
 * a mode lookup, a gate result, or a gate.* event's payload (Ledger.logEvent). Names from outside
 * (the CLI, a project's config) are checked with isGateName.
 */
export const GATE_NAMES = [
    "promote",
    "approval",
    "editor",
    "review",
    "merge_pr",
    "merge_record",
    "delete",
    "identity",
    "selfcheck",
    "close_verify",
    "evidence",
    "evidence_command",
    "repro",
    "docs",
    "doc_read",
    "plan",
    "spec",
    "acceptance",
    "order",
    "deps",
    "regression",
    "unwrapped_run",
    "slots",
    "reuse",
    "patterns",
    "duplicates",
    "boundaries",
    "modularity",
    "comments",
    "attribution",
    "dependency",
    "pr_links",
    "ratchet",
    "ratchet_vanity",
    "redo_better",
];
const KNOWN = new Set(GATE_NAMES);
export function isGateName(name) {
    return KNOWN.has(name);
}
