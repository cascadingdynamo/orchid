import type { DocArea } from "./docs-config.js";
import { ownsPath } from "../streams/next.js";

/**
 * The code that feeds a security or authority decision, in one place (#340, part of #317). Each
 * entry says why. Every file it covers must sit in a doc-map area marked `"review": "before-merge"`,
 * so a PR that changes it waits for a blind review before it merges (src/streams/pre-merge.ts).
 * test/docs/review-coverage.test.ts holds Orchid's own map to it, and to every src/ file being in
 * some area, so a new file or a new area can't slip past unheld.
 *
 * This file sits in a before-merge area itself: dropping an entry is held like any other change here.
 */
export interface SecurityCode {
  code: string[];
  why: string;
}

export const SECURITY_CODE: SecurityCode[] = [
  { code: ["src/authority/**"], why: "who may do what: the caller's role, owner-only checks, protected paths, destructive-command checks, the OS sandbox settings, approval and undo" },
  { code: ["src/shell/**"], why: "the command reader the protected-path, read-only, landing and destructive checks judge every agent command with" },
  { code: ["src/hooks/**"], why: "the hooks that apply those checks to every agent tool call" },
  { code: ["src/daemon/**", "src/cli/agent-client.ts"], why: "the socket agents act through: what an agent's call may do with the owner's credentials" },
  { code: ["src/jobs/exec.ts"], why: "keeps project code, which agents can write, out of the daemon's process" },
  { code: ["src/supervisor/permissions.ts", "src/supervisor/readonly.ts"], why: "which tool calls and commands an agent may run without asking" },
  { code: ["src/supervisor/sandboxing.ts", "src/supervisor/restricted.ts"], why: "starts agents under the OS sandbox, and decides what needs the owner's yes without it" },
  { code: ["src/supervisor/auth.ts"], why: "keeps API keys out of the orchestrator's environment" },
  { code: ["src/backup/**"], why: "the snapshots before agent commands that undo restores" },
  { code: ["src/git/**"], why: "every git Orchid runs (agent-controlled git config), agents' clones, the base's full ref names, the gate reader and the git safety checks" },
  { code: ["src/streams/bring-back.ts"], why: "the only way agents' work reaches the main repository: one stream can't move another's branch or the base" },
  { code: ["src/streams/landing.ts"], why: "refuses landing work on main outside a PR" },
  { code: ["src/streams/land.ts", "src/streams/merge.ts", "src/streams/pre-merge.ts", "src/streams/blind-review.ts"], why: "the landing check and the holds a PR passes before it merges" },
  { code: ["src/streams/next.ts"], why: "ownsPath, the glob matcher that decides which before-merge areas a PR touches" },
  { code: ["src/docs/docs-config.ts", "src/docs/review-coverage.ts"], why: "the review field's meaning, and this list" },
  { code: ["src/release/**", "src/cli/release.ts"], why: "releases: taking over a release, tagging and publishing" },
  { code: ["src/fs/identity.ts"], why: "which file a name is (device and inode), behind protected-file and snapshot comparisons" },
  { code: ["src/setup/private-file.ts", "src/setup/env.ts", "src/setup/user-paths.ts"], why: "the secrets file and Orchid's private files, and the home paths the sandbox keeps agents out of" },
  { code: ["src/dashboard-access.ts", "src/dashboard-link.ts"], why: "who may use the dashboard: the access key, sessions and the one-time link" },
  { code: ["src/ledger/agent-images.ts", "src/ledger/images.ts", "src/ledger/artifacts.ts", "src/ledger/artifact-scan.ts", "src/ledger/artifact-scan-child.ts", "src/ledger/artifact-scan-worker.ts", "src/ledger/embedded.ts", "src/ledger/scan-budget.ts"], why: "the share check: which files and pictures may leave the machine, and the secrets found in them" },
  { code: ["src/ledger/override.ts"], why: "the owner's way past a gate that blocks by default" },
];

/** Whether `file` feeds a security decision, by SECURITY_CODE. */
export const isSecurityCode = (file: string, set: SecurityCode[] = SECURITY_CODE) => set.some((s) => ownsPath(s.code, file));

/**
 * What the map leaves uncovered among `files`: a file in no area at all, and a security file in no
 * before-merge area (one in an unheld area too is fine: any held area holds the PR).
 */
export function reviewGaps(areas: DocArea[], files: string[], set: SecurityCode[] = SECURITY_CODE): { unmapped: string[]; unheld: string[] } {
  const unmapped: string[] = [];
  const unheld: string[] = [];
  for (const file of files) {
    const owners = areas.filter((a) => ownsPath(a.code ?? [], file));
    if (!owners.length) unmapped.push(file);
    if (isSecurityCode(file, set) && !owners.some((a) => a.review === "before-merge")) unheld.push(file);
  }
  return { unmapped, unheld };
}
