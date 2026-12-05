import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);
export const execRunner = async (bin, args) => (await exec(bin, args, { maxBuffer: 20 * 1024 * 1024 })).stdout;
/** The first line of an error, for notes. */
export const firstLine = (err) => String(err?.message ?? err).split("\n")[0];
