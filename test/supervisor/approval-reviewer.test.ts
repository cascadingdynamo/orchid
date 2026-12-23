import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOW, DENY } from "../../src/authority/approval.js";
import { freshAgentWork } from "../../src/cli/honesty.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { requestPreMergeReview } from "../../src/streams/blind-review.js";
import { git } from "../helpers.js";
import { approvalWorld as world, said } from "./approval-world.js";

describe("a blind reviewer, which has a stream and no task (#708)", () => {
  /** No sandbox here, so a reviewer's own script needs the owner's yes: work the review may need, not cleanup. */
  const RESTRICTED: OrchidConfig = { ...DEFAULT_CONFIG, workerBash: [...DEFAULT_CONFIG.workerBash, "rm"], agentSandbox: { ...DEFAULT_CONFIG.agentSandbox, required: false, restricted: { allow: [] } } };
  const NEEDS = "node build.js";
  async function reviewed() {
    const t = await world(RESTRICTED, false);
    const commit = (text: string) => {
      writeFileSync(path.join(t.place, "a.txt"), text);
      git(t.place, "add", "a.txt");
      git(t.place, "commit", "-qm", text.trim());
      return git(t.place, "rev-parse", "HEAD");
    };
    writeFileSync(path.join(t.place, "build.js"), 'require("node:fs").writeFileSync("built", "");\n');
    git(t.place, "add", "build.js");
    requestPreMergeReview(t.ledger, "s1", { head: commit("one\n"), areas: [] });
    const place = await t.reviewer("r1");
    expect(said(await t.run("r1", NEEDS))).toContain("Waiting for the owner to approve");
    return { ...t, commit, review: place, q: t.open()[0]!, offered: () => freshAgentWork(t.project, "orchid").join("\n") };
  }

  it("an Allow reaches the next reviewer of the same commit, once, and really runs", async () => {
    const t = await reviewed();
    await t.restart(t.answer(t.q.id, ALLOW));
    const place = await t.reviewer("r2");
    expect(place).toBe(t.review);
    expect(t.session("r2").options.systemPromptAppend).toContain(`\n${NEEDS}\n`);
    expect((await t.run("r2", NEEDS)).allow).toBe(true);
    expect(existsSync(path.join(place, "built"))).toBe(true);
    expect((await t.run("r2", NEEDS)).allow).toBe(false);
  });

  it.each([true, false])("a delete that needs the yes any command needs here holds no review either; one that also runs code (%s) does", async (code) => {
    const t = await reviewed();
    t.answer(t.q.id, DENY)();
    mkdirSync(path.join(t.review, "out"));
    const r = said(await t.run("r1", `rm -rf out${code ? ` && ${NEEDS}` : ""}`));
    expect(r.includes("Your review does not wait for this")).toBe(!code);
    expect(t.open()[0]!.text.includes("The review does not wait for this")).toBe(!code);
    await t.restart();
    expect(t.offered().includes(`waits for the owner's answer to question #${t.open()[0]!.id}`)).toBe(code);
    expect(t.offered().includes("agent register --role worker --kind reviewer")).toBe(!code);
  });

  it("a Deny holds for the next reviewer of the same commit", async () => {
    const t = await reviewed();
    await t.restart(t.answer(t.q.id, DENY));
    const place = await t.reviewer("r2");
    expect(said(await t.run("r2", NEEDS))).toContain(`The owner denied this command (question #${t.q.id})`);
    expect(existsSync(path.join(place, "built"))).toBe(false);
    expect(t.open()).toEqual([]);
  });

  it("a review of another commit is other work: held, and asked again with the reason", async () => {
    const t = await reviewed();
    await t.restart(() => {
      t.answer(t.q.id, ALLOW)();
      requestPreMergeReview(t.ledger, "s1", { head: t.commit("two\n"), areas: [] });
    });
    const place = await t.reviewer("r2");
    expect(t.session("r2").options.systemPromptAppend).not.toContain(NEEDS);
    expect((await t.run("r2", NEEDS)).allow).toBe(false);
    expect(existsSync(path.join(place, "built"))).toBe(false);
    expect(t.open()[0]!.text).toContain(`You allowed this before (#${t.q.id}) and it never ran.`);
  });

  it("while its question waits, no reviewer after reviewer is started: the review waits for the answer, then one goes on", async () => {
    const t = await reviewed();
    expect(t.offered()).not.toContain("waits for your answer");
    await t.restart();
    expect(t.offered()).toContain(`The blind review of s1 waits for the owner's answer to question #${t.q.id}`);
    expect(t.offered()).not.toContain("agent register");
    t.answer(t.q.id, ALLOW)();
    expect(t.offered()).toContain("agent register --role worker --kind reviewer --review <stream>");
  });
});
