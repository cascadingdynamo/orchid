import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { targetsDashboard } from "../../src/hooks/handlers.js";
import { Project, projectPaths } from "../../src/ledger/project.js";
import { FakeSessionProbe, tempRepo } from "../helpers.js";

async function preToolUse(cwd: string, tool_name: string, tool_input: Record<string, unknown>) {
  const out: string[] = [];
  await runCli(["hook", "pre-tool-use"], { cwd, env: { ORCHID_ROLE: "worker" }, out: (t) => out.push(t), err: () => {}, stdin: async () => JSON.stringify({ cwd, session_id: "s1", tool_name, tool_input }) });
  return out.join("\n");
}
const decision = (out: string) => (out ? JSON.parse(out).hookSpecificOutput?.permissionDecision : undefined);
const reason = (out: string): string => (out ? JSON.parse(out).hookSpecificOutput?.permissionDecisionReason ?? "" : "");

describe("dashboard hook guard", () => {
  it("matches the dashboard's port on every loopback name, and nothing else", () => {
    for (const t of ["curl -X POST http://127.0.0.1:7420/api/action", "wget localhost:7420", "curl 'http://[::1]:7420/'", "http://LOCALHOST:7420/api/view", "curl 0.0.0.0:7420", "curl 127.1:7420"]) {
      expect(targetsDashboard(t, [7420]), t).toBe(true);
    }
    for (const t of ["curl http://127.0.0.1:3000/", "npm test", "curl https://example.com:7420/", "echo 127.0.0.1"]) {
      expect(targetsDashboard(t, [7420]), t).toBe(false);
    }
    expect(targetsDashboard("curl localhost:9001", [7420, 9001])).toBe(true);
  });

  it("catches the other spellings of loopback: decimal, hex, octal, mapped IPv6, localhost names, [::] and 0", () => {
    for (const t of [
      "curl http://2130706433:7420/",
      "curl http://0x7f000001:7420/",
      "curl http://0177.0.0.1:7420/",
      "curl 'http://[::ffff:7f00:1]:7420/'",
      "curl 'http://[::ffff:127.0.0.1]:7420/'",
      "curl http://localhost.:7420/",
      "curl http://app.localhost:7420/",
      "curl 'http://[::]:7420/'",
      "curl 0:7420",
      // The address and the port apart, joined at run time.
      `node -e "const h='127.0.0.1', p=7420; fetch('http://'+h+':'+p)"`,
      `python3 -c "import urllib.request as u; u.urlopen('http://%s:%d' % ('localhost', 7420))"`,
    ]) {
      expect(targetsDashboard(t, [7420]), t).toBe(true);
    }
    for (const t of ["exit 127 && echo 7420", "node -e 'const a=[]; a.push(7420)'", "curl http://127.0.0.1:17420/", "curl http://10.0.0.1:7420/"]) {
      expect(targetsDashboard(t, [7420]), t).toBe(false);
    }
  });

  it("denies Bash and WebFetch aimed at the dashboard, including the port it recorded", async () => {
    const repo = tempRepo();
    const project = new Project(projectPaths(repo, {}), new FakeSessionProbe());
    project.ledger.setSetting("dashboard.port", "9123");
    project.close();
    const web = await preToolUse(repo, "WebFetch", { url: "http://127.0.0.1:7420/", prompt: "x" });
    expect(decision(web)).toBe("deny");
    expect(reason(web)).toContain("dashboard");
    const bash = await preToolUse(repo, "Bash", { command: `node -e "fetch('http://localhost:9123/api/action',{method:'POST'})"` });
    expect(decision(bash)).toBe("deny");
    expect(reason(bash)).toContain("dashboard");
    expect(decision(await preToolUse(repo, "WebFetch", { url: "https://example.com/", prompt: "x" }))).not.toBe("deny");
  });
});
