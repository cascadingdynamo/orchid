import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/app.js";
import { initProject } from "../../src/init.js";
import { openLedgerDb } from "../../src/ledger/open.js";
import { projectPaths } from "../../src/ledger/project.js";
import { migrate, SCHEMA_VERSION, schemaVersionOf } from "../../src/ledger/schema.js";
import { tempRepo } from "../helpers.js";

const SRC = path.join(__dirname, "..", "..", "src");
const text = (f: string) => readFileSync(path.join(SRC, f), "utf8");

/**
 * Doctor, status --no-reconcile and release previews must open an existing ledger through
 * Ledger.openReadOnly. Opening it for writes could migrate it during a check (#332, #422).
 */
const DIAGNOSTICS = ["setup/doctor.ts", "skills/last-loaded.ts"];

describe("diagnostics never write the ledger (#332)", () => {
  it("doctor and status --no-reconcile use the read-only ledger opener", () => {
    for (const f of DIAGNOSTICS) {
      const source = text(f);
      expect(source, f).not.toMatch(/new Ledger\(|new Project\(|openLedgerDb\(|new Database\(/);
      expect(source, f).toMatch(/Ledger\.openReadOnly\(/);
    }
    // The doctor's command reads the last session's list through lastLoaded, never a project open.
    const setup = text("cli/setup.ts");
    const doctor = setup.slice(setup.indexOf('.command("doctor")'));
    expect(doctor).not.toMatch(/\bopen\(\)|ctx\.open\(|new Project\(/);
    // Status and release previews share the existing-ledger opener.
    const app = text("cli/app.ts");
    expect(app).toMatch(/const openReadOnly = \(\) => \{\s*if \(!project && existsSync\([^)]*\)\.db\)\) project = new Project\([^;]*readOnly: true \}\);/);
    expect(app).toMatch(/if \(!opts\.reconcile\) openReadOnly\(\);\s*const p = open\(\);/);
  });

  it.each([
    { args: ["status", "--no-reconcile"] },
    { args: ["release", "next", "--version", "0.1.0"] },
    { args: ["release", "--dry-run", "--version", "0.1.0"] },
  ])("$args leaves an older ledger as it is: no migration, no backup", async ({ args }) => {
    const repo = tempRepo();
    initProject({ root: repo, template: "default" });
    const file = projectPaths(repo, {}).db;
    const old = openLedgerDb(file);
    migrate(old, SCHEMA_VERSION - 1);
    old.close();
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { cwd: repo, env: {}, out: (t) => out.push(t), err: (t) => err.push(t) });
    expect(code, err.join("\n")).toBe(0);
    const after = openLedgerDb(file);
    expect(schemaVersionOf(after)).toBe(SCHEMA_VERSION - 1);
    after.close();
    expect(existsSync(path.join(path.dirname(file), "backups"))).toBe(false);
  });
});
