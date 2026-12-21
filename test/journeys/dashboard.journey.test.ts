import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { dashboardLinkFile } from "../../src/dashboard-link.js";
import { onCleanup, tempDir } from "../helpers.js";
import { budget } from "../time-budget.js";
import { capturesRoot, journeyEnv, journeyProject, noUpdateCheck, orchid, SIZES, startJourney, WAIT } from "./driver.js";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe.each(SIZES)("watch-only dashboard at $cols x $rows", (size) => {
  it("finds the one-run page and replaces its private link from another terminal (#558)", async () => {
    const dir = tempDir();
    const env = journeyEnv(dir);
    noUpdateCheck(env);
    const project = journeyProject(dir, env);
    orchid(project, env, "init");
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const captures = path.join(capturesRoot(), `dashboard-${size.cols}x${size.rows}`);
    const argv = ["supervise", "--no-discord", "--watch-only", "--dashboard", String(port)];
    const j = startJourney({ argv, cwd: project, env, ...size, captures, dir }, onCleanup);
    await j.expectScreen(new RegExp(`Dashboard on http://127\\.0\\.0\\.1:${port}`), "the watch-only dashboard opens", { ms: WAIT.start, inTranscript: true });
    await j.capture("watching");
    const response = await fetch(url);
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain("Watching only.");
    const status = orchid(project, env, "dashboard");
    expect(status).toContain(`Dashboard running at ${url}`);
    expect(status).toContain("Saved setting — Off");
    const file = dashboardLinkFile(env);
    const before = readFileSync(file, "utf8");
    const renewed = orchid(project, env, "dashboard", "--link");
    expect(renewed).toContain("orchid dashboard --open");
    expect(readFileSync(file, "utf8") !== before, "the private link changed").toBe(true);
    expect(j.transcript() + status + renewed + page).not.toMatch(/\?t=|app menu/);
    writeFileSync(path.join(captures, "second-terminal.txt"), status + renewed);

    expect((await j.stop())?.exitCode, j.transcript()).toBe(0);
    await j.captureTranscript();
    expect(orchid(project, env, "dashboard")).toContain("Orchid is not running.");
  }, budget(80_000, "starts watch-only supervise in a terminal, visits it and runs the dashboard commands in separate processes"));
});
