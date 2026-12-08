import { describe, expect, it } from "vitest";
import { authProblem, loginKind, parseAuthStatus } from "../../src/supervisor/auth.js";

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

  it("tells an API login from a subscription login", () => {
    expect(loginKind({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" })).toBe("subscription");
    expect(loginKind({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" })).toBe("api");
    expect(loginKind({ loggedIn: true, authMethod: "oauth_token", apiProvider: "bedrock" })).toBe("api");
  });
});
