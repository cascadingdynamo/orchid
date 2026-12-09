import { describe, expect, it, vi } from "vitest";

// Part of #317 (class 4: host-dependent behaviour). The sandbox's paths are POSIX on every host, so
// hiddenRead must give the same answers when the host `path` is win32. Mocked here, on any OS.
vi.mock("node:path", async (orig) => {
  const real = await orig<typeof import("node:path")>();
  return { ...real, default: real.win32, ...real.win32, posix: real.posix, win32: real.win32 };
});

import { hiddenRead } from "../../src/authority/sandbox.js";

describe("hiddenRead with a Windows host path module (#317)", () => {
  const fs = { denyRead: ["/home/u/.claude", "/home/u/.ssh"], allowRead: ["/home/u/.claude/skills"] };
  it("judges POSIX sandbox paths, not C:\\ ones", () => {
    expect(hiddenRead("cat /home/u/.ssh/id_rsa", "cat: /home/u/.ssh/id_rsa: No such file or directory", fs, "/home/u")).toMatchObject({ path: "/home/u/.ssh/id_rsa", folder: "/home/u/.ssh", named: true, access: "read" });
    expect(hiddenRead("echo x > /home/u/.ssh/k", "sh: cannot open /home/u/.ssh/k: No such file or directory", fs, "/home/u")).toMatchObject({ access: "write" });
    expect(hiddenRead("cat $HOME/.ssh/id_rsa", "cat: /home/u/.ssh/id_rsa: No such file or directory", fs, "/home/u")).toMatchObject({ named: true });
    expect(hiddenRead("cat /home/u/.claude/skills/a/x", "cat: /home/u/.claude/skills/a/x: No such file or directory", fs, "/home/u")).toBeUndefined();
  });
});
