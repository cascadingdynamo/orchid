import { execFile } from "node:child_process";
import { promisify } from "node:util";
/** `gh api` (REST). gh handles the login, so Orchid stores no GitHub token. */
export class GhReleasePublisher {
    repo;
    gh;
    run = promisify(execFile);
    constructor(repo, gh = "gh") {
        this.repo = repo;
        this.gh = gh;
    }
    async create(r) {
        const { stdout } = await this.run(this.gh, ["api", "-X", "POST", `repos/${this.repo}/releases`, "-f", `tag_name=${r.tag}`, "-f", `target_commitish=${r.target}`, "-f", `name=${r.name}`, "-f", `body=${r.notes}`, "-F", `prerelease=${r.prerelease}`], { maxBuffer: 10 * 1024 * 1024 });
        return { url: JSON.parse(stdout).html_url };
    }
}
export class FakeReleasePublisher {
    created = [];
    async create(r) {
        this.created.push(r);
        return { url: `https://example.test/releases/${r.tag}` };
    }
}
