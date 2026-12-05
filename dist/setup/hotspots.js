import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { CODE_FILE, commentText, TEST_FILE } from "../maintenance/diff.js";
const git = (root, ...args) => {
    try {
        return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 100 * 1024 * 1024 });
    }
    catch {
        return "";
    }
};
const WINDOW = 6;
const norm = (l) => l.trim().replace(/\s+/g, " ");
export function hotspots(root, max = 5) {
    const files = git(root, "ls-files").split("\n").filter((f) => CODE_FILE.test(f));
    const tests = files.filter((f) => TEST_FILE.test(f));
    const code = files.filter((f) => !TEST_FILE.test(f) && !/(^|\/)(vendor|third_party|generated|dist|build)\//.test(f)).slice(0, 5000);
    const churn = new Map();
    for (const f of git(root, "log", "-n", "500", "--format=", "--name-only").split("\n"))
        if (f)
            churn.set(f, (churn.get(f) ?? 0) + 1);
    const texts = new Map();
    const owners = new Map();
    for (const f of code) {
        const full = path.join(root, f);
        if (!existsSync(full) || statSync(full).size > 600_000)
            continue;
        const lines = readFileSync(full, "utf8").split("\n");
        texts.set(f, lines);
        const m = lines.map(norm).filter((l, i) => l.length > 3 && !/^[{}()[\];,]+$/.test(l) && commentText(lines[i], f) === undefined && !/^(import|from|export \{|#include|using|package)\b/.test(l));
        for (let i = 0; i + WINDOW <= m.length; i += 2) {
            const key = m.slice(i, i + WINDOW).join("\n");
            const set = owners.get(key) ?? new Set();
            set.add(f);
            owners.set(key, set);
        }
    }
    const shared = new Map();
    for (const set of owners.values())
        if (set.size > 1)
            for (const f of set)
                shared.set(f, (shared.get(f) ?? 0) + 1);
    const out = [];
    for (const [file, lines] of texts) {
        const n = lines.length;
        const c = churn.get(file) ?? 0;
        const s = shared.get(file) ?? 0;
        if (n < 400 && s < 3)
            continue;
        const stem = path.basename(file).replace(/\.[^.]+$/, "").toLowerCase();
        const tested = tests.some((t) => path.basename(t).toLowerCase().includes(stem));
        const why = [n >= 400 ? `${n} lines` : "", s >= 3 ? `${s} runs of lines also found in other files` : "", c >= 5 ? `changed in ${c} recent commits` : "", tested ? "" : "no tests found"].filter(Boolean);
        // Big, often-changed and copied code blocks the most future work; untested code is riskier to change.
        const score = (n / 400) * (1 + c / 10) + s / 3 + (tested ? 0 : 0.5);
        out.push({ file, lines: n, churn: c, shared: s, tested, score, why });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, max);
}
/** Roadmap sections for the foundation tasks, characterization tests first where untested. */
export function foundationSections(spots) {
    const out = [];
    for (const h of spots) {
        if (!h.tested) {
            out.push(`### Characterization tests: ${h.file}`, "", `Pin what ${h.file} does today, before anyone refactors it: tests that record current outputs for real inputs, wrong ones included. No behaviour changes.`, "", `Done when: \`orchid run test\` passes with tests that cover the main paths through ${h.file}.`, "");
        }
        const what = h.lines >= 400 ? `Split ${h.file}` : `Extract the shared code in ${h.file}`;
        out.push(`### Foundation: ${what}`, "", `Why: ${h.why.join(", ")}. ${h.lines >= 400 ? "Split it into modules with one job each, behind one entry file." : "Move the repeated logic into one place and call it from each copy."}${h.tested ? "" : ` Depends on the characterization tests for ${h.file}.`}`, "", `Done when: the tests still pass unchanged, and ${h.lines >= 400 ? `no part of ${h.file} is over 400 lines` : "the copies call the shared code"}.`, "");
    }
    return out;
}
