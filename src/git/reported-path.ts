import path from "node:path";

/**
 * A path git printed (`rev-parse --show-toplevel`, `--absolute-git-dir`, `--git-common-dir`), in
 * the spelling of the paths Orchid builds (#317 class 4). Git for Windows prints `C:/Users/...`
 * with forward slashes, while Orchid joins with path.join (`C:\Users\...`), so a comparison or a
 * `.includes()` between the two failed only on Windows. The one place that turns one into the other;
 * on POSIX it only drops `.` and doubled separators. Empty stays empty (no repository).
 * `api` is for tests that pin Windows' behaviour on any host (path.win32).
 */
export function fromGit(p: string, api: Pick<typeof path, "normalize"> = path): string {
  return p ? api.normalize(p) : p;
}
