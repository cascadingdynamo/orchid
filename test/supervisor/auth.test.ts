import { describe, expect, it } from "vitest";
import { authProblem, billingKind, followLogin, loginKind, parseAuthStatus, type LoginKind } from "../../src/supervisor/auth.js";

describe("auth checks", () => {
  it("accepts a Claude subscription login", () => {
    const status = parseAuthStatus(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));
    expect(authProblem(status, false)).toBeUndefined();
    expect(authProblem({ loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" }, false)).toBeUndefined();
  });

  it("refuses API billing unless allowed, and refuses no login at all", () => {
    expect(authProblem({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }, false)).toMatch(/API key/);
    expect(authProblem({ loggedIn: true, authMethod: "api_key" }, true)).toBeUndefined();
    expect(authProblem({ loggedIn: true, authMethod: "oauth_token", apiProvider: "bedrock" }, false)).toMatch(/bedrock/);
    expect(authProblem({ loggedIn: false }, true)).toMatch(/not logged in/);
  });

  it("with API billing allowed, an API key variable stands in for a missing login (presence only, #223)", () => {
    // Fake values: only the variable's presence is looked at.
    expect(authProblem({ loggedIn: false }, true, { ANTHROPIC_API_KEY: "fake-key" })).toBeUndefined();
    expect(authProblem({ loggedIn: false }, true, { ANTHROPIC_AUTH_TOKEN: "fake-token" })).toBeUndefined();
    // Not allowed, or no key: still refused.
    expect(authProblem({ loggedIn: false }, false, { ANTHROPIC_API_KEY: "fake-key" })).toMatch(/not logged in/);
    expect(authProblem({ loggedIn: false }, true, {})).toMatch(/not logged in/);
    // An empty variable is no key: the CLI would have nothing to use.
    for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
      expect(authProblem({ loggedIn: false }, true, { [k]: "" }), k).toMatch(/not logged in/);
      expect(authProblem({ loggedIn: false }, true, { [k]: undefined }), k).toMatch(/not logged in/);
      expect(billingKind({ allowApiBilling: true }, "subscription", { [k]: "" }), k).toBe("subscription");
    }
    // With API billing allowed, the refusal names the other way in.
    expect(authProblem({ loggedIn: false }, true, {})).toContain("ANTHROPIC_API_KEY");
    expect(authProblem({ loggedIn: false }, false, {})).not.toContain("ANTHROPIC_API_KEY");
  });

  it("tells an API login from a subscription login", () => {
    expect(loginKind({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" })).toBe("subscription");
    expect(loginKind({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" })).toBe("api");
    expect(loginKind({ loggedIn: true, authMethod: "oauth_token", apiProvider: "bedrock" })).toBe("api");
  });
});

describe("followLogin", () => {
  it("re-reads the login once its answer is older than the TTL, in the background, keeping the last on a failed read", async () => {
    let now = 0;
    let reads = 0;
    let next: LoginKind | Error = "api";
    const current = followLogin("subscription", async () => {
      reads++;
      if (next instanceof Error) throw next;
      return next;
    }, 5 * 60_000, () => now);
    expect(current()).toBe("subscription");
    now += 4 * 60_000;
    expect(current()).toBe("subscription");
    expect(reads).toBe(0);
    now += 60_000;
    // Answers at once with what it knows; the new read lands a moment later.
    expect(current()).toBe("subscription");
    await new Promise((r) => setImmediate(r));
    expect(current()).toBe("api");
    expect(reads).toBe(1);
    next = new Error("claude not found");
    now += 5 * 60_000;
    current();
    await new Promise((r) => setImmediate(r));
    expect(current()).toBe("api");
    expect(reads).toBe(2);
  });
});

describe("billingKind (#142)", () => {
  const sub = "subscription" as const;
  it("is api only when API billing is allowed and an API login or an API key variable is there", () => {
    expect(billingKind({ allowApiBilling: true }, "api", {})).toBe("api");
    expect(billingKind({ allowApiBilling: true }, sub, { ANTHROPIC_API_KEY: "x" })).toBe("api");
    expect(billingKind({ allowApiBilling: true }, undefined, { ANTHROPIC_AUTH_TOKEN: "x" })).toBe("api");
    expect(billingKind({ allowApiBilling: true }, sub, {})).toBe("subscription");
    // Not allowed: the key variables are removed from the session, so it bills the subscription.
    expect(billingKind({ allowApiBilling: false }, sub, { ANTHROPIC_API_KEY: "x" })).toBe("subscription");
    expect(billingKind({ allowApiBilling: false }, "api", {})).toBe("subscription");
  });

  it("looks only at the key variables, counts one only when it is non-empty, and never passes its value on (#223)", () => {
    const seen: string[] = [];
    const env = new Proxy({ ANTHROPIC_API_KEY: "fake-secret" } as Record<string, string>, {
      get: (t, k) => {
        seen.push(String(k));
        return t[String(k)];
      },
    });
    expect(billingKind({ allowApiBilling: true }, sub, env)).toBe("api");
    expect(authProblem({ loggedIn: false }, true, env)).toBeUndefined();
    // Only the two key variables are looked at, and the answer never carries the value.
    expect(new Set(seen)).toEqual(new Set(["ANTHROPIC_API_KEY"]));
    expect(billingKind({ allowApiBilling: true }, sub, { ANTHROPIC_API_KEY: "" })).toBe("subscription");
    expect(billingKind({ allowApiBilling: true }, sub, { ANTHROPIC_AUTH_TOKEN: "" })).toBe("subscription");
  });
});
