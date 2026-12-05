import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * Runs a forge's own CLI (gh, glab or tea) and returns its stdout. The CLI holds the login,
 * so Orchid stores no token for any host. Tests pass a fake that records the calls.
 */
export type CliRunner = (bin: string, args: string[]) => Promise<string>;

const exec = promisify(execFile);

export const execRunner: CliRunner = async (bin, args) => (await exec(bin, args, { maxBuffer: 20 * 1024 * 1024 })).stdout;

/** The first line of an error, for notes. */
export const firstLine = (err: unknown) => String((err as Error)?.message ?? err).split("\n")[0]!;
