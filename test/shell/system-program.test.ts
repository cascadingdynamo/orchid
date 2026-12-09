import { describe, expect, it } from "vitest";
import { windowsProgram } from "../../src/shell/system-program.js";

// #237: Windows looks for a bare program name in the working folder before PATH.
describe("Windows' own programs by absolute path", () => {
  it("is in Orchid's own %SystemRoot%", () => {
    expect(windowsProgram("System32\\whoami.exe", "win32", { SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\whoami.exe");
    expect(windowsProgram("explorer.exe", "win32", { SystemRoot: "D:\\Win" })).toBe("D:\\Win\\explorer.exe");
  });

  it("falls back to C:\\Windows when %SystemRoot% is unset, relative or not a drive path", () => {
    for (const SystemRoot of [undefined, "Windows", "\\\\server\\share", ".\\x"]) expect(windowsProgram("System32\\icacls.exe", "win32", { SystemRoot }), String(SystemRoot)).toBe("C:\\Windows\\System32\\icacls.exe");
  });
});
