import { describe, expect, it } from "vitest";
import { parseShell, type Item, type List } from "../../src/shell/shell.js";
import { walkCommands, windowsPath } from "../../src/shell/walk.js";

const words = (list: List): string[][] => list.pipelines.flatMap((p) => p.items.flatMap((i: Item) => (i.kind === "command" ? [i.words.map((w) => w.text)] : i.kind === "case" ? i.arms.flatMap(words) : words(i.body))));
const read = (cmd: string) => {
  const p = parseShell(cmd);
  if (!p.ok) throw new Error(p.error);
  return p.script;
};

describe("parseShell", () => {
  it("splits lists and pipelines and keeps quoted text whole", () => {
    expect(words(read(`cd /w && git status --short; grep -n "a\\|b" src/x.ts | head -20`).list)).toEqual([["cd", "/w"], ["git", "status", "--short"], ["grep", "-n", "a\\|b", "src/x.ts"], ["head", "-20"]]);
    expect(words(read(`git -C /w grep -n -E "^import|describe\\(|x" -- t.ts`).list)).toEqual([["git", "-C", "/w", "grep", "-n", "-E", "^import|describe\\(|x", "--", "t.ts"]]);
    expect(words(read(`orchid note 'cost $5 > budget; ok'`).list)).toEqual([["orchid", "note", "cost $5 > budget; ok"]]);
    expect(words(read("a || b\nc # a comment && rm x").list)).toEqual([["a"], ["b"], ["c"]]);
    expect(words(read(`python3 -I -c "\nimport sqlite3\nprint('x')"`).list)).toEqual([["python3", "-I", "-c", "\nimport sqlite3\nprint('x')"]]);
    expect(words(read("gi''t merge x; g\\it push").list)).toEqual([["git", "merge", "x"], ["git", "push"]]);
  });

  it("reads redirects, descriptors, groups and heredocs", () => {
    const s = read("npm test 2>&1 | tail -5 > out.txt");
    expect(s.list.pipelines[0]!.items.map((c) => c.redirects.map((r) => [r.fd, r.op, r.target.text]))).toEqual([[["2", ">&", "1"]], [[undefined, ">", "out.txt"]]]);
    expect(words(read("git commit -F - <<'EOF'\nfix: $HOME `x`\nEOF\ngit log -1").list)).toEqual([["git", "commit", "-F", "-"], ["git", "log", "-1"]]);
    const g = read("(cd /tmp && ls); { git status; }");
    expect(g.list.pipelines.map((p) => p.items[0]!.kind)).toEqual(["subshell", "brace"]);
    // Arithmetic shifts are not heredocs: what follows is still read.
    expect(words(read("echo $((1<<2))\ngit push origin main").list)).toEqual([["echo", "$((1<<2))"], ["git", "push", "origin", "main"]]);
  });

  it("marks expansions and parses what they run", () => {
    const s = read(`git push origin "$(echo main)" HEAD:$B ma{in,} \`id\``);
    const ws = (s.list.pipelines[0]!.items[0] as { words: { text: string; expands: boolean; braces: boolean; substitutions: List[] }[] }).words;
    expect(ws.map((w) => [w.text, w.expands || w.braces])).toEqual([["git", false], ["push", false], ["origin", false], ["$(echo main)", true], ["HEAD:$B", true], ["ma{in,}", true], ["`id`", true]]);
    expect(words(ws[3]!.substitutions[0]!)).toEqual([["echo", "main"]]);
    expect(s.expansions).toEqual(["$(echo main)", "$B", "a backtick"]);
    const h = read("cat <<EOF\n$(git push origin main)\nEOF");
    const target = (h.list.pipelines[0]!.items[0] as { redirects: { target: { substitutions: List[] } }[] }).redirects[0]!.target;
    expect(words(target.substitutions[0]!)).toEqual([["git", "push", "origin", "main"]]);
  });

  it("is an error where it cannot read the shell", () => {
    for (const cmd of ["echo 'open", 'echo "open', "git status &&", "| head", "cat <<EOF\nno end", "ls >", "(ls", "case x in a) ls", "case x a) ls;; esac", "a ;; b", "f() { ls; }"]) {
      expect(parseShell(cmd).ok, cmd).toBe(false);
    }
  });
});

describe("walkCommands", () => {
  // A folder a cd names, in the OS's form (on Windows, `/tmp` is `\tmp`).
  const native = windowsPath;
  const dirs = (cmd: string) => {
    const seen: string[] = [];
    walkCommands(cmd, "/start", (w, at) => (w[0] === "here" ? void seen.push(at.dir) : undefined), () => undefined);
    return seen;
  };

  it("keeps a subshell's cd inside it, and follows cd -, pushd and popd", () => {
    expect(dirs("(cd /tmp); here")).toEqual(["/start"]);
    expect(dirs("(cd /tmp && here); here")).toEqual([native("/tmp"), "/start"]);
    expect(dirs("(cd /tmp; here); here")).toEqual(["\0unknown", "/start"]);
    expect(dirs("cd /tmp | cat; here")).toEqual(["/start"]);
    expect(dirs("cd /tmp && cd - && here")).toEqual(["/start"]);
    expect(dirs("cd /a && cd /b && cd - && here")).toEqual([native("/a")]);
    expect(dirs("pushd /tmp && popd && here")).toEqual(["/start"]);
    expect(dirs("pushd /tmp && here && popd -n && here")).toEqual([native("/tmp"), "\0unknown"]);
    // A cd or pushd that may have failed: after `;` the folder is unknown (#226 round 9).
    expect(dirs("pushd /tmp; popd; here")).toEqual(["\0unknown"]);
    expect(dirs("cd /tmp; here")).toEqual(["\0unknown"]);
    expect(dirs("popd; here")).toEqual(["\0unknown"]);
  });

  it("looks through xargs, flock, watch and fish, and is unsure of scripts it cannot know", () => {
    const seen: string[] = [];
    const visit = (w: string[], _at: unknown, _d: number, dyn: boolean[]) => (w[0] === "git" ? void seen.push(`${w.join(" ")}${dyn.some(Boolean) ? " ?" : ""}`) : undefined);
    walkCommands("echo x | xargs git push; flock /tmp/l git merge a; flock /tmp/l -c 'git merge b'; watch -n 5 git fetch; fish -c 'git log'", "/", visit, () => undefined);
    expect(seen).toEqual(["git push <stdin> ?", "git merge a", "git merge b", "git fetch", "git log"]);
    expect(walkCommands('sh -c "$CMD"', "/", () => undefined, (why) => why)).toBe("unknown");
    expect(walkCommands("f() { ls; }", "/", () => undefined, (why) => why)).toBe("unreadable");
  });

  it("reads case ... esac: each arm's commands, and a cd in one makes the place after it unknown", () => {
    const seen: string[] = [];
    // On Windows, Git Bash's `/a` is drive A (`A:\`).
    const visit = (w: string[], at: { dir: string }) => void seen.push(`${w.join(" ")} @${at.dir === "/" ? "/" : at.dir === windowsPath("/a") ? "/a" : "?"}`);
    walkCommands('case "$1" in\n  a|b) cd /a && ls ;;\n  (*) echo $(pwd) ;&\n  c) ;;& \n esac; git status', "/", visit, () => undefined);
    expect(seen).toEqual(["cd /a @/", "ls @/a", "pwd @/", "echo $(pwd) @/", "git status @?"]);
    expect(words(read("if true; then case x in y) git log;; esac; fi").list)).toEqual([["if", "true"], ["git", "log"], ["fi"]]);
  });
});
