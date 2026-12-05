import { describe, expect, it } from "vitest";
import { forgeLinks } from "../../src/forge/forge.js";
import { linkingClient, linkRefs } from "../../src/discord/links.js";
import { FakeChatClient } from "../../src/discord/fake.js";

const gh = forgeLinks("github", "me/app");

describe("issue and PR links in Discord posts", () => {
  it("links numbers a word marks as an issue or a PR, on the forge's own pages", () => {
    expect(linkRefs("Done in PR #40, closes #12 and #13.", gh)).toBe(
      "Done in PR [#40](<https://github.com/me/app/pull/40>), closes [#12](<https://github.com/me/app/issues/12>) and [#13](<https://github.com/me/app/issues/13>).",
    );
    expect(linkRefs("Inbox: GH-62 (issue #62)", forgeLinks("gitlab", "g/app"))).toBe("Inbox: GH-62 (issue [#62](<https://gitlab.com/g/app/-/issues/62>))");
    expect(linkRefs("MR #5", forgeLinks("gitlab", "g/app"))).toBe("MR [#5](<https://gitlab.com/g/app/-/merge_requests/5>)");
    expect(linkRefs("Decision: #46", forgeLinks("gitea", "me/app"))).toBe("Decision: [#46](<https://codeberg.org/me/app/issues/46>)");
  });

  it("leaves Orchid's own numbers, code and links already written alone", () => {
    for (const text of ["Question #3 waits.", "run #12 passed", "`orchid issue #4`", "PR [#40](<https://x/pull/40>)", "see https://github.com/me/app/pull/40#issue-1"]) {
      expect(linkRefs(text, gh)).toBe(text);
    }
    // Linking twice changes nothing.
    const once = linkRefs("PR #40", gh);
    expect(linkRefs(once, gh)).toBe(once);
  });

  it("links what any part of Orchid posts, through the one wrapped client", async () => {
    const fake = new FakeChatClient({ alerts: "c-alerts" });
    const client = linkingClient(fake, gh);
    await client.connect();
    await client.send("c-alerts", "PR #7 waits to merge. Question #2 is open.");
    expect(fake.sent.at(-1)!.content).toBe("PR [#7](<https://github.com/me/app/pull/7>) waits to merge. Question #2 is open.");
    await client.sendWithButtons("c-alerts", "Merge issue #9?", []);
    expect(fake.sent.at(-1)!.content).toBe("Merge issue [#9](<https://github.com/me/app/issues/9>)?");
    // A method the client lacks stays missing, so callers can still check for it.
    expect(linkingClient({ ...fake, sendAs: undefined } as never, gh).sendAs).toBeUndefined();
  });
});
