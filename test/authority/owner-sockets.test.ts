import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { multiplexerFolders, ownerSocketDenies as allDenies, sandboxPlan, type OwnerSocketScan } from "../../src/authority/sandbox.js";
import { DEFAULT_CONFIG } from "../../src/config.js";
import { tempDir } from "../helpers.js";

/**
 * #536: every socket of the owner's in the shared temp and runtime folders is hidden from agents, by
 * the rule (the owner's socket, or a folder holding one), never by a list of known programs. tmux,
 * screen, zellij, kitty and wezterm are cases of it. Real sockets in a temp folder standing in for /tmp.
 */
/** What the rule finds: the scan's answer without the multiplexers' fixed default folders, which are always in it (tested on their own below). */
const ownerSocketDenies = (scan: OwnerSocketScan) => {
  const fixed = multiplexerFolders({}, scan.uid!, scan.user);
  return allDenies(scan).filter((p) => !fixed.includes(p));
};

/** The scan runs only on Linux (sandboxPlan: `linux ? ownerSocketDenies(…)`); macOS confines sockets with
 * Seatbelt's allowUnixSockets, and its /tmp is a link to /private/tmp, so these real-folder cases are Linux's. */
const describeLinux = process.platform === "linux" ? describe : describe.skip;

describeLinux("ownerSocketDenies (#536)", () => {
  const servers: Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });
  const listen = async (p: string) => {
    mkdirSync(path.dirname(p), { recursive: true });
    const s = createServer((c) => c.end());
    servers.push(s);
    await new Promise<void>((resolve) => s.listen(p, resolve));
    return p;
  };
  const uid = process.getuid?.() ?? 0; // describe.skip still runs this body on Windows, which has no getuid

  it("hides a folder holding the owner's socket at any depth, and a bare socket by itself", async () => {
    const tmp = tempDir();
    await listen(path.join(tmp, `tmux-${uid}`, "default"));
    await listen(path.join(tmp, `zellij-${uid}`, "0.40", "session"));
    await listen(path.join(tmp, "kitty-1"));
    mkdirSync(path.join(tmp, "plain", "deeper"), { recursive: true });
    writeFileSync(path.join(tmp, "notes.txt"), "x");
    const denies = ownerSocketDenies({ env: {}, uid, places: [tmp], needed: [], writes: [] });
    expect(denies.sort()).toEqual([path.join(tmp, "kitty-1"), path.join(tmp, `tmux-${uid}`), path.join(tmp, `zellij-${uid}`)].sort());
  });

  it("leaves another user's sockets and the sandbox runtime's own proxy sockets alone", async () => {
    const tmp = tempDir();
    await listen(path.join(tmp, "claude-http-abc.sock"));
    await listen(path.join(tmp, "claude-socks-abc.sock"));
    await listen(path.join(tmp, "theirs"));
    expect(ownerSocketDenies({ env: {}, uid: uid + 1, places: [tmp], needed: [], writes: [] })).toEqual([]);
    expect(ownerSocketDenies({ env: {}, uid, places: [tmp], needed: [], writes: [] })).toEqual([path.join(tmp, "theirs")]);
  });

  it("looks inside a folder the session writes or needs to reach, and never hides what it needs", async () => {
    const shared = tempDir();
    const ownTmp = path.join(shared, "orchestrator-tmp");
    await listen(path.join(ownTmp, `tmux-${uid}`, "default"));
    const project = path.join(shared, "home", "p", "repo");
    await listen(path.join(project, ".orchid", "run", "agent.sock"));
    await listen(path.join(shared, "home", "elsewhere", "s"));
    const denies = ownerSocketDenies({ env: {}, uid, places: [shared], needed: [project], writes: [ownTmp] });
    expect(denies.sort()).toEqual([path.join(ownTmp, `tmux-${uid}`), path.join(shared, "home", "elsewhere")].sort());
  });

  it("hides the sockets the environment names (TMUX, KITTY_LISTEN_ON), but not one the session needs", async () => {
    const home = tempDir();
    const tmux = await listen(path.join(home, "t", "default"));
    const kitty = await listen(path.join(home, "k", "kitty.sock"));
    const own = await listen(path.join(home, "own.sock"));
    const env = { TMUX: `${tmux},1234,0`, KITTY_LISTEN_ON: `unix:${kitty}`, ORCHID_DAEMON_SOCKET: own, HOME: home };
    expect(ownerSocketDenies({ env, uid, places: [], needed: [own], writes: [] }).sort()).toEqual([kitty, tmux].sort());
  });

  it("looks in the folders the multiplexers' settings name (TMUX_TMPDIR), and hides a private one whole (SCREENDIR)", async () => {
    const home = tempDir();
    await listen(path.join(home, "tm", `tmux-${uid}`, "default"));
    const screens = path.join(home, ".screen");
    mkdirSync(screens, { mode: 0o700 });
    await listen(path.join(screens, "123.pts-0.host"));
    const denies = ownerSocketDenies({ env: { TMUX_TMPDIR: path.join(home, "tm"), SCREENDIR: screens }, uid, places: [], needed: [], writes: [] });
    expect(denies.sort()).toEqual([path.join(home, "tm", `tmux-${uid}`), screens].sort());
  });

  it("hides a socket inside Claude Code's own temp folder by itself, never the folder its commands write", async () => {
    const tmp = tempDir();
    const claude = path.join(tmp, `claude-${uid}`);
    const sock = await listen(path.join(claude, "task", "s"));
    const plan = sandboxPlan({ root: path.join(tmp, "repo"), config: { ...DEFAULT_CONFIG.agentSandbox }, base: "main", remote: "origin", support: { supported: true, missing: [] }, platform: "linux", env: {}, home: path.join(tmp, "home"), tmp, socketPlaces: [tmp] });
    const deny = plan.settings!.filesystem.denyRead;
    expect(deny).toContain(path.join(claude, "task"));
    expect(deny).not.toContain(claude);
    expect(deny.some((d) => d === sock || d === claude)).toBe(false);
  });

  it("always hides the multiplexers' own folders, there or not yet, so a server started after the plan is out of reach", () => {
    const home = tempDir();
    const tm = path.join(home, "tm");
    const denies = allDenies({ env: { TMUX_TMPDIR: tm, SCREENDIR: path.join(home, "scr"), ZELLIJ_SOCKET_DIR: path.join(home, "zj") }, uid, user: "someone", places: [], needed: [], writes: [] });
    expect(denies).toEqual(
      expect.arrayContaining([
        path.join(tm, `tmux-${uid}`),
        `/tmp/tmux-${uid}`,
        `/tmp/zellij-${uid}`,
        "/tmp/screens",
        "/run/screen/S-someone",
        `/tmp/cc-socks-${uid}`,
        `/tmp/cc-daemon-${uid}`,
        path.join(home, "scr"),
        path.join(home, "zj"),
      ]),
    );
  });

  it("never hides a multiplexer folder that holds what the session reaches", () => {
    const tmp = tempDir();
    const ownTmp = path.join(tmp, `tmux-${uid}`, "mine");
    const denies = allDenies({ env: { TMUX_TMPDIR: tmp }, uid, user: "someone", places: [], needed: [], writes: [ownTmp] });
    expect(denies).not.toContain(path.join(tmp, `tmux-${uid}`));
  });

  it("hides a folder it may pass through but cannot list, as one that may hold a socket", async () => {
    const tmp = tempDir();
    const locked = path.join(tmp, "locked");
    await listen(path.join(locked, "s"));
    chmodSync(locked, 0o100);
    try {
      expect(ownerSocketDenies({ env: {}, uid, places: [tmp], needed: [], writes: [] })).toEqual([locked]);
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});
