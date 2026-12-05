import { describe, expect, it } from "vitest";
import { parseShell } from "../../src/supervisor/shell.js";

const words = (cmd: string) => {
  const p = parseShell(cmd);
  if (!p.ok) throw new Error(`${p.problem}: ${p.detail}`);
  return p.pipelines.map((pl) => pl.map((c) => c.words));
};
const problem = (cmd: string) => {
  const p = parseShell(cmd);
  return p.ok ? undefined : p.problem;
};

describe("parseShell", () => {
  it("splits chains and pipelines and keeps quoted text whole", () => {
    expect(words(`cd /w && git status --short; grep -n "a\\|b" src/x.ts | head -20`)).toEqual([[["cd", "/w"]], [["git", "status", "--short"]], [["grep", "-n", "a\\|b", "src/x.ts"], ["head", "-20"]]]);
    expect(words(`git -C /w grep -n -E "^import|describe\\(|x" -- t.ts`)).toEqual([[["git", "-C", "/w", "grep", "-n", "-E", "^import|describe\\(|x", "--", "t.ts"]]]);
    expect(words(`orchid note 'cost $5 > budget; ok'`)).toEqual([[["orchid", "note", "cost $5 > budget; ok"]]]);
    expect(words("a || b\nc # a comment && rm x")).toEqual([[["a"]], [["b"]], [["c"]]]);
    expect(words(`python3 -I -c "\nimport sqlite3\nprint('x')"`)).toEqual([[["python3", "-I", "-c", "\nimport sqlite3\nprint('x')"]]]);
  });

  it("reads redirects, descriptors and quoted heredocs", () => {
    const p = parseShell("npm test 2>&1 | tail -5 > out.txt");
    expect(p.ok && p.pipelines[0]!.map((c) => c.redirects)).toEqual([[{ op: ">&", target: "1" }], [{ op: ">", target: "out.txt" }]]);
    const h = parseShell("git commit -F - <<'EOF'\nfix: $HOME `x`\nEOF\ngit log -1");
    expect(h.ok && h.pipelines.map((pl) => pl[0]!.words)).toEqual([["git", "commit", "-F", "-"], ["git", "log", "-1"]]);
    expect(words("grep x a 2>/dev/null")).toEqual([[["grep", "x", "a"]]]);
  });

  it("fails closed on anything that runs unseen code or can't be read", () => {
    expect(problem("git $(whoami)")).toBe("expansion");
    expect(problem('orchid x "$(id)"')).toBe("expansion");
    expect(problem("git `id`")).toBe("expansion");
    expect(problem('echo "a `id` b"')).toBe("expansion");
    expect(problem("cat $HOME/x")).toBe("expansion");
    expect(problem("cat ${X}")).toBe("expansion");
    expect(problem("echo $'\\x41'")).toBe("expansion");
    expect(problem("cat <<EOF\n$(id)\nEOF")).toBe("expansion");
    expect(problem("(cd x && ls)")).toBe("subshell");
    expect(problem("diff <(ls a) <(ls b)")).toBe("subshell");
    expect(problem("sleep 5 &")).toBe("background");
    expect(problem("echo 'open")).toBe("syntax");
    expect(problem("git status &&")).toBe("syntax");
    expect(problem("| head")).toBe("syntax");
    expect(problem("cat <<EOF\nno end")).toBe("syntax");
    expect(problem("ls >")).toBe("syntax");
  });
});
