import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { identityFindings, identityGate, imageSize, previewPage } from "../../src/identity/identity.js";
import { postImage } from "../../src/ledger/images.js";
import { buildCatalog, formatCatalog } from "../../src/reuse/catalog.js";
import { justify } from "../../src/reuse/guard.js";
import { dropObject, git, tempRepo, testProject } from "../helpers.js";

/** A 1×1 PNG, then patched to the given size in its header. */
function png(width: number, height: number): Buffer {
  const b = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b50000000049454e44ae426082", "hex");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function write(repo: string, file: string, data: string | Buffer) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), data);
}

const svg = (w: number) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${w}"><path d="M0 0h1"/></svg>`;

function setup(identity: Partial<OrchidConfig["identity"]> = {}) {
  const repo = tempRepo();
  write(repo, "src/assets/icons/play.svg", svg(24));
  write(repo, "src/assets/hero.png", png(1200, 630));
  write(repo, "src/styles/tokens.css", ":root {\n  --brand-teal: #0aa;\n}\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "chore: assets");
  const p = testProject(repo);
  const config: OrchidConfig = {
    ...DEFAULT_CONFIG,
    reuse: { ...DEFAULT_CONFIG.reuse, catalog: ["src/**"], protected: ["src/assets/", "src/styles/"] },
    identity: { ...DEFAULT_CONFIG.identity, ...identity },
  };
  git(repo, "checkout", "-q", "-b", "feat/ui");
  return { repo, p, config };
}

describe("the asset catalog", () => {
  it("reads sizes from PNG, GIF and SVG headers", () => {
    const { repo } = setup();
    expect(imageSize(path.join(repo, "src/assets/hero.png"))).toEqual({ width: 1200, height: 630 });
    expect(imageSize(path.join(repo, "src/assets/icons/play.svg"))).toEqual({ width: 24, height: 24 });
    write(repo, "x.gif", Buffer.from("474946383961100020000000", "hex"));
    expect(imageSize(path.join(repo, "x.gif"))).toEqual({ width: 16, height: 32 });
  });

  it("lists icons and images with their sizes, and previews them", () => {
    const { repo, config } = setup();
    const catalog = buildCatalog(repo, config.reuse);
    expect(catalog.entries).toContainEqual(expect.objectContaining({ name: "play", kind: "icon", file: "src/assets/icons/play.svg", doc: "24×24 svg" }));
    expect(catalog.entries).toContainEqual(expect.objectContaining({ name: "hero", kind: "image", file: "src/assets/hero.png", doc: "1200×630 png" }));
    expect(catalog.entries).toContainEqual(expect.objectContaining({ name: "--brand-teal", kind: "token" }));
    expect(formatCatalog(catalog, { max: 50 })).toContain("Images:\n- hero (src/assets/hero.png:1): 1200×630 png");
    const page = previewPage(repo, catalog);
    expect(page).toContain(`<img src="${path.join(repo, "src/assets/icons/play.svg")}"`);
    expect(page).toContain("<h2>Icons (1)</h2>");
    expect(page).toContain("<h2>Images (1)</h2>");
  });
});

describe("search before create, for assets and tokens", () => {
  it("finds new images, icons and tokens in protected areas until a note is recorded", () => {
    const { repo, p, config } = setup();
    write(repo, "src/assets/icons/pause.svg", svg(24));
    write(repo, "src/assets/banner.png", png(10, 10));
    writeFileSync(path.join(repo, "src/styles/tokens.css"), ":root {\n  --brand-teal: #0aa;\n  --brand-pink: #f0a;\n}\n");
    write(repo, "docs/notes.md", "not protected\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "feat: pause button");
    const f = identityFindings(p.ledger, config, repo, "main");
    expect(f.newFiles.sort()).toEqual(["src/assets/banner.png", "src/assets/icons/pause.svg"]);
    expect(f.newTokens).toEqual(["src/styles/tokens.css#--brand-pink"]);
    expect(f.ui).toBe(true);

    justify(p.ledger, config, p.paths, path.join(repo, "src/assets/icons/pause.svg"), ["play"], "play is a triangle; pause is two bars", "agent");
    justify(p.ledger, config, p.paths, "src/styles/tokens.css#--brand-pink", ["--brand-teal"], "the new accent from the brand guide", "agent");
    const after = identityFindings(p.ledger, config, repo, "main");
    expect(after.newFiles).toEqual(["src/assets/banner.png"]);
    expect(after.newTokens).toEqual([]);
  });
});

describe("the identity gate", () => {
  function uiTask(identity: Partial<OrchidConfig["identity"]> = {}) {
    const t = setup(identity);
    write(t.repo, "src/Button.tsx", "export const Button = () => null;\n");
    git(t.repo, "add", ".");
    git(t.repo, "commit", "-q", "-m", "feat: button");
    const task = t.p.ledger.addTask({ id: "T1", title: "button" });
    const commit = git(t.repo, "rev-parse", "HEAD");
    return { ...t, task, commit };
  }

  it("fails closed when git can't list what the branch changed (#293)", () => {
    const t = uiTask();
    // main's tree is gone: the branch point is found, but the list of changed files is not.
    dropObject(t.repo, "main^{tree}");
    expect(identityFindings(t.p.ledger, t.config, t.repo, "main")).toMatchObject({ newFiles: [], newTokens: [], problem: expect.stringMatching(/^git could not list the files this branch changes since [0-9a-f]{7}$/) });
    expect(identityGate(t.p.ledger, t.config, t.task, t.repo, t.commit, false)?.reason).toMatch(/^Orchid can't check T1's new assets and tokens: git could not list the files this branch changes since [0-9a-f]{7}\./);
  });

  it("asks strict UI tasks for before and after screenshots, and leaves other tasks alone", () => {
    const t = uiTask();
    expect(identityGate(t.p.ledger, t.config, t.task, t.repo, t.commit, false)).toBeUndefined();
    const r = identityGate(t.p.ledger, t.config, t.task, t.repo, t.commit, true);
    expect(r?.gate).toBe("identity");
    expect(r?.reason).toMatch(/T1 changes the UI and is strict, so it needs before and after screenshot/);
    write(t.repo, "shot-before.png", png(4, 4));
    write(t.repo, "shot-after.png", png(4, 4));
    postImage(t.p.ledger, t.p.paths.dir, [t.repo], path.join(t.repo, "shot-before.png"), { task: "T1", caption: "Before: the old button" });
    expect(identityGate(t.p.ledger, t.config, t.task, t.repo, t.commit, true)?.reason).toMatch(/needs after screenshot/);
    postImage(t.p.ledger, t.p.paths.dir, [t.repo], path.join(t.repo, "shot-after.png"), { task: "T1", caption: "after: the new one" });
    expect(identityGate(t.p.ledger, t.config, t.task, t.repo, t.commit, true)).toBeUndefined();
    expect(identityGate(t.p.ledger, { ...t.config, identity: { ...t.config.identity, screenshots: "off" } }, t.task, t.repo, t.commit, true)).toBeUndefined();
  });

  it("wants the project's own look tests as evidence for UI work", () => {
    const t = uiTask({ lookTests: ["npm run test:look"], screenshots: "off" });
    expect(identityGate(t.p.ledger, t.config, t.task, t.repo, t.commit, false)?.reason).toMatch(/needs a passing look test .*orchid run look --task T1 -- npm run test:look/);
    const run = t.p.ledger.startRun({ task_id: "T1", kind: "look", command: "npm run test:look", cwd: t.repo, commit_sha: t.commit, clean: true });
    t.p.ledger.finishRun(run.id, 0, 100);
    expect(identityGate(t.p.ledger, t.config, t.task, t.repo, t.commit, false)).toBeUndefined();
  });

  it("is a warning by default when enforcement is block", async () => {
    const { gateMode } = await import("../../src/config.js");
    expect(gateMode({ enforcement: "block", gates: {} }, "identity")).toBe("warn");
  });
});
