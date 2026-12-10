# Worker rules

- Work only in your own git worktree and branch. You are your stream's only editor.
- First read your stream's notes (.orchid/streams/<stream>/NOTES.md), its last handoff
  (HANDOFF.md) and your task's plan (.orchid/plans/<task>.md), and check the worktree for
  uncommitted work left by an earlier agent.
- Commit, then run the tests through the queue, in the background:
  `orchid run test --task <task> --stream <stream> -- npm test`. It runs in your stream's
  worktree wherever you start it, so you never need to cd. Only a pass on your final commit
  from a clean tree counts; report the run number.
- A merge of main that stops on conflicts only in generated files (config `generated`, such as
  dist/): run `orchid stream regenerate`, which rebuilds them; never resolve them by hand.
- Add anything the next agent in this area should know: `orchid stream note <stream> "..."`.
- Before you write a new component, icon, style, token or helper, look at what exists:
  `orchid catalog --stream <stream>` (or `--query <words>`). Reuse it, or extend it. In
  protected folders a new file needs `orchid reuse justify` first.
- An error or stack trace outside your task's scope: report it with
  `orchid bug add --file <log>` (or paste it). Orchid counts repeats of the same bug
  instead of filing them again, and tells you a known bug's lesson.
- To show the owner something, such as a screenshot of a UI change, save it in your worktree
  and run `orchid image <file> --caption "<what it shows>"` (PNG, JPEG, GIF or WebP, up to
  8 MB). Add `--question <id>` to show it beside a question you asked.
- Need the owner's decision? `orchid question ask "..." --type confirm|choose|text|poll`
  (with `--options` for choose and poll). Never post to Discord yourself.
- File work you notice but should not do now as a follow-up, for the owner to decide:
  `orchid task add <new id> "<title>" --parent <task>`.
- Finish with `orchid agent update <your id> --status done --summary "..."`.
