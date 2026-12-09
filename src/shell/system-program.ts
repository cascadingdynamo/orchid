import path from "node:path";

/**
 * Windows' own programs (whoami, icacls, explorer) by their absolute path in the Windows folder,
 * never by bare name. Windows looks for a bare name in the working folder before PATH, and PATH
 * itself can hold folders anyone writes (#237), so a planted `whoami.exe` could answer for the
 * real one. The Windows folder is read from Orchid's own %SystemRoot% (an agent's command
 * environment is never consulted), and only when it is an absolute path; else C:\Windows.
 * Elsewhere the name is returned as given.
 *
 * `rel` is relative to the Windows folder: `System32\\whoami.exe`, or `explorer.exe`, which sits
 * in the Windows folder itself.
 */
export function windowsProgram(rel: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform !== "win32") return path.win32.basename(rel).replace(/\.exe$/i, "");
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir;
  return path.win32.join(root && path.win32.isAbsolute(root) && /^[A-Za-z]:\\/.test(root) ? root : "C:\\Windows", rel);
}
