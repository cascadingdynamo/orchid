#!/usr/bin/env node
import { processVerdict } from "../authority/os.js";
import { runCli } from "./app.js";
const code = await runCli(process.argv.slice(2), {
    cwd: process.cwd(),
    env: process.env,
    out: (text) => process.stdout.write(text + "\n"),
    err: (text) => process.stderr.write(text + "\n"),
    processCheck: (sup) => processVerdict(sup),
});
process.exitCode = code;
