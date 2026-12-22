import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOW, DENY } from "../../src/authority/approval.js";
import { OWNER } from "../../src/authority/index.js";
import { setHostAllowed } from "../../src/authority/network.js";
import { failedAttempts } from "../../src/streams/heal.js";
import { approvalWorld as world, said } from "./approval-world.js";

const RM = "rm -rf health";

describe("a decision reaches the worker that takes over (#708)", () => {
  /** w1 makes a file, asks to delete it, and Orchid is stopped, answered and started again; w2 takes over. */
  async function takeover(answer: string, over: { command?: string; between?: (t: Awaited<ReturnType<typeof world>>) => void; task?: string } = {}) {
    const t = await world();
    writeFileSync(path.join(t.place, "health"), "generated\n");
    await t.worker("w1");
    const command = over.command ?? RM;
    expect((await t.run("w1", command)).allow).toBe(false);
    const [q] = t.open();
    await t.restart(() => {
      t.answer(q!.id, answer)();
      over.between?.(t);
    });
    await t.worker("w2", over.task);
    return { ...t, q: q!, file: path.join(t.place, "health"), command };
  }

  it("an Allow: the replacement runs that operation once, the file is gone, and the owner can tell", async () => {
    const t = await takeover(ALLOW);
    expect(await t.cli("question", "show", String(t.q.id))).toContain("Allowed; it has not run yet.");
    expect((await t.run("w2", t.command)).allow).toBe(true);
    expect(existsSync(t.file)).toBe(false);
    expect(t.ledger.eventsSince(0, "approval.used").map((e) => e.payload.question)).toEqual([t.q.id]);
    expect(await t.cli("question", "show", String(t.q.id))).toContain("Allowed, and it ran once.");
    expect(t.open()).toEqual([]);
    expect(failedAttempts(t.ledger, "T1")).toEqual([]);
    // The same file again is another run: used, the yes is not used twice.
    writeFileSync(t.file, "generated\n");
    expect((await t.run("w2", t.command)).allow).toBe(false);
    expect(t.open()).toHaveLength(1);
    expect(t.open()[0]!.text).toContain(`Your earlier Allow (#${t.q.id}) covered one run, and it was used.`);
  });

  it("a long Allow: the replacement is given every character of it, and it runs", async () => {
    const command = [...Array.from({ length: 80 }, (_, i) => `echo "checking step ${i} of the output"`), RM].join("\n");
    expect(command.length).toBeGreaterThan(2500);
    const t = await takeover(ALLOW, { command });
    expect(t.session("w2").options.systemPromptAppend).toContain(`\n${command}\n`);
    expect((await t.run("w2", command)).allow).toBe(true);
    expect(existsSync(t.file)).toBe(false);
  });

  it("a Deny stays a Deny: the replacement is told before it tries, refused when it does, and the owner is not asked again", async () => {
    const t = await takeover(DENY);
    expect(t.session("w2").options.systemPromptAppend).toMatch(new RegExp(`The owner denied this command .*#${t.q.id}[^]*${RM}`));
    const r = await t.run("w2", t.command);
    expect(said(r)).toContain(`The owner denied this command (question #${t.q.id})`);
    expect(existsSync(t.file)).toBe(true);
    expect(t.open()).toEqual([]);
  });

  it("a Deny the first worker was told of holds for the next one too", async () => {
    const t = await world();
    writeFileSync(path.join(t.place, "health"), "generated\n");
    await t.worker("w1");
    await t.run("w1", RM);
    const q = t.open()[0]!;
    t.answer(q.id, DENY)();
    expect(said(await t.run("w1", RM))).toContain("The owner denied this command");
    await t.restart();
    await t.worker("w2");
    expect(said(await t.run("w2", RM))).toContain(`The owner denied this command (question #${q.id})`);
    expect(t.open()).toEqual([]);
    // Asked for on purpose once more, it reaches the owner, who sees what they said before.
    await t.run("w2", RM);
    expect(t.open()[0]!.text).toContain(`You denied this before (#${q.id}).`);
    expect(existsSync(path.join(t.place, "health"))).toBe(true);
  });

  it("a changed operation is held: the old yes does not cover it, and it stays for the one it was for", async () => {
    const t = await takeover(ALLOW);
    const r = await t.run("w2", `${RM} && echo done`);
    expect(r.allow).toBe(false);
    expect(existsSync(t.file)).toBe(true);
    expect(t.open()).toHaveLength(1);
    expect((await t.run("w2", t.command)).allow).toBe(true);
  });

  it("changed work is held, though the command and the file's name are the same, and the owner is told why they are asked again", async () => {
    const t = await takeover(ALLOW, { between: (w) => writeFileSync(path.join(w.place, "health"), "a day of notes\n") });
    expect((await t.run("w2", t.command)).allow).toBe(false);
    expect(readFileSync(t.file, "utf8")).toBe("a day of notes\n");
    expect(t.open()).toHaveLength(1);
    expect(t.open()[0]!.text).toContain(`You allowed this before (#${t.q.id}) and it never ran. It is asked again because the work, or what the command would lose, is not exactly what it was then.`);
    expect(await t.cli("question", "show", String(t.q.id))).toContain(`Allowed, but it never ran: question #${t.open()[0]!.id} replaced it.`);
  });

  it("another task's worker in the same folder never takes it", async () => {
    const t = await takeover(ALLOW, { task: "T2" });
    expect((await t.run("w2", t.command)).allow).toBe(false);
    expect(existsSync(t.file)).toBe(true);
    expect(t.session("w2").options.systemPromptAppend).not.toContain(RM);
  });

  it("an open question the restart did not answer stays one question, and its answer reaches the replacement", async () => {
    const t = await world();
    writeFileSync(path.join(t.place, "health"), "generated\n");
    await t.worker("w1");
    await t.run("w1", RM);
    const q = t.open()[0]!;
    await t.restart();
    await t.worker("w2");
    expect(said(await t.run("w2", RM))).toContain(`question #${q.id}`);
    expect(t.open().map((x) => x.id)).toEqual([q.id]);
    // Its circumstances changed: the old question is withdrawn for the one the owner now sees, never both.
    writeFileSync(path.join(t.place, "health"), "other\n");
    await t.run("w2", RM);
    expect(t.open()).toHaveLength(1);
    expect(t.open()[0]!.id).not.toBe(q.id);
    expect(await t.cli("question", "show", String(q.id))).toMatch(/Withdrawn: .*asked again/);
  });

  it("a command that held a secret is asked again, with the reason, and never put in the next prompt", async () => {
    const command = `curl -H 'Authorization: Bearer abc12345678' x.test; ${RM}`;
    const t = await world();
    writeFileSync(path.join(t.place, "health"), "generated\n");
    await t.worker("w1");
    await t.run("w1", command);
    const asked = t.open();
    // Whatever the policy says of curl, no prompt ever carries the redacted line as one to run.
    if (asked.length) t.answer(asked[0]!.id, ALLOW)();
    await t.restart();
    await t.worker("w2");
    expect(t.session("w2").options.systemPromptAppend).not.toContain("[redacted]");
    expect(t.session("w2").options.systemPromptAppend).not.toContain("abc12345678");
  });

  it("a yes held back because the sandbox could not be narrowed is kept through a restart", async () => {
    const t = await world();
    writeFileSync(path.join(t.place, "health"), "generated\n");
    await t.worker("w1");
    await t.run("w1", RM);
    const q = t.open()[0]!;
    t.answer(q.id, ALLOW)();
    const s = t.session("w1");
    setHostAllowed(t.ledger, OWNER, "api.example.com", true);
    s.updateSandbox = async () => {
      setHostAllowed(t.ledger, OWNER, "api.example.com", false);
      s.updateSandbox = () => Promise.reject(new Error("no answer"));
    };
    expect(said(await t.run("w1", RM))).toMatch(/Run it again/);
    await t.restart();
    await t.worker("w2");
    expect((await t.run("w2", RM)).allow).toBe(true);
    expect(existsSync(path.join(t.place, "health"))).toBe(false);
  });
});
