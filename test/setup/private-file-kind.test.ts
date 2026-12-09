import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFailure, readPrivateFile, TransientReadError, writePrivateFile } from "../../src/setup/private-file.js";
import { tempDir } from "../helpers.js";

/**
 * #317 class 4 (behaviour that depends on the host): the errno a failed open gives differs by OS.
 * Opening a socket with O_NONBLOCK is ENXIO on Linux and EOPNOTSUPP on macOS, so a failed open is
 * classified by what lstat finds at the path, never by the errno alone. Each errno is injected on
 * each kind of thing at the path, and the plain words must name the thing, whatever the errno.
 */
const posix = process.platform !== "win32";
const ERRNOS = ["EOPNOTSUPP", "ENXIO", "EISDIR"];

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

const failWith = (code: string) =>
  (() => {
    throw Object.assign(new Error(`${code}: injected`), { code });
  }) as never;

type Kind = { name: string; make: (file: string) => void | Promise<void>; read: RegExp | "none" | "transient"; write?: RegExp | "raw" };

const KINDS: Kind[] = [
  { name: "a regular file", make: (f) => writeFileSync(f, "A=1\n"), read: "transient", write: "raw" },
  { name: "a folder", make: (f) => mkdirSync(f), read: /is a folder, not a regular file/, write: /is a folder, not a regular file.*Move it out of the way, then save again/ },
  { name: "a symlink", make: (f) => symlinkSync(path.join(tempDir(), "elsewhere"), f), read: /is a symlink/, write: /is a symlink.*Delete the link, then save again/ },
  {
    name: "a socket",
    make: async (f) => {
      const server = createServer().listen(f);
      servers.push(server);
      await new Promise((r) => server.once("listening", r));
    },
    read: /is a socket, not a regular file/,
    write: /is a socket, not a regular file.*Move it out of the way/,
  },
  { name: "a named pipe", make: (f) => execFileSync("mkfifo", [f]), read: /is a named pipe \(FIFO\), not a regular file/, write: /is a named pipe \(FIFO\), not a regular file/ },
  { name: "nothing", make: () => undefined, read: "none", write: "raw" },
];

describe.runIf(posix)("a failed open is classified by what is at the path, not by its errno", () => {
  for (const kind of KINDS) {
    it.each(ERRNOS)(`%s on ${kind.name}: reading says what is there`, async (code) => {
      const file = path.join(tempDir(), "f");
      await kind.make(file);
      const read = () => readPrivateFile(file, { openFile: failWith(code) });
      if (kind.read === "transient") expect(read).toThrow(TransientReadError);
      else if (kind.read === "none") expect(read()).toEqual({ state: "none" });
      else expect(read()).toMatchObject({ state: "bad", reason: expect.stringMatching(kind.read) });
    });

    it.each(ERRNOS)(`%s on ${kind.name}: writing says what is there`, async (code) => {
      const file = path.join(tempDir(), "f");
      await kind.make(file);
      const write = () => writePrivateFile(file, "secret", { openFile: failWith(code) });
      if (kind.write === "raw") expect(write).toThrow(`${code}: injected`);
      else expect(write).toThrow(kind.write!);
    });
  }

  // A device cannot be made in a temp folder without root; /dev/null is read-classified only, never written.
  it.each(ERRNOS)("%s on a device: reading says it is a device", (code) => {
    expect(readPrivateFile("/dev/null", { openFile: failWith(code) })).toMatchObject({ state: "bad", reason: expect.stringMatching(/is a device, not a regular file/) });
  });

  it("the one classifier serves both sides: what is there, or the errno only for a regular file", () => {
    const dir = tempDir();
    const file = path.join(dir, "f");
    writeFileSync(file, "");
    const err = (code: string) => Object.assign(new Error(code), { code });
    expect(openFailure(path.join(dir, "missing"), err("EOPNOTSUPP"))).toEqual({ kind: "missing" });
    expect(openFailure(dir, err("EOPNOTSUPP"))).toEqual({ kind: "not-file", what: "a folder" });
    expect(openFailure(file, err("EACCES"))).toEqual({ kind: "denied", code: "EACCES" });
    expect(openFailure(file, err("EOPNOTSUPP"))).toEqual({ kind: "other" });
  });
});
