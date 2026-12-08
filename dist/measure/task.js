import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
const DIFFICULTIES = ["easy", "medium", "hard"];
const ID = /^[a-z0-9-]+$/;
/** Task ids and arm names become folder names: lower-case letters, digits and "-" only. */
export function checkId(id, what) {
    if (typeof id !== "string" || !ID.test(id) || id.length > 60)
        throw new Error(`${what} must be lower-case letters, digits and "-" only (such as t1-word-count or claude-code); got ${JSON.stringify(id)}.`);
}
function argv(v, what) {
    if (!Array.isArray(v) || !v.length || !v.every((a) => typeof a === "string" && a.length))
        throw new Error(`${what} must be a non-empty list of words.`);
    return v;
}
export function loadTask(dir) {
    const abs = path.resolve(dir);
    checkId(path.basename(abs), "A task folder's name");
    const file = path.join(abs, "task.json");
    let raw;
    try {
        raw = JSON.parse(readFileSync(file, "utf8"));
    }
    catch (err) {
        throw new Error(`Cannot read ${file}: ${err.message}`);
    }
    const where = (field) => `${path.basename(abs)}/task.json: ${field}`;
    if (typeof raw.id !== "string" || raw.id !== path.basename(abs))
        throw new Error(`${where("id")} must be the folder's name.`);
    if (!DIFFICULTIES.includes(raw.difficulty))
        throw new Error(`${where("difficulty")} must be one of ${DIFFICULTIES.join(", ")}.`);
    if (typeof raw.prompt !== "string" || !raw.prompt.trim())
        throw new Error(`${where("prompt")} is empty.`);
    if (typeof raw.starter !== "string" || !isDir(path.join(abs, raw.starter)))
        throw new Error(`${where("starter")} must name a folder in the task.`);
    if (typeof raw.timeoutMin !== "number" || !(raw.timeoutMin > 0))
        throw new Error(`${where("timeoutMin")} must be a positive number.`);
    if (!existsSync(path.join(abs, "spec.md")))
        throw new Error(`${path.basename(abs)} has no spec.md.`);
    if (!isDir(path.join(abs, "hidden")))
        throw new Error(`${path.basename(abs)} has no hidden/ folder.`);
    return {
        id: raw.id,
        difficulty: raw.difficulty,
        prompt: raw.prompt.trim(),
        starter: raw.starter,
        visibleTest: argv(raw.visibleTest, where("visibleTest")),
        hiddenTest: argv(raw.hiddenTest, where("hiddenTest")),
        regressionTest: raw.regressionTest === null ? null : argv(raw.regressionTest, where("regressionTest")),
        timeoutMin: raw.timeoutMin,
        dir: abs,
    };
}
/** Every task under `tasksDir` (a folder with a task.json), by id. */
export function listTasks(tasksDir) {
    return readdirSync(tasksDir)
        .filter((d) => existsSync(path.join(tasksDir, d, "task.json")))
        .sort()
        .map((d) => loadTask(path.join(tasksDir, d)));
}
function isDir(p) {
    try {
        return statSync(p).isDirectory();
    }
    catch {
        return false;
    }
}
