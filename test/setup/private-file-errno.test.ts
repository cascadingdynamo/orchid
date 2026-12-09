import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../helpers.js";

const inject = { code: undefined as string | undefined };
const openFile = (() => {
  throw Object.assign(new Error(`${inject.code}: injected`), { code: inject.code });
}) as never;

const { readPrivateFile, readFailure, TransientReadError } = await import("../../src/setup/private-file.js");
const { readEnvFile } = await import("../../src/setup/env.js");
const { SetupProblem } = await import("../../src/setup/setup-problem.js");

// On a regular file only no permission lasts. An errno that names another kind of thing (ELOOP,
// EISDIR, ENXIO, EOPNOTSUPP) is judged by what lstat finds at the path instead
// (test/setup/private-file-kind.test.ts, #317 class 4); on a regular file it means the path changed
// meanwhile, which passes.
const LASTING = ["EACCES", "EPERM"];
const TRANSIENT = ["EMFILE", "ENFILE", "EIO", "EAGAIN", "EINTR", "EBUSY", "ENOMEM", "EWHATEVER", "ELOOP", "EISDIR", "ENXIO", "EOPNOTSUPP"];

describe("a read that fails: lasting cause or transient", () => {
  it.each(TRANSIENT)("%s on open throws a plain Error, never a SetupProblem", (code) => {
    const file = path.join(tempDir(), "f");
    writeFileSync(file, "A=1\n");
    inject.code = code;
    try {
      expect(() => readPrivateFile(file, { openFile })).toThrow(TransientReadError);
    } finally {
      inject.code = undefined;
    }
  });

  it.each(LASTING)("%s on open is bad", (code) => {
    const file = path.join(tempDir(), "f");
    writeFileSync(file, "A=1\n");
    inject.code = code;
    try {
      expect(readPrivateFile(file, { openFile })).toMatchObject({ state: "bad" });
    } finally {
      inject.code = undefined;
    }
  });

  it("ENOTDIR and ENOENT on open are none", () => {
    const file = path.join(tempDir(), "f");
    for (const code of ["ENOTDIR", "ENOENT"]) {
      inject.code = code;
      try {
        expect(readPrivateFile(file, { openFile })).toEqual({ state: "none" });
      } finally {
        inject.code = undefined;
      }
    }
  });

  it.each(TRANSIENT)("%s while reading the open file throws a plain Error", (code) => {
    const file = path.join(tempDir(), "f");
    writeFileSync(file, "A=1\n");
    const readAll = () => {
      throw Object.assign(new Error("injected"), { code });
    };
    expect(() => readPrivateFile(file, { readAll })).toThrow(TransientReadError);
  });

  it("a lasting cause is still a SetupProblem through readEnvFile (a folder in the way)", () => {
    expect(() => readEnvFile(tempDir())).toThrow(SetupProblem);
  });

  it("the one classifier answers the same for every caller", () => {
    const f = path.join(tempDir(), "f");
    writeFileSync(f, "A=1\n");
    expect(readFailure(f, Object.assign(new Error("x"), { code: "EACCES" }))).toMatchObject({ state: "bad" });
    expect(() => readFailure(f, new Error("no code"))).toThrow(TransientReadError);
  });
});
