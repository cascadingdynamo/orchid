import type { OrchidConfig } from "./config.js";

export interface Template {
  description: string;
  config: Partial<OrchidConfig>;
  roadmap: string;
  /** Extra files to create if missing, relative to the root. */
  files?: Record<string, string>;
}

const ROADMAP_HEADER = `# Roadmap

The orchestrator works through this file. Keep phases small, each with a done
criterion, so a cleared orchestrator can pick up from the ledger and this file alone.
`;

export const TEMPLATES = {
  default: {
    description: "A blank roadmap and CLAUDE.md as the rules file.",
    config: {},
    roadmap: `${ROADMAP_HEADER}
## 1. First milestone

What it delivers.

Done when: a check anyone can run.
`,
  },
  node: {
    description: "A Node or TypeScript project: rules in CLAUDE.md, tests must pass before a worker reports done.",
    config: {
      rules: ["CLAUDE.md", ".orchid-rules/worker.md"],
      orchestratorEditable: [".orchid/", "ROADMAP.md", "docs/", "CHANGELOG.md"],
    },
    roadmap: `${ROADMAP_HEADER}
## 1. First milestone

Done when: \`npm test\` passes and the feature is covered by a test.
`,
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

- Work only in your own git worktree and branch.
- Run \`npm test\` before you report done, and report the result.
- Finish with \`orchid agent update <your id> --status done --summary "..."\`.
`,
    },
  },
  python: {
    description: "A Python project: rules in CLAUDE.md, pytest must pass before a worker reports done.",
    config: { rules: ["CLAUDE.md", ".orchid-rules/worker.md"] },
    roadmap: `${ROADMAP_HEADER}
## 1. First milestone

Done when: \`pytest\` passes and the feature is covered by a test.
`,
    files: {
      ".orchid-rules/worker.md": `# Worker rules

- Work only in your own git worktree and branch.
- Run \`pytest\` before you report done, and report the result.
- Finish with \`orchid agent update <your id> --status done --summary "..."\`.
`,
    },
  },
} satisfies Record<string, Template>;

export type TemplateName = keyof typeof TEMPLATES;
