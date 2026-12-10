/** Doc check settings, kept apart from docs.ts so config.ts can load them without a cycle (#109). */

/** Another area, or a path, a change in an area also affects, with why (#100). */
export interface DocHit {
  area?: string;
  path?: string;
  why: string;
}

export interface DocArea {
  name: string;
  code: string[];
  docs: string[];
  /** `before-merge`: a PR touching this area's code merges only after a blind review passes it (#110). */
  review?: "before-merge";
  /** What a change here also affects; briefs tell workers and blind reviewers to check them (#100). */
  hits?: DocHit[];
  /** Nearby areas a change here leaves alone; briefs keep workers and reviewers out of them (#100). */
  doesNotHit?: string[];
  /**
   * A shared foundation: code most of the project builds on (#339 P7). When a change to it goes
   * ready, the open streams that also change its code get a note (src/streams/foundations.ts).
   */
  foundation?: boolean;
}

export interface DocsConfig {
  /** Which docs describe which code. A project's docs/doc-map.json is read too. */
  map: DocArea[];
  /** Docs scanned for references and size. */
  scan: string[];
  /** History: references there are not checked (they describe the past). */
  history: string[];
  /** Working notes (plans, stream notes): checked, but what is found there is advice, never a failure (#154). Untracked agent state never decides a release. */
  notes: string[];
  /** Paths that live in the reader's project or machine, not in this repo (never checked). */
  external: string[];
  /** Hubs: short docs that link to topic files. Growth means a new topic file, not a bigger hub. */
  hubs: string[];
  /** Commits to an area's code since its doc last changed or was verified before the doc is stale. */
  staleAfterCommits: number;
  /** A doc that grew by more than this fraction on a branch (and by `growthMinLines`) is flagged. */
  growth: number;
  growthMinLines: number;
  /** Optional hard caps by glob, for a project that wants them. None by default (structure over limits). */
  maxLines: Record<string, number>;
  /** Docs that need a one-line description (frontmatter `description:` or `<!-- orchid:description ... -->`), so the index and `orchid docs find` can choose without opening them. */
  describe: string[];
  /** Where decision notes live, one decision per file. */
  decisions: string;
  /** A section this long with no subheading is flagged: split it so a reader can fetch a part. */
  sectionLines: number;
  /** Reading a doc longer than this whole (no offset or limit) is steered to its sections (gate doc_read). */
  readLines: number;
}

export const DEFAULT_DOCS: DocsConfig = {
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

export function docsConfig(raw: Partial<DocsConfig> | undefined): DocsConfig {
  return { ...DEFAULT_DOCS, ...(raw ?? {}) };
}
