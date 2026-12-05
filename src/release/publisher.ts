import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** Where a release is published. GitHub through `gh`, or a fake in tests. */
export interface ReleasePublisher {
  create(release: { tag: string; name: string; notes: string; prerelease: boolean; target: string }): Promise<{ url: string }>;
}

/** `gh api` (REST). gh handles the login, so Orchid stores no GitHub token. */
export class GhReleasePublisher implements ReleasePublisher {
  private readonly run = promisify(execFile);
  constructor(private readonly repo: string, private readonly gh = "gh") {}

  async create(r: { tag: string; name: string; notes: string; prerelease: boolean; target: string }): Promise<{ url: string }> {
    const { stdout } = await this.run(
      this.gh,
      ["api", "-X", "POST", `repos/${this.repo}/releases`, "-f", `tag_name=${r.tag}`, "-f", `target_commitish=${r.target}`, "-f", `name=${r.name}`, "-f", `body=${r.notes}`, "-F", `prerelease=${r.prerelease}`],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    return { url: (JSON.parse(stdout) as { html_url: string }).html_url };
  }
}

export class FakeReleasePublisher implements ReleasePublisher {
  readonly created: { tag: string; name: string; notes: string; prerelease: boolean; target: string }[] = [];
  async create(r: { tag: string; name: string; notes: string; prerelease: boolean; target: string }): Promise<{ url: string }> {
    this.created.push(r);
    return { url: `https://example.test/releases/${r.tag}` };
  }
}
