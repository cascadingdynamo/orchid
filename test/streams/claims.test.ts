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
  it("an unproven fixed claim is rewritten as built, not landed, and logged", () => {
    const ledger = world();
    const r = proveClaims(ledger, "Issue #12 is fixed. Moving on.");
    expect(r.text).toBe("Issue #12 is built, not landed (Orchid: T1 is built on `orchid/parser`, not landed). Moving on.");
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
    expect(proveClaims(ledger, "T3 is done.").text).toBe("T3 is done (Orchid: T3 is running).");
  });

  it("a PR that is not merged is not called merged", () => {
    const ledger = world();
    expect(proveClaims(ledger, "PR #40 is merged.").text).toBe("PR #40 is built, not landed (Orchid: PR #40 is not merged).");
  });

  it("leaves alone what it cannot judge: hedged or future claims, unknown refs, plain talk", () => {
    const ledger = world();
    for (const text of ["T1 is not done yet.", "Once PR #40 is merged, #12 closes.", "Issue #99 is fixed.", "Done with the plan for today.", "I fixed the typo in src/lex.ts."]) {
      expect(proveClaims(ledger, text).text).toBe(text);
    }
    expect(ledger.listEvents({ kind: "claim.checked", limit: 5 })).toHaveLength(0);
  });

  it("mixed claims keep the landed part and say which is behind", () => {
    const ledger = world();
    expect(proveClaims(ledger, "T1 and T2 are done.").text).toBe("T1 and T2 are done (Orchid: T1 is built on `orchid/parser`, not landed).");
  });
});
