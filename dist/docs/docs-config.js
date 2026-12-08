/** Doc check settings, kept apart from docs.ts so config.ts can load them without a cycle (#109). */
export const DEFAULT_DOCS = {
    map: [],
    scan: ["README.md", "CLAUDE.md", "AGENTS.md", "ROADMAP.md", "docs/**/*.md", ".orchid/streams/*/NOTES.md", ".orchid/plans/*.md"],
    history: ["docs/decisions.md", "docs/decisions/**", "docs/archive/**", "docs/superpowers/**", "CHANGELOG.md"],
    hubs: ["README.md", "CLAUDE.md", "AGENTS.md", "docs/README.md"],
    notes: [".orchid/**"],
    external: [".orchid/**", ".claude/**"],
    staleAfterCommits: 10,
    growth: 0.25,
    growthMinLines: 20,
    maxLines: {},
    describe: ["docs/**/*.md"],
    decisions: "docs/decisions",
    sectionLines: 80,
    readLines: 150,
};
export function docsConfig(raw) {
    return { ...DEFAULT_DOCS, ...(raw ?? {}) };
}
