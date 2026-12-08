import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, loadConfig } from "../src/config.js";
import { tempDir } from "./helpers.js";

function load(raw: unknown) {
  const root = tempDir();
  writeFileSync(path.join(root, "orchid.config.json"), JSON.stringify(raw));
  return () => loadConfig(root);
}

describe("apiBudget (#142)", () => {
  it("defaults to a monthly budget of 0 and no account budget", () => {
    expect(DEFAULT_CONFIG.apiBudget).toEqual({ monthlyUsd: 0 });
    expect(load({})().apiBudget).toEqual({ monthlyUsd: 0 });
  });

  it("loads a project budget and an account budget", () => {
    expect(load({ apiBudget: { monthlyUsd: 50 } })().apiBudget).toEqual({ monthlyUsd: 50 });
    expect(load({ apiBudget: { monthlyUsd: 25.5, accountMonthlyUsd: 100 } })().apiBudget).toEqual({ monthlyUsd: 25.5, accountMonthlyUsd: 100 });
  });

  it("refuses negative or non-numbers", () => {
    expect(load({ apiBudget: { monthlyUsd: -1 } })).toThrow(/apiBudget.monthlyUsd must be a number of 0 or more/);
    expect(load({ apiBudget: { monthlyUsd: "10" } })).toThrow(/apiBudget.monthlyUsd/);
    expect(load({ apiBudget: { monthlyUsd: 10, accountMonthlyUsd: -5 } })).toThrow(/apiBudget.accountMonthlyUsd must be a number of 0 or more/);
  });
});
