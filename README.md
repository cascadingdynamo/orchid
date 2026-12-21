<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/orchid-horizontal-dark.png">
    <img src="assets/brand/orchid-horizontal-transparent.png" alt="Orchid: persistent agent orchestration" width="520">
  </picture>
</p>

# orchid

Orchid supervises a long-running Claude Code orchestrator so it can be cleared and reloaded at
any time. Project state lives on disk in a SQLite ledger, a supervisor owns the
orchestrator's lifecycle, agents work in streams with gates that keep them honest, and you
steer it from Discord or the terminal. It can use your existing Claude Code subscription (Pro or
Max). API billing is an opt-in: see [Claude login and billing](docs/guide/setup.md#claude-login-and-billing).

## Quickstart (5 minutes)

You need Node.js 22.13+ (no compiler or build tools), git, and Claude Code installed and logged in (`claude`, then `/login`).

On Windows, [start in WSL2](#windows-with-wsl2) before running any of these commands.
On Linux and WSL2 the [sandbox](docs/guide/sandbox.md#platforms) needs bubblewrap and socat.

[Releases and changes](https://github.com/cascadingdynamo/orchid/releases) lists the newest
version first. Releases before v1 are marked **Pre-release** on GitHub. The command below
installs the highest numbered release tag. Check it with `orchid --version`.

```sh
npm install -g "github:cascadingdynamo/orchid#semver:*"
orchid --version
cd your-project                # a new folder or a git repository
orchid setup
orchid doctor
orchid supervise --no-discord  # terminal only
```

`orchid setup` checks the machine, writes `orchid.config.json` from a preset (node, python or
default), adds Orchid's hooks to `.claude/settings.json`, installs Orchid's Claude Code
plugin (skills and role subagents), and, if you want Discord, prints the bot's invite link
and saves its token in `~/.config/orchid/.env`, outside every repository. Agents never see
it. [Check what Discord sees and which controls need it](docs/guide/discord.md) before opting in.
With Discord configured, use `orchid supervise` to connect. `orchid doctor` checks the setup again.

A plain Claude Code session in the project works too: on startup and after every `/clear`
the orchestrator gets its agents, tasks, open questions and last checkpoint from the ledger.

## Windows with WSL2

Check `wsl -l -v` in PowerShell for version 2. Open your Linux terminal and work under
`~/projects`. Windows and WSL need separate installations of Node.js, npm, Claude Code and
Orchid. Here's a check that runs **before Node**, even if `orchid` fails with
`exec: node: not found`.

```sh
for tool in node npm claude orchid; do
  location=$(command -v "$tool" || true)
  case "$location" in
    /mnt/[a-zA-Z]/*) echo "$tool uses Windows ($location). Install it inside WSL." ;;
    "") echo "$tool is missing. Install it inside WSL." ;;
    *) echo "$tool uses $location" ;;
  esac
done
```

Inside WSL install [Node and npm](https://learn.microsoft.com/en-us/windows/dev-environment/javascript/nodejs-on-wsl)
(`nvm install --lts` with nvm), Git, bubblewrap and socat (`sudo apt install git bubblewrap socat`
on Ubuntu), then [Claude Code for Linux](https://code.claude.com/docs/en/setup#install-in-wsl)
and log in there. Install Orchid with the Linux npm command above. Run `hash -r`, then
`which -a node npm claude orchid`. For each tool the first result should be a Linux path
such as `/usr/…` or `/home/…`. Keep your project off Windows drives such as `/mnt/c` or
`/mnt/d`. Continue at `orchid --version` in the quickstart.
[More on mixed installations](docs/guide/setup.md#windows-and-wsl2).

## What agents can do on your machine

Agents run Claude Code as your user, on your machine.

- **Commands are sandboxed.** Every agent shell command runs in Claude Code's sandbox (bubblewrap
  on Linux, Seatbelt on macOS). Commands can write only the project's worktrees, the temp folder
  and their own caches. They cannot read your logins, and they reach only the package registry.
- **No sandbox, no agents by default.** Without bubblewrap and socat, Orchid starts no agents until
  you install them.
- **Windows.** There is no sandbox. You can opt into restricted mode instead: every command past
  reading asks you, and a lasting "Unsandboxed: restricted" badge shows it.
- **Destructive commands ask first.** Deleting work and rewriting history are one question to you,
  in any mode.
- **Snapshots.** Agent worktrees are snapshotted before each command, so `orchid undo` and
  `orchid restore` can put things back.
- **What is not covered.** Hooks, MCP servers and Claude Code's file tools run outside the
  sandbox. All agents share one sandbox. The network filter goes by host name only.

[The agent sandbox](docs/guide/sandbox.md) has the whole picture.

## Guides

- [Setting up a project](docs/guide/setup.md): new projects, git init, and `orchid adopt` for
  a project that already exists.
- [Discord](docs/guide/discord.md): the bot, the channels, the slash commands.
- [The dashboard](docs/guide/dashboard.md): the status page, what waits on you, its state button, and sharing it on your network.
- [Questions and messages](docs/guide/questions.md): acknowledgements, Waiting on you, how you answer questions, owner actions.
- [The agent sandbox](docs/guide/sandbox.md): what agents' commands can write, read and reach,
  restricted mode, destructive commands, snapshots and `orchid undo`.
- [Guarantees by mode](docs/guide/guarantees.md): what holds sandboxed (Linux, WSL2, macOS), in restricted mode (native Windows) and for the daemon, and what enforces each.
- [Who may do what](docs/guide/authority.md): you, the orchestrator or a worker; what only you do, who answers questions, the files no agent edits.
- [Commands](docs/guide/commands.md): every `orchid` command (generated).
- [Configuration](docs/guide/configuration.md): `orchid.config.json` and its defaults.
- [Models per role](docs/guide/models.md): model tiers, a model per role, floors for critical
  work, the optional top tier, and where each session's model is shown.
- [Fresh stream worktrees](docs/guide/worktrees.md): dependencies installed once per worktree.
- [Branch upkeep](docs/guide/branches.md): merged branches deleted, idle ones archived, `orchid branch restore` to undo.
- [What the work serves](docs/guide/direction.md): release goals only you set, Next release,
  the evidence rule, Why this why now, Not now, and the precision badge.
- [How we build here](docs/principles.md): Orchid's own principles for modules, interfaces
  and comments; read before adding a module.
- [Building well](docs/guide/building-well.md): specs for features, the warn-mode standard,
  modularity and comment checks, and lean doc retrieval.
- [Credit lines](docs/guide/attribution.md): the `attribution` switches for Claude Code's and
  Orchid's credit lines.
- [What acts on its own](docs/guide/actors.md): every autonomous part, its switch and trace, and Idle
  (the orchestrator chats, nothing develops).
- [Testing locally](docs/guide/test-locally.md): what needs testing on a real machine, the OS
  sandbox, `orchid undo` and `orchid restore` included, and the known gaps.
- [Terminal journeys](docs/guide/testing-journeys.md): the real CLI driven in a terminal at two
  sizes, the captures it keeps, today's expected failures, and when CI runs it.
- [Running a project day to day](docs/guide/operations.md): scheduled jobs, sandboxed streams,
  skill management, archiving instead of deleting, recall, and decisions as data.
- [Gates, code health and docs](docs/guide/quality.md): gate modes, budgets and ratchets,
  maintenance, standard checks, and docs that stay true.
- [GitHub as the record](docs/guide/github.md): issues, milestones, epics and PR links, on
  GitHub, GitLab, Gitea or Forgejo.
- [Built, landed, verified](docs/guide/honesty.md): no bare "done", claims that carry proof, the
  done self-check, issue verification by a fresh agent, and blind review of landed streams.
- [Landing streams on main](docs/guide/merging.md): `orchid stream pr`, Orchid merging its own
  PRs, `orchid stream merge` and `revert`, required CI checks, and why a local merge to main is
  refused.
- [Versions and releases](docs/guide/releases.md): versions from commits, presets (semver,
  calver, tags-only, your own template), `orchid release` and milestone releases.
- [Updating Orchid](docs/guide/updates.md): `orchid update`, rollback, Claude Code versions.
- [What a fresh session is told](docs/guide/context.md): the bounded task list in the prompt and
  STATE.md, the history line, and `orchid task list` for the rest.
- [ROADMAP.md](ROADMAP.md): build phases and what still needs a real-machine test.
- [Decisions](docs/decisions/README.md): why each choice was made, one decision per file.

## Developing Orchid

```sh
npm install && npm link   # dist/ is committed; after changing src/, `npm run compile` and commit dist/
npm test               # vitest; no test needs the network, Discord or a Claude login
npm run typecheck
orchid docs check      # these docs against the code
```

[Measuring Orchid as a harness](docs/measurements/README.md): the task fixtures with hidden
tests, and the protocol for comparing Orchid with a plain Claude Code session.

The ledger is `.orchid/orchid.db` under the main worktree, shared by every worktree, and
`.orchid/STATE.md` is regenerated on every write. Rules for working on Orchid are in
[CLAUDE.md](CLAUDE.md).

## License

MIT: see [LICENSE](LICENSE).

<!-- orchid:verified 2026-12-08 -->
