import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { readEnvFile, readPrivateFile, writeEnvFile, writePrivateFile, type CommandResult } from "../../src/setup/env.js";
import { secretsFolderIsOrchids } from "../../src/setup/user-paths.js";
import { windowsProgram } from "../../src/shell/system-program.js";
import { tempDir } from "../helpers.js";
import { fileIdentity } from "../../src/fs/identity.js";

const posix = process.platform !== "win32";
const SID = "S-1-5-21-1004336348-1177238915-682003330-1001";

/** A fake runner for whoami and icacls: records each call, answers as Windows would. */
function windows(answer: (cmd: string, args: string[]) => Partial<CommandResult> = () => ({})) {
  const calls: [string, string[]][] = [];
  const run = (program: string, args: string[]): CommandResult => {
    calls.push([program, args]);
    // Called by absolute path (#237); the fakes answer by the program's name.
    const cmd = path.win32.basename(program, ".exe").toLowerCase();
    const base = cmd === "whoami" ? { status: 0, stdout: `"desktop-1\\\\me","${SID}"\r\n`, stderr: "" } : { status: 0, stdout: "processed 1 files", stderr: "" };
    return { ...base, ...answer(cmd, args) };
  };
  return { calls, run, icacls: () => calls.filter(([c]) => path.win32.basename(c, ".exe").toLowerCase() === "icacls").map(([, a]) => a) };
}

describe("writePrivateFile on Windows: an ACL for you alone", () => {
  // A bare name is looked for in the working folder and PATH first (#237).
  it("runs whoami and icacls from the Windows folder, never by bare name", () => {
    const w = windows();
    writePrivateFile(path.join(tempDir(), "orchid", "f"), "x", { platform: "win32", run: w.run, env: {} });
    const programs = [...new Set(w.calls.map(([c]) => c))];
    expect(programs).toEqual([windowsProgram("System32\\whoami.exe", "win32"), windowsProgram("System32\\icacls.exe", "win32")]);
    for (const p of programs) expect(path.win32.isAbsolute(p), p).toBe(true);
  });

  it("restricts the file, and the folder it made, to your SID: granted first, then inheritance removed, by icacls without a shell", () => {
    const dir = path.join(tempDir(), "orchid");
    const file = path.join(dir, "dashboard-link");
    const w = windows();
    writePrivateFile(file, "x\n", { platform: "win32", run: w.run, env: {} });
    expect(readFileSync(file, "utf8")).toBe("x\n");
    const [grantDir, inheritDir, grantFile, inheritFile] = w.icacls();
    // The folder first, then the file while it is still empty, so neither is ever readable by others.
    // Granting first: if removing inheritance then fails, you keep access and the folder is removed.
    expect(grantDir).toEqual([dir, "/grant:r", `*${SID}:(OI)(CI)F`]);
    expect(inheritDir).toEqual([dir, "/inheritance:r"]);
    expect(grantFile).toEqual([file, "/grant:r", `*${SID}:F`]);
    expect(inheritFile).toEqual([file, "/inheritance:r"]);
  });

  // #188: the body is written only once the file is yours alone.
  it("writes the body only after the file is restricted", () => {
    const dir = tempDir();
    const seen: string[] = [];
    const w = windows((cmd, args) => {
      if (cmd === "icacls" && args[1] === "/inheritance:r" && path.basename(args[0]!) === "f") seen.push(readFileSync(args[0]!, "utf8"));
      return {};
    });
    writePrivateFile(path.join(dir, "f"), "secret", { platform: "win32", run: w.run, env: {} });
    expect(seen).toEqual([""]);
    expect(readFileSync(path.join(dir, "f"), "utf8")).toBe("secret");
  });

  it("removes the folders it made when restricting them fails, so the next run makes them again", () => {
    for (const failing of ["/grant:r", "/inheritance:r"]) {
      const top = path.join(tempDir(), "orchid");
      const file = path.join(top, "sub", "f");
      const w = windows((cmd, args) => (cmd === "icacls" && args[1] === failing ? { status: 5, stderr: "Access is denied." } : {}));
      expect(() => writePrivateFile(file, "x", { platform: "win32", run: w.run, env: {} }), failing).toThrow(/icacls/);
      expect(existsSync(top), failing).toBe(false);
      const again = windows();
      writePrivateFile(file, "x", { platform: "win32", run: again.run, env: {} });
      expect(again.icacls()[0]![0], failing).toBe(path.dirname(file));
    }
  });

  it("leaves an existing folder's ACL alone", () => {
    const dir = tempDir();
    const w = windows();
    writePrivateFile(path.join(dir, "f"), "x", { platform: "win32", run: w.run, env: {} });
    expect(w.icacls()).toHaveLength(2);
    expect(w.icacls().every(([target]) => target !== dir)).toBe(true);
  });

  // #188: a bare user name is ambiguous without its domain; only the SID names you.
  it("never falls back to %USERNAME% when whoami fails", () => {
    const dir = tempDir();
    const w = windows((cmd) => (cmd === "whoami" ? { status: 1, stdout: "" } : {}));
    expect(() => writePrivateFile(path.join(dir, "f"), "x", { platform: "win32", run: w.run, env: { USERNAME: "me" } })).toThrow(/who you are/);
    expect(w.icacls()).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("surfaces an icacls failure and leaves no file behind", () => {
    const dir = tempDir();
    const file = path.join(dir, "f");
    const w = windows((cmd) => (cmd === "icacls" ? { status: 5, stderr: "Access is denied." } : {}));
    expect(() => writePrivateFile(file, "x", { platform: "win32", run: w.run, env: {} })).toThrow(/icacls.*Access is denied/s);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses when it cannot tell who you are", () => {
    const w = windows((cmd) => (cmd === "whoami" ? { status: 1, stdout: "" } : {}));
    expect(() => writePrivateFile(path.join(tempDir(), "f"), "x", { platform: "win32", run: w.run, env: {} })).toThrow(/who you are/);
  });
});

describe.runIf(posix)("writePrivateFile on Linux and macOS", () => {
  it("writes the file 0600 and makes its folder 0700, even a folder that was there", () => {
    const dir = path.join(tempDir(), "orchid");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    const file = path.join(dir, ".env");
    writePrivateFile(file, "A=1\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("refuses a folder that is a symlink, or not a folder", () => {
    const real = tempDir();
    const link = path.join(tempDir(), "orchid");
    symlinkSync(real, link);
    expect(() => writePrivateFile(path.join(link, "f"), "x")).toThrow(/symlink/);
    expect(readdirSync(real)).toEqual([]);
    const notDir = path.join(tempDir(), "file");
    writeFileSync(notDir, "");
    expect(() => writePrivateFile(path.join(notDir, "f"), "x")).toThrow();
  });

  // #303 review (B3): the sandbox hides a single file by mounting /dev/null over it, and a rename
  // onto the file would detach that mount; the file is rewritten where it is.
  it("rewrites the file in place: same file, no temp file, the new body exactly", () => {
    const dir = tempDir();
    const file = path.join(dir, "f");
    writePrivateFile(file, "A=a-long-first-value\nB=2\n");
    const ino = fileIdentity(file);
    writePrivateFile(file, "A=1\n");
    expect(fileIdentity(file)).toBe(ino);
    expect(readFileSync(file, "utf8")).toBe("A=1\n");
    writePrivateFile(file, "A=a-value-longer-than-before\n");
    expect(readFileSync(file, "utf8")).toBe("A=a-value-longer-than-before\n");
    expect(readdirSync(dir)).toEqual(["f"]);
  });

  it("makes a file that was open to others 0600 before writing it", () => {
    const dir = tempDir();
    const file = path.join(dir, "f");
    writeFileSync(file, "old\n", { mode: 0o644 });
    chmodSync(file, 0o644);
    writePrivateFile(file, "secret\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("secret\n");
  });

  it("refuses a symlink at the file, and never writes through it", () => {
    const dir = tempDir();
    const file = path.join(dir, "f");
    const elsewhere = path.join(tempDir(), "elsewhere");
    writeFileSync(elsewhere, "untouched");
    symlinkSync(elsewhere, file);
    expect(() => writePrivateFile(file, "secret")).toThrow(/symlink/);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched");
  });

  it("refuses a file with a second name (a hard link), and leaves it as it was", () => {
    const dir = tempDir();
    const file = path.join(dir, "f");
    writeFileSync(file, "old\n", { mode: 0o600 });
    const other = path.join(tempDir(), "other");
    linkSync(file, other);
    expect(() => writePrivateFile(file, "secret")).toThrow(/hard link/);
    expect(readFileSync(other, "utf8")).toBe("old\n");
  });

  it("refuses a folder at the file, in plain words", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "f"));
    expect(() => writePrivateFile(path.join(dir, "f"), "secret")).toThrow(/is a folder, not a regular file.*Move it out of the way, then save again/);
  });

  it("refuses a socket at the file, in plain words", async () => {
    const dir = tempDir();
    const file = path.join(dir, "s");
    const server = createServer().listen(file);
    await new Promise((r) => server.once("listening", r));
    try {
      expect(() => writePrivateFile(file, "secret")).toThrow(/socket.*not a regular file/);
      expect(readPrivateFile(file)).toMatchObject({ state: "bad", reason: expect.stringMatching(/socket/) });
    } finally {
      server.close();
    }
  });

  // #303 review (round 3): a named pipe at the path made the write wait forever for a reader.
  it("refuses a named pipe (FIFO) at the file at once, writing and reading", () => {
    const file = path.join(tempDir(), "p");
    execFileSync("mkfifo", [file]);
    expect(() => writePrivateFile(file, "secret")).toThrow(/named pipe|not a regular file/);
    expect(readPrivateFile(file)).toMatchObject({ state: "bad", reason: expect.stringMatching(/named pipe/) });
    expect(() => readEnvFile(file)).toThrow(/named pipe.*orchid setup/);
  });

  it("says how to clear a hard link: find the other name and delete it", () => {
    const file = path.join(tempDir(), "f");
    writeFileSync(file, "old\n", { mode: 0o600 });
    linkSync(file, path.join(tempDir(), "other"));
    expect(() => writePrivateFile(file, "secret")).toThrow(/Find the other name and delete it, then save again/);
  });

  it("says what to do again in the caller's words: a record supervise writes is not saved again", () => {
    const file = path.join(tempDir(), "running-dir");
    symlinkSync(path.join(tempDir(), "elsewhere"), file);
    let message = "";
    try {
      writePrivateFile(file, "{}", { again: "start Orchid again" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/Delete the link, then start Orchid again/);
    expect(message).not.toMatch(/save again/);
  });

  it("with ifAbsent, makes an empty file only when none is there and leaves one that is", () => {
    const dir = tempDir();
    const file = path.join(dir, "f");
    writePrivateFile(file, "", { ifAbsent: true });
    expect(readFileSync(file, "utf8")).toBe("");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, "A=kept\n");
    writePrivateFile(file, "", { ifAbsent: true });
    expect(readFileSync(file, "utf8")).toBe("A=kept\n");
  });

  // #303 review (round 3, N3): "as-is" never chmods a folder that was there.
  it("as-is leaves a folder that was there alone and makes a missing one private", () => {
    const there = tempDir();
    chmodSync(there, 0o755);
    writePrivateFile(path.join(there, "f"), "x", { folder: "as-is" });
    expect(statSync(there).mode & 0o777).toBe(0o755);
    const missing = path.join(tempDir(), "new", "deeper");
    writePrivateFile(path.join(missing, "f"), "x", { folder: "as-is" });
    expect(statSync(missing).mode & 0o777).toBe(0o700);
  });

  it("reads a private file whole, and says none when it is not there", () => {
    const file = path.join(tempDir(), "f");
    expect(readPrivateFile(file)).toEqual({ state: "none" });
    writePrivateFile(file, "A=1\n");
    expect(readPrivateFile(file)).toEqual({ state: "ok", text: "A=1\n" });
    const link = path.join(tempDir(), "l");
    symlinkSync(file, link);
    expect(readPrivateFile(link)).toMatchObject({ state: "bad", reason: expect.stringMatching(/symlink/) });
  });

  // #303 review, round 4 (N3): a file that never reads the same twice is "changing", never a torn mix.
  it("says changing when no two reads agree, and takes the text once two do", () => {
    const file = path.join(tempDir(), "f");
    writePrivateFile(file, "A=1\n");
    let n = 0;
    expect(readPrivateFile(file, { readAll: () => `A=${n++}\n` })).toEqual({ state: "changing", reason: expect.stringContaining(file) });
    const reads = ["A=torn", "A=2\n", "A=2\n"];
    expect(readPrivateFile(file, { readAll: () => reads.shift() ?? "A=2\n" })).toEqual({ state: "ok", text: "A=2\n" });
  });
});

// #303 review: ORCHID_ENV_FILE in a folder of the owner's own (home, a projects folder) must not
// make that folder 0700, and nothing is written beside the file.
describe.runIf(posix)("the secrets file in a folder it shares", () => {
  it("leaves the folder's mode alone and writes nothing beside the file", () => {
    const home = tempDir();
    chmodSync(home, 0o755);
    writeFileSync(path.join(home, "notes.txt"), "mine\n");
    const file = path.join(home, "orchid.env");
    expect(secretsFolderIsOrchids(file, {}, home)).toBe(false);
    writeEnvFile(file, { DISCORD_TOKEN: "x" }, { HOME: home });
    expect(statSync(home).mode & 0o777).toBe(0o755);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toContain("DISCORD_TOKEN=x");
    expect(readdirSync(home).sort()).toEqual(["notes.txt", "orchid.env"]);
  });

  // #303 review (round 3, N3): an extraWrite folder (or any folder of the owner's) holding only the
  // file is not chmodded by the writer, whatever the deny side decides for it.
  it("leaves a folder of the owner's that holds only the file as it is", () => {
    const home = tempDir();
    const owners = path.join(tempDir(), "shared-with-agents");
    mkdirSync(owners);
    chmodSync(owners, 0o755);
    const file = path.join(owners, "orchid.env");
    writeEnvFile(file, { DISCORD_TOKEN: "x" }, { HOME: home }, home);
    writeEnvFile(file, { DISCORD_OWNER_ID: "1" }, { HOME: home }, home);
    expect(statSync(owners).mode & 0o777).toBe(0o755);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("makes Orchid's own folder private, even one that was there", () => {
    const home = tempDir();
    const dir = path.join(home, ".config", "orchid");
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    writeEnvFile(path.join(dir, ".env"), { DISCORD_TOKEN: "x" }, { HOME: home }, home);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("still makes a folder of the file's own private", () => {
    const home = tempDir();
    const file = path.join(tempDir(), "secrets", "orchid.env");
    expect(secretsFolderIsOrchids(file, {}, home)).toBe(true);
    writeEnvFile(file, { DISCORD_TOKEN: "x" }, {});
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });
});
