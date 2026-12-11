---
description: Read before changing what hosts agents' commands may reach (src/authority/network.ts, defaultDomains), or what is kept up for a running session (SessionLife). The owner allows one host with a button, kept in the ledger; a worker's own manifest picks its registry; every session's sandbox is made again before each command.
topic: network hosts allowlist registry sandbox refresh session lifecycle worker approval
areas: src/authority/network.ts, src/authority/sandbox.ts, src/setup/lockfile.ts, src/supervisor/session-start.ts, src/supervisor/supervisor.ts, src/supervisor/workers.ts
status: active
---
# 2026-12-11: Agents' network hosts, and one lifecycle for every session

Issues #331, #596 and #597. In the third #107 run the first worker in an empty folder wrote
package.json and couldn't install. The owner approved its question, and nothing changed.

## Decision

- **One lifecycle.** SessionLife holds what lasts as long as a session: its sandbox plan, what it
  loaded, and its skills. The orchestrator and each worker have one, and no session starts without
  it. The plan is made again before every Bash command and pushed to the running session when it
  changed. The Claude Code version rule is checked before either kind starts.
- **A registry is picked by the worker's own files too.** Lockfiles and manifests at the top of the
  worker's place count, by name alone, and pick from a fixed list. So a worker can open npm, PyPI,
  crates.io or Go's proxy to itself, and nothing else. This extends #250's rule (evidence first, no
  guess) to the folder where a new project's evidence first appears.
- **The owner allows a host with a button.** `orchid network allow <host>` is owner-only and an owner
  action. One exact public name: no wildcard, address or local name, and short enough that the
  button always shows it whole. An agent's yes/no question is refused, with the command that
  works, only when it names a host and is plainly about the agent's own access; a doubtful one is
  asked and the agent gets a hint, because refusing a question about the product is worse.
- **The ledger keeps the list, not orchid.config.json.** A running supervisor reads its config once,
  the authority watch puts back config changes it didn't make, and a rewritten config would leave
  the main checkout with an uncommitted change. An owner setting is read again before each command
  and watched like the others. It opens the host for all of the project's agents: a host is needed
  by the project, and its next worker would only ask again.
- **Package managers workers need are allowed.** pip, pip3, uv, cargo and go join `workerBash`. node
  and python already run anything, so this gives no new power in the sandbox; in restricted mode
  each still asks. cargo, Go and pnpm keep their caches in the agent's own cache folder.

## Checked

In a real session (SDK 0.3.336's bundled Claude Code 2.1.336, Linux): a host added through
`applyFlagSettings` inside `canUseTool` was reachable by that very command, another stayed refused,
and a host removed the same way was refused again. Claude Code's output names each refused host in
`<sandbox_violations>`, which the hint to the agent reads. The test suite's real sandbox is
sandbox-runtime, not Claude Code, so a new Claude Code release needs that check again.

## Limits

Manifests are looked for at the top of the place only: one in a subfolder opens nothing, and the
worker asks. Install scripts that download from another host (a browser, a GitHub release) are
refused until the owner allows it.
