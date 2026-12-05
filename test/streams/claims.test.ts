import { describe, expect, it } from "vitest";
import { Ledger } from "../../src/ledger/ledger.js";
import { proveClaims } from "../../src/streams/claims.js";
import { recordLanding } from "../../src/streams/work-state.js";

function world() {
  const ledger = new Ledger(":memory:");
  ledger.addStream({ id: "parser", branch: "orchid/parser" });
  ledger.addStream({ id: "web", branch: "orchid/web" });
  ledger.setSetting("github.pr:parser", JSON.stringify({ number: 40, url: "https://github.com/me/app/pull/40" }));
  ledger.setSetting("github.pr:web", JSON.stringify({ number: 41, url: "https://github.com/me/app/pull/41" }));
  ledger.addTask({ id: "T1", title: "Tokens", status: "done", stream_id: "parser", issue: 12 });
  ledger.addTask({ id: "T2", title: "Login", status: "done", stream_id: "web", issue: 13 });
  ledger.addTask({ id: "T3", title: "Errors", status: "running", stream_id: "web" });
  ledger.updateStream("web", { status: "merged" });
  return ledger;
}

describe("claims carry their proof", () => {
  it("an unproven fixed claim keeps its words and gets a proof note, and is logged", () => {
    const ledger = world();
    const r = proveClaims(ledger, "Issue #12 is fixed. Moving on.");
    expect(r.text).toBe("Issue #12 is fixed (#12: built on `orchid/parser`, not landed yet). Moving on.");
    expect(ledger.listEvents({ kind: "claim.checked", limit: 5 })).toHaveLength(1);
  });

  it("a landed claim without a link gets its proof", () => {
    const ledger = world();
    expect(proveClaims(ledger, "T2 is done.").text).toBe("T2 is done (PR #41).");
    expect(proveClaims(ledger, "PR #41 merged, so login works.").text).toBe("PR #41 merged, so login works.");
    recordLanding(ledger, "T1", { commit: "abcdef1234567890" });
    expect(proveClaims(ledger, "T1 landed", { commit: (s) => `https://github.com/me/app/commit/${s}` }).text).toBe("T1 landed ([commit abcdef1234](<https://github.com/me/app/commit/abcdef1234567890>))");
  });

  it("work not built yet gets a note saying where it is", () => {
    const ledger = world();
    expect(proveClaims(ledger, "T3 is done.").text).toBe("T3 is done (T3: running, not built yet).");
  });

  it("a PR that is not merged is not called merged, and its words stay", () => {
    const ledger = world();
    expect(proveClaims(ledger, "PR #40 is merged.").text).toBe("PR #40 is merged (PR #40: not merged yet).");
  });

  it("mixed claims keep the landed part and say which is behind", () => {
    const ledger = world();
    expect(proveClaims(ledger, "T1 and T2 are done.").text).toBe("T1 and T2 are done (T1: built on `orchid/parser`, not landed yet).");
  });

  // Each sentence is a claim about #12 (built, not landed) or #13 (landed in PR #41), or not a claim.
  const CLAIMS: [string, string][] = [
    ["I fixed #12, so you can try it.", "I fixed #12 (#12: built on `orchid/parser`, not landed yet), so you can try it."],
    ["#12 is complete.", "#12 is complete (#12: built on `orchid/parser`, not landed yet)."],
    ["Issue #12 is closed.", "Issue #12 is closed (#12: built on `orchid/parser`, not landed yet)."],
    ["Done with #12 when CI went green.", "Done with #12 (#12: built on `orchid/parser`, not landed yet) when CI went green."],
    ["#12 has been merged into main.", "#12 has been merged into main (#12: built on `orchid/parser`, not landed yet)."],
    ["#13 is done.", "#13 is done (PR #41)."],
    // The re-review's misses: a label before a colon, a pronoun for the subject, and "wrapped up".
    ["#12: done.", "#12: done (#12: built on `orchid/parser`, not landed yet)."],
    ["Checked #12; it is complete.", "Checked #12; it is complete (#12: built on `orchid/parser`, not landed yet)."],
    ["No longer blocked on #12, it's done.", "No longer blocked on #12, it's done (#12: built on `orchid/parser`, not landed yet)."],
    ["Wrapped up #12 — all tests pass.", "Wrapped up #12 — all tests pass (#12: built on `orchid/parser`, not landed yet)."],
    ["T3: finished.", "T3: finished (T3: running, not built yet)."],
  ];
  it.each(CLAIMS)("true positive: %s", (before, after) => {
    expect(proveClaims(world(), before).text).toBe(after);
  });

  const NOT_CLAIMS = [
    "I'm done reading the docs for #13.",
    "I'm done reading the docs for #12.",
    "T1 is not done yet.",
    "Once PR #40 is merged, #12 closes.",
    "Issue #99 is fixed.",
    "Done with the plan for today.",
    "I fixed the typo in src/lex.ts.",
    "#12 will be merged after review.",
    "Is #12 done?",
    "#12 isn't fixed.",
    "When #12 is merged, I'll start T3.",
    // The re-review's false notes: a claim about something else that names #12, and a merge that is not a landing.
    "I closed the duplicate of #12.",
    "Closed the dupe of issue #12 as a copy.",
    "Merged the fix for #12 into the stream branch.",
    "Merged T1 into `orchid/parser` for the next build.",
    "Merged the fix for #12 into its worktree branch.",
    "Looked at #12; it's not done yet.",
  ];
  it.each(NOT_CLAIMS)("leaves alone: %s", (text) => {
    const ledger = world();
    expect(proveClaims(ledger, text).text).toBe(text);
    expect(ledger.listEvents({ kind: "claim.checked", limit: 5 })).toHaveLength(0);
  });
});
