import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitRunsPrograms } from "../../src/supervisor/restricted.js";
import { tempRepo } from "../helpers.js";

/** Restricted mode asks git which program-valued keys a place's config sets, never a parser of its own (#317, class 1). */
describe("what git in a place would run (restricted mode)", () => {
  const withConfig = (extra: string) => {
    const repo = tempRepo();
    const cfg = path.join(repo, ".git", "config");
    writeFileSync(cfg, readFileSync(cfg, "utf8") + extra);
    return repo;
  };

  it("finds nothing in a plain repository", () => {
    expect(gitRunsPrograms(tempRepo())).toEqual([]);
  });

  it("reads config as git does: a key on the header's line, a bare key, any case, a subsection", () => {
    expect(gitRunsPrograms(withConfig("[core] fsmonitor = /x\n"))).toContain("core.fsmonitor");
    expect(gitRunsPrograms(withConfig("[core]\n\tfsMonitor\n"))).toContain("core.fsmonitor");
    expect(gitRunsPrograms(withConfig('[filter "lfs x"]\n\tclean = /x\n'))).toContain("filter.lfs x.clean");
    expect(gitRunsPrograms(withConfig('[diff.x]\n\ttextconv = /x\n'))).toContain("diff.x.textconv");
    expect(gitRunsPrograms(withConfig("[core]\n\tpager = \\\n/x\n"))).toContain("core.pager");
  });

  it("finds a key whose subsection holds a CR: git lists it as written (#317, class 5)", () => {
    expect(gitRunsPrograms(withConfig('[includeIf "gitdir:/a\rb/"]\n\tpath = /x\n'))).toContain("includeif.gitdir:/a\rb/.path");
    expect(gitRunsPrograms(withConfig('[credential "h\rx"]\n\thelper = /x\n'))).toContain("credential.h\rx.helper");
    expect(gitRunsPrograms(withConfig('[filter "a\rb"]\n\tclean = /x\n'))).toContain("filter.a\rb.clean");
    expect(gitRunsPrograms(withConfig('[alias]\n\tx = !true\n'))).toContain("alias.x");
  });

  it("names an include, never follows it", () => {
    expect(gitRunsPrograms(withConfig("[include]\n\tpath = /nonexistent/x\n"))).toContain("include.path");
  });

  it("reports config git cannot read as something it cannot tell", () => {
    expect(gitRunsPrograms(withConfig("[core\n"))).not.toEqual([]);
  });
});
