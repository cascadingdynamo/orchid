import { execRunner } from "../forge/cli.js";
/** `gh api` (REST), through the forge helper (src/forge/cli.ts), which supplies the login. */
export class GhReleasePublisher {
    repo;
    gh;
    run;
    constructor(repo, gh = "gh", run = execRunner) {
        this.repo = repo;
        this.gh = gh;
        this.run = run;
    }
    async create(r) {
        const stdout = await this.run(this.gh, ["api", "-X", "POST", `repos/${this.repo}/releases`, "-f", `tag_name=${r.tag}`, "-f", `target_commitish=${r.target}`, "-f", `name=${r.name}`, "-f", `body=${r.notes}`, "-F", `prerelease=${r.prerelease}`]);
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
