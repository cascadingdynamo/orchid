import { LINE_BREAK } from "../text/lines.js";
import { execRunner } from "../forge/cli.js";
/** A timeout may come after the forge created the release. The tag is already pushed. */
export function publishAdvice(tag, err) {
    const reason = (err instanceof Error ? err.message : String(err)).split(LINE_BREAK)[0];
    return `Orchid could not confirm publication (${reason}). Check the releases page for ${tag}. If no release exists, create one from that tag.`;
}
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
    errorAfterCreate;
    created = [];
    async create(r) {
        this.created.push(r);
        if (this.errorAfterCreate)
            throw this.errorAfterCreate;
        return { url: `https://example.test/releases/${r.tag}` };
    }
}
