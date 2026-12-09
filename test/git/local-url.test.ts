import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { localPath } from "../../src/git/daemon-git.js";
import { hostOf, judgeUrl } from "../../src/git/remote-url.js";
import { fileUrl, hostUrl, scpUrl, urlPath } from "./local-url.js";

/** #317, class 4: URLs to local paths read the same on Windows as elsewhere. */
describe("URLs to local paths, on every OS", () => {
  it("builds well-formed URLs from a Windows path", () => {
    const p = "C:\\Users\\runner\\repo";
    expect(urlPath(p, "win32")).toBe("/C:/Users/runner/repo");
    expect(fileUrl(p, "win32")).toBe("file:///C:/Users/runner/repo");
    expect(hostUrl("ssh", "127.0.0.1", p, "win32")).toBe("ssh://127.0.0.1/C:/Users/runner/repo");
    expect(scpUrl("localhost", p, "win32")).toBe("localhost:/C:/Users/runner/repo");
    expect(fileUrl("/srv/r", "linux")).toBe("file:///srv/r");
  });

  it("judges a loopback URL to a Windows path as this machine, however it is written", () => {
    for (const u of ["ssh://127.0.0.1/C:/Users/r", "localhost:/C:/Users/r", "git://localhost/C:/Users/r"]) expect(judgeUrl(u), u).toBe("local");
  });

  it("fails closed on an authority it cannot read: a pasted Windows path, a backslash, a port that is not digits", () => {
    for (const u of ["ssh://127.0.0.1C:\\Users\\r", "ssh://evil.example\\@github.com/x", "https://github.com:x/y", "ssh://h%6fst/x", "ssh://a b/x"]) {
      expect(hostOf(u), u).toBeUndefined();
      expect(judgeUrl(u), u).toBe("local");
    }
    expect(hostOf("ssh://git@example.com:22/x")).toBe("example.com");
    expect(judgeUrl("ssh://git@example.com:22/x")).toBe("remote");
  });

  it("reads a file: URL to a Windows drive as the drive path, and a remote helper or other scheme as no path", () => {
    expect(localPath("file:///C:/Users/r", "C:\\w", "win32")).toBe("C:/Users/r");
    expect(localPath("file://localhost/C:/Users/r", "C:\\w", "win32")).toBe("C:/Users/r");
    expect(localPath("file:///srv/r", "/w", "linux")).toBe("/srv/r");
    expect(localPath("C:\\Users\\r", "C:\\w", "win32")).toBe("C:\\Users\\r");
    expect(localPath("r", "C:\\w", "win32")).toBe("C:\\w\\r");
    for (const platform of ["win32", "linux"] as const) {
      expect(localPath("orchidtest::x", "/w", platform)).toBeNull();
      expect(localPath("weird://h/r", "/w", platform)).toBeNull();
      // Another host, or a URL that does not decode: refused by the caller.
      expect(localPath("file://server/share/r", "/w", platform)).toBeUndefined();
      expect(localPath("file:///%E0%A4%A", "/w", platform)).toBeUndefined();
    }
  });

  it("is how the git tests build every URL to a path (guard)", () => {
    const dir = __dirname;
    // A scheme and host, or `host:`, pasted before an interpolated path.
    const pasted = /`(?:file:\/\/|[a-z+]+:\/\/[^`/$]+|[a-z0-9.[\]]+:)\$\{/i;
    const found = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && f !== "local-url.ts" && f !== "local-url.test.ts")
      .flatMap((f) =>
        readFileSync(path.join(dir, f), "utf8")
          .split("\n")
          .filter((l) => pasted.test(l.replace(/url\.\$\{[^}]*\}\.\w+=/g, "")))
          .map((l) => `${f}: ${l.trim()}`),
      );
    expect(found).toEqual([]);
  });
});
