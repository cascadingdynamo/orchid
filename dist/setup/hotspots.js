import { execGit } from "../git/daemon-git.js";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { CODE_FILE, commentText, TEST_FILE } from "../maintenance/diff.js";
import { importSpecifiers, reExportSpecifiers, resolveImport } from "../maintenance/imports.js";
import { sizeTier } from "../maintenance/file-size.js";
import { GIT_OUTPUT, LINE_BREAK, readText } from "../text/lines.js";
const git = (root, ...args) => {
    try {
        return execGit(["-C", root, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 100 * 1024 * 1024 });
    }
    catch {
        return "";
    }
};
const WINDOW = 6;
/** Signals that together justify a foundation task; the line counts are the owner's tiers (#139). */
const sizeAlone = (lines) => lines > 3000;
const largeHotUntested = (lines, churn, tested) => lines > 800 && churn >= 5 && !tested;
const copied = (shared) => shared >= 3;
/** Whether the spot was suggested for its size (split by responsibility) rather than for copies. */
const forSize = (h) => sizeAlone(h.lines) || largeHotUntested(h.lines, h.churn, h.tested);
const norm = (l) => l.trim().replace(/\s+/g, " ");
export function hotspots(root, max = 5) {
    const files = git(root, "ls-files").split(GIT_OUTPUT).filter((f) => CODE_FILE.test(f));
    const tests = files.filter((f) => TEST_FILE.test(f));
    const code = files.filter((f) => !TEST_FILE.test(f) && !/(^|\/)(vendor|third_party|generated|dist|build)\//.test(f)).slice(0, 5000);
    const churn = new Map();
    for (const f of git(root, "log", "-n", "500", "--format=", "--name-only").split(GIT_OUTPUT))
        if (f)
            churn.set(f, (churn.get(f) ?? 0) + 1);
    const texts = new Map();
    const owners = new Map();
    for (const f of code) {
        const full = path.join(root, f);
        if (!existsSync(full) || statSync(full).size > 600_000)
            continue;
        const lines = readText(full).split(LINE_BREAK);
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
    const imported = importedByTests(root, tests, new Set(files));
    const out = [];
    for (const [file, lines] of texts) {
        const n = lines.length;
        const c = churn.get(file) ?? 0;
        const s = shared.get(file) ?? 0;
        const stem = path.basename(file).replace(/\.[^.]+$/, "").toLowerCase();
        // Imports are the evidence; a test named after the file is the fallback where they can't be read.
        const tested = imported.has(file) || tests.some((t) => path.basename(t).toLowerCase().includes(stem));
        if (!sizeAlone(n) && !largeHotUntested(n, c, tested) && !copied(s))
            continue;
        const why = [n > 400 ? sizeTier(n) : "", copied(s) ? `${s} runs of lines also found in other files` : "", c >= 5 ? `changed in ${c} recent commits` : "", tested ? "" : "no tests found"].filter(Boolean);
        // Big, often-changed and copied code blocks the most future work; untested code is riskier to change.
        const score = (n / 400) * (1 + c / 10) + s / 3 + (tested ? 0 : 0.5);
        out.push({ file, lines: n, churn: c, shared: s, tested, score, why });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, max);
}
/** Source files a test imports, directly or through modules that re-export them. */
function importedByTests(root, tests, files) {
    const read = (f) => {
        const full = path.join(root, f);
        return existsSync(full) && statSync(full).size <= 600_000 ? readText(full) : "";
    };
    const has = (f) => files.has(f);
    const out = new Set();
    const queue = [];
    for (const t of tests) {
        for (const spec of importSpecifiers(read(t))) {
            const hit = resolveImport(t, spec, has);
            if (hit && !out.has(hit))
                (out.add(hit), queue.push(hit));
        }
    }
    while (queue.length) {
        const f = queue.pop();
        for (const spec of reExportSpecifiers(read(f))) {
            const hit = resolveImport(f, spec, has);
            if (hit && !out.has(hit))
                (out.add(hit), queue.push(hit));
        }
    }
    return out;
}
/** Roadmap sections for the foundation tasks, characterization tests first where untested. */
export function foundationSections(spots) {
    const out = [];
    for (const h of spots) {
        if (!h.tested) {
            out.push(`### Characterization tests: ${h.file}`, "", `Pin what ${h.file} does today, before anyone refactors it: tests that record current outputs for real inputs, wrong ones included. No behaviour changes.`, "", `Done when: \`orchid run test\` passes with tests that cover the main paths through ${h.file}.`, "");
        }
        const size = forSize(h);
        const what = size ? `Split ${h.file}` : `Extract the shared code in ${h.file}`;
        out.push(`### Foundation: ${what}`, "", `Why: ${h.why.join(", ")}. ${size ? "First judge whether a split is worth its cost here (size alone is not a defect); if it is, split it along its responsibilities into modules with one job each, behind one entry file, step by step." : "Move the repeated logic into one place and call it from each copy."}${h.tested ? "" : ` Depends on the characterization tests for ${h.file}.`}`, "", `Done when: the tests still pass unchanged, and ${size ? `review judges that each module split from ${h.file} has one clear responsibility behind one entry file` : "the copies call the shared code"}.`, "");
    }
    return out;
}
