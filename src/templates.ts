import type { ReleaseConfig } from "./release/config.js";
import type { OrchidConfig } from "./config.js";
import { healthConfig } from "./maintenance/health-config.js";
import { AGENT_STATE } from "./authority/paths.js";

/** New projects start with file length measured as an indicator (#139); turn on more in orchid.config.json. */
const HEALTH_START = healthConfig({ metrics: { fileLines: { on: true, budget: 400 } } as never });

export interface Template {
  description: string;
  config: Omit<Partial<OrchidConfig>, "release"> & { release?: Partial<ReleaseConfig> };
  roadmap: string;
  /** Extra files to create if missing, relative to the root. */
  files?: Record<string, string>;
}

/**
 * A new project's roadmap starts with no phases (#97): the first plan comes from the owner's
 * answers to Orchid's questions, and each goal and task is accepted on its own.
 */
const ROADMAP_HEADER = `# Roadmap

The plan for this project. It starts with no phases: Orchid asks you what the
project is for, what the next release should do and what is out of scope, drafts
goals and tasks from your answers, and asks you to accept, change or drop each one.
Add phases here yourself if you want them in the repo, each with a done criterion.
`;

export const TEMPLATES = {
  default: {
    description: "A blank roadmap and CLAUDE.md as the rules file.",
    config: {},
    roadmap: ROADMAP_HEADER,
  },
  node: {
    description: "A Node or TypeScript project: rules in CLAUDE.md, tests must pass before a worker reports done.",
    config: {
      rules: ["CLAUDE.md", ".orchid-rules/worker.md"],
      orchestratorEditable: [...AGENT_STATE, "ROADMAP.md", "docs/", "CHANGELOG.md"],
      health: HEALTH_START,
      standards: ["risk-review", "conventional-commits", "docs-check", "versioning"],
      release: { preset: "semver", checks: ["npm test"] },
    },
    roadmap: ROADMAP_HEADER,
    files: {
      "package.json": `{
  "name": "project",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
`,
      ".orchid-rules/worker.md": `# Worker rules

- Work only in your own git worktree and branch. You are your stream's only editor.
- First read your stream's notes (.orchid/streams/<stream>/NOTES.md), its last handoff
  (HANDOFF.md) and your task's plan (.orchid/plans/<task>.md), and check the worktree for
  uncommitted work left by an earlier agent.
- Commit, then run the tests through the queue, in the background:
  \`orchid run test --task <task> --stream <stream> -- npm test\`. It runs in your stream's
  worktree wherever you start it, so you never need to cd. Only a pass on your final commit
  from a clean tree counts; report the run number.
- A merge of main that stops on conflicts only in generated files (config \`generated\`, such as
  dist/): run \`orchid stream regenerate\`, which rebuilds them; never resolve them by hand.
- Add anything the next agent in this area should know: \`orchid stream note <stream> "..."\`.
- Before you write a new component, icon, style, token or helper, look at what exists:
  \`orchid catalog --stream <stream>\` (or \`--query <words>\`). Reuse it, or extend it. In
  protected folders a new file needs \`orchid reuse justify\` first.
- An error or stack trace outside your task's scope: report it with
  \`orchid bug add --file <log>\` (or paste it). Orchid counts repeats of the same bug
  instead of filing them again, and tells you a known bug's lesson.
- To show the owner something, such as a screenshot of a UI change, save it in your worktree
  and run \`orchid image <file> --caption "<what it shows>"\` (PNG, JPEG, GIF or WebP, up to
  8 MB). Add \`--question <id>\` to show it beside a question you asked.
- Need the owner's decision? \`orchid question ask "..." --type confirm|choose|text|poll\`
  (with \`--options\` for choose and poll), and always \`--recommend <answer> --why "<one line>"\`
  (required except for text). Never post to Discord yourself.
- File work you notice but should not do now as a follow-up, for the owner to decide:
  \`orchid task add <new id> "<title>" --parent <task>\`.
- Finish with \`orchid agent update <your id> --status done --summary "..."\`.
`,
    },
  },
  python: {
    description: "A Python project: rules in CLAUDE.md, pytest must pass before a worker reports done.",
    config: { rules: ["CLAUDE.md", ".orchid-rules/worker.md"], health: HEALTH_START, standards: ["risk-review", "conventional-commits", "docs-check", "versioning"], release: { preset: "semver", checks: ["pytest"] } },
    roadmap: ROADMAP_HEADER,
    files: {
      ".orchid-rules/worker.md": `# Worker rules

- Work only in your own git worktree and branch. You are your stream's only editor.
- First read your stream's notes (.orchid/streams/<stream>/NOTES.md), its last handoff
  (HANDOFF.md) and your task's plan (.orchid/plans/<task>.md), and check the worktree for
  uncommitted work left by an earlier agent.
- Commit, then run the tests through the queue, in the background:
  \`orchid run test --task <task> --stream <stream> -- pytest\`. It runs in your stream's
  worktree wherever you start it, so you never need to cd. Only a pass on your final commit
  from a clean tree counts; report the run number.
- A merge of main that stops on conflicts only in generated files (config \`generated\`, such as
  dist/): run \`orchid stream regenerate\`, which rebuilds them; never resolve them by hand.
- Add anything the next agent in this area should know: \`orchid stream note <stream> "..."\`.
- Before you write a new component, icon, style, token or helper, look at what exists:
  \`orchid catalog --stream <stream>\` (or \`--query <words>\`). Reuse it, or extend it. In
  protected folders a new file needs \`orchid reuse justify\` first.
- An error or stack trace outside your task's scope: report it with
  \`orchid bug add --file <log>\` (or paste it). Orchid counts repeats of the same bug
  instead of filing them again, and tells you a known bug's lesson.
- To show the owner something, such as a screenshot of a UI change, save it in your worktree
  and run \`orchid image <file> --caption "<what it shows>"\` (PNG, JPEG, GIF or WebP, up to
  8 MB). Add \`--question <id>\` to show it beside a question you asked.
- Need the owner's decision? \`orchid question ask "..." --type confirm|choose|text|poll\`
  (with \`--options\` for choose and poll), and always \`--recommend <answer> --why "<one line>"\`
  (required except for text). Never post to Discord yourself.
- File work you notice but should not do now as a follow-up, for the owner to decide:
  \`orchid task add <new id> "<title>" --parent <task>\`.
- Finish with \`orchid agent update <your id> --status done --summary "..."\`.
`,
    },
  },
} satisfies Record<string, Template>;

export type TemplateName = keyof typeof TEMPLATES;
