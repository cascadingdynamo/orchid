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
] as const;

export type GateName = (typeof GATE_NAMES)[number];

const KNOWN: ReadonlySet<string> = new Set(GATE_NAMES);

export function isGateName(name: string): name is GateName {
  return KNOWN.has(name);
}

/** The events a gate logs when it fires; their payload names the gate with a GateName. */
export type GateEventKind = "gate.would_block" | "gate.blocked" | "gate.forced";

/** A gate event's payload: `gate` (when given) is a known gate. */
export type GateEventPayload = { gate?: GateName | null } & Record<string, unknown>;

/**
 * The payload an event of kind `K` takes. When `K` is or might be a gate event (a gate kind, a union
 * with one, a plain string, a template like `gate.${string}`), its `gate` must be a GateName; only a
 * kind that can't be a gate event takes any payload. Unions are not distributed, so one gate kind in
 * a union is enough.
 */
export type EventPayload<K extends string> = [Extract<K, GateEventKind> | Extract<GateEventKind, K>] extends [never] ? Record<string, unknown> : GateEventPayload;

