import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writePrivateFile, type CommandResult } from "../../src/setup/env.js";
import { tempDir } from "../helpers.js";

const posix = process.platform !== "win32";
const SID = "S-1-5-21-1004336348-1177238915-682003330-1001";

/** A fake runner for whoami and icacls: records each call, answers as Windows would. */
function windows(answer: (cmd: string, args: string[]) => Partial<CommandResult> = () => ({})) {
  const calls: [string, string[]][] = [];
  const run = (cmd: string, args: string[]): CommandResult => {
    calls.push([cmd, args]);
    const base = cmd === "whoami" ? { status: 0, stdout: `"desktop-1\\\\me","${SID}"\r\n`, stderr: "" } : { status: 0, stdout: "processed 1 files", stderr: "" };
    return { ...base, ...answer(cmd, args) };
  };
  return { calls, run, icacls: () => calls.filter(([c]) => c === "icacls").map(([, a]) => a) };
}

describe("writePrivateFile on Windows: an ACL for you alone", () => {
  it("restricts the file, and the folder it made, to your SID: granted first, then inheritance removed, by icacls without a shell", () => {
    const dir = path.join(tempDir(), "orchid");
    const file = path.join(dir, "dashboard-link");
    const w = windows();
    writePrivateFile(file, "x\n", { platform: "win32", run: w.run, env: {} });
    expect(readFileSync(file, "utf8")).toBe("x\n");
    const [grantDir, inheritDir, grantTmp, inheritTmp] = w.icacls();
    // The folder first, then the file before it takes its name, so neither is ever readable by others.
    // Granting first: if removing inheritance then fails, you keep access and the folder is removed.
    expect(grantDir).toEqual([dir, "/grant:r", `*${SID}:(OI)(CI)F`]);
    expect(inheritDir).toEqual([dir, "/inheritance:r"]);
    expect(path.dirname(grantTmp![0]!)).toBe(dir);
    expect(grantTmp![0]).not.toBe(file);
    expect(grantTmp!.slice(1)).toEqual(["/grant:r", `*${SID}:F`]);
    expect(inheritTmp).toEqual([grantTmp![0], "/inheritance:r"]);
  });

  // #188: the body is written only once the file is yours alone.
  it("writes the body only after the file is restricted", () => {
    const dir = tempDir();
    const seen: string[] = [];
    const w = windows((cmd, args) => {
      if (cmd === "icacls" && args[1] === "/inheritance:r" && args[0]!.endsWith(".tmp")) seen.push(readFileSync(args[0]!, "utf8"));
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

  it("never writes through a link planted at a temp name: the name is random and opened exclusively", () => {
    const dir = tempDir();
    const file = path.join(dir, "f");
    const victim = path.join(tempDir(), "victim");
    // The old, guessable temp name.
    symlinkSync(victim, `${file}.${process.pid}.tmp`);
    writePrivateFile(file, "secret");
    expect(existsSync(victim)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("secret");
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp") && !lstatSync(path.join(dir, n)).isSymbolicLink())).toEqual([]);
  });

  it("replaces a symlink at the target itself rather than writing through it", () => {
    const dir = tempDir();
    const file = path.join(dir, "f");
    const elsewhere = path.join(tempDir(), "elsewhere");
    writeFileSync(elsewhere, "untouched");
    symlinkSync(elsewhere, file);
    writePrivateFile(file, "secret");
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched");
  });
});
