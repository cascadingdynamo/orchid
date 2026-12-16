import { LINE_BREAK } from "../text/lines.js";
import { execRunner, type CliRunner } from "../forge/cli.js";

/** Where a release is published. GitHub through `gh`, or a fake in tests. */
export interface ReleasePublisher {
  create(release: { tag: string; name: string; notes: string; prerelease: boolean; target: string }): Promise<{ url: string }>;
}

/** A timeout may come after the forge created the release. The tag is already pushed. */
export function publishAdvice(tag: string, err: unknown): string {
  const reason = (err instanceof Error ? err.message : String(err)).split(LINE_BREAK)[0];
  return `Orchid could not confirm publication (${reason}). Check the releases page for ${tag}. If no release exists, create one from that tag.`;
}

/** `gh api` (REST), through the forge helper (src/forge/cli.ts), which supplies the login. */
export class GhReleasePublisher implements ReleasePublisher {
  constructor(
    private readonly repo: string,
    private readonly gh = "gh",
    private readonly run: CliRunner = execRunner,
  ) {}

  async create(r: { tag: string; name: string; notes: string; prerelease: boolean; target: string }): Promise<{ url: string }> {
    const stdout = await this.run(this.gh, ["api", "-X", "POST", `repos/${this.repo}/releases`, "-f", `tag_name=${r.tag}`, "-f", `target_commitish=${r.target}`, "-f", `name=${r.name}`, "-f", `body=${r.notes}`, "-F", `prerelease=${r.prerelease}`]);
    return { url: (JSON.parse(stdout) as { html_url: string }).html_url };
  }
}

export class FakeReleasePublisher implements ReleasePublisher {
  errorAfterCreate?: Error;
  readonly created: { tag: string; name: string; notes: string; prerelease: boolean; target: string }[] = [];
  async create(r: { tag: string; name: string; notes: string; prerelease: boolean; target: string }): Promise<{ url: string }> {
    this.created.push(r);
    if (this.errorAfterCreate) throw this.errorAfterCreate;
    return { url: `https://example.test/releases/${r.tag}` };
  }
}
