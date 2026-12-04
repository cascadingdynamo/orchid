import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { DEFAULT_REUSE, buildCatalog, similar, words } from "../../src/reuse/catalog.js";
import { git, tempDir, tempRepo } from "../helpers.js";
import { JobQueue } from "../../src/jobs/queue.js";
import { Ledger } from "../../src/ledger/ledger.js";

async function orchid(cwd: string, argv: string[], env: NodeJS.ProcessEnv = {}, stdin?: unknown) {
  const out: string[] = [];
  const err: string[] = [];
  const jobs = new JobQueue(path.join(tempDir(), "jobs.db"));
  const code = await runCli(argv, {
    cwd,
    env: { PATH: process.env.PATH, ...env },
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    jobs,
    stdin: async () => (stdin === undefined ? "" : JSON.stringify(stdin)),
  });
  jobs.close();
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function write(root: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

function uiRepo(config: Record<string, unknown> = {}) {
  const repo = tempRepo();
  write(repo, "src/ui/look/icons.tsx", "/** Shared icons. */\nexport function CloseIcon({ size }: { size: number }) { return <svg width={size} />; }\nexport const UserAvatarIcon = () => <svg />;\n");
  write(repo, "src/ui/kit/Button.tsx", "/** The one button. */\nexport function Button() { return <button />; }\nexport interface ButtonProps { tone: string }\n");
  write(repo, "src/ui/look/tokens.css", ":root {\n  --k-space-1: 4px; /* smallest gap */\n  --k-accent: #36f;\n}\n");
  write(repo, "src/util/format.ts", "export const MAX_ITEMS = 9;\nexport function formatDate(d: Date) { return d.toISOString(); }\n");
  write(repo, "src/util/format.test.ts", "export function notInCatalog() {}\n");
  write(repo, "orchid.config.json", JSON.stringify({ reuse: { protected: ["src/ui/kit/", "src/ui/look/"] }, ...config }));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "ui");
  return repo;
}

describe("the reuse catalog", () => {
  it("lists exported components, icons, tokens, constants and utilities, but not tests", () => {
    const repo = uiRepo();
    const c = buildCatalog(repo, DEFAULT_REUSE);
    const by = (n: string) => c.entries.find((e) => e.name === n);
    expect(by("CloseIcon")).toMatchObject({ kind: "icon", file: "src/ui/look/icons.tsx", line: 2 });
    expect(by("Button")).toMatchObject({ kind: "component", doc: "The one button." });
    expect(by("ButtonProps")).toMatchObject({ kind: "type" });
    expect(by("--k-space-1")).toMatchObject({ kind: "token", doc: "smallest gap" });
    expect(by("MAX_ITEMS")).toMatchObject({ kind: "constant" });
    expect(by("formatDate")).toMatchObject({ kind: "function" });
    expect(by("notInCatalog")).toBeUndefined();
    expect(words("UserAvatarIcon.tsx")).toEqual(["user", "avatar", "icon"]);
    expect(similar(c, "AvatarIcon.tsx").map((e) => e.name)[0]).toBe("UserAvatarIcon");
  });

  it("shows a stream its own area first, or what matches a query", async () => {
    const repo = uiRepo();
    await orchid(repo, ["stream", "open", "util", "--owns", "src/util/**"]);
    const out = (await orchid(repo, ["catalog", "--stream", "util"])).out;
    expect(out.indexOf("formatDate")).toBeGreaterThan(-1);
    expect(out).toContain("Components:\n- Button (src/ui/kit/Button.tsx:2): The one button.");
    expect((await orchid(repo, ["catalog", "--query", "close icon"])).out).toContain("CloseIcon");
  });
});

describe("search before create", () => {
  const writePayload = (repo: string, file: string) => ({ cwd: repo, session_id: "s", agent_id: "sub-1", tool_name: "Write", tool_input: { file_path: path.join(repo, file), content: "x" } });

  it("in warn mode lets a new shared file through with suggestions, and logs it", async () => {
    const repo = uiRepo();
    const r = await orchid(repo, ["hook", "pre-tool-use"], {}, writePayload(repo, "src/ui/look/CrossIcon.tsx"));
    const ctx = JSON.parse(r.out).hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain("src/ui/look/CrossIcon.tsx would be a new file in a shared area (src/ui/look/)");
    expect(ctx).toContain("CloseIcon (icon, src/ui/look/icons.tsx:2)");
    // Editing an existing file, or a new file outside the protected folders, is not checked.
    expect((await orchid(repo, ["hook", "pre-tool-use"], {}, writePayload(repo, "src/ui/look/icons.tsx"))).out).toBe("");
    expect((await orchid(repo, ["hook", "pre-tool-use"], {}, writePayload(repo, "src/app/Page.tsx"))).out).toBe("");
    const l = new Ledger(path.join(repo, ".orchid", "orchid.db"));
    expect(l.listEvents({ kind: "gate.would_block" })[0]!.payload).toMatchObject({ rule: "search_before_create", file: "src/ui/look/CrossIcon.tsx" });
    l.close();
  });

  it("in block mode refuses until the agent names what it checked", async () => {
    const repo = uiRepo({ gates: { reuse: "block" } });
    const deny = await orchid(repo, ["hook", "pre-tool-use"], {}, writePayload(repo, "src/ui/kit/IconButton.tsx"));
    expect(JSON.parse(deny.out).hookSpecificOutput.permissionDecision).toBe("deny");
    expect((await orchid(repo, ["reuse", "justify", "src/ui/kit/IconButton.tsx", "--checked", "Nope", "--reason", "x"])).err).toContain("None of Nope is in the catalog");
    const ok = await orchid(repo, ["reuse", "justify", "src/ui/kit/IconButton.tsx", "--checked", "Button,CloseIcon", "--reason", "A square icon-only button; Button has no icon slot"]);
    expect(ok.out).toBe("src/ui/kit/IconButton.tsx: noted. You may create it now.");
    expect((await orchid(repo, ["hook", "pre-tool-use"], {}, writePayload(repo, "src/ui/kit/IconButton.tsx"))).out).toBe("");
  });
});

describe("orchid init and the language server", () => {
  it("enables the TypeScript LSP plugin for a node project, unless told not to", async () => {
    const a = tempRepo();
    const r = await orchid(a, ["init", "--template", "node"]);
    expect(r.out).toContain("Enabled the typescript-lsp@claude-plugins-official plugin");
    expect(JSON.parse(readFileSync(path.join(a, ".claude", "settings.json"), "utf8")).enabledPlugins).toEqual({ "typescript-lsp@claude-plugins-official": true, "orchid@orchid": true });
    const b = tempRepo();
    await orchid(b, ["init", "--template", "node", "--no-lsp"]);
    expect(JSON.parse(readFileSync(path.join(b, ".claude", "settings.json"), "utf8")).enabledPlugins).toEqual({ "orchid@orchid": true });
  });
});
