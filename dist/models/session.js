import { isBoundReviewer } from "../streams/blind-review.js";
import { MODEL_ROLES } from "./config.js";
import { criticalWork } from "./critical.js";
import { lastVerified } from "../authority/real-base.js";
import { BELOW_TOP, pickModel } from "./pick.js";
import { recordDecline, recordRunning, recordSelection, topDeclined } from "./record.js";
import { report } from "../output/report.js";
export function sessionModel(project, config, input) {
    const { ledger } = project;
    const agent = input.agent ? ledger.getAgent(input.agent) : undefined;
    const task = agent?.task_id ? ledger.getTask(agent.task_id) : undefined;
    const streamId = agent?.stream_id ?? task?.stream_id ?? undefined;
    const stream = streamId ? ledger.getStream(streamId) : undefined;
    const role = input.role ?? (agent ? workerRole(project, input.workerType ?? "", agent) : "implementer");
    const work = { session: input.session, role, agent: agent?.id, task: task?.id, stream: stream?.id };
    // What makes work critical is read only when models are configured: unset changes nothing.
    const sel = pickModel(config, {
        role,
        critical: config.models ? criticalWork({ root: project.paths.root, orchidDir: project.paths.dir, config, role, base: lastVerified(ledger), task, stream }) : undefined,
        declinedTop: config.models?.allowTop ? topDeclined(ledger, work) : undefined,
    });
    recordSelection(ledger, work, sel);
    const onModel = (e) => {
        // A record that fails must not end the session; the next start records again.
        try {
            if (!ledger.isOpen)
                return;
            if (e.type === "running")
                recordRunning(ledger, input.session, e.model, sel.why);
            else
                recordDecline(ledger, input.session, e, { tier: sel.tier, next: config.models?.tiers[BELOW_TOP] });
        }
        catch (err) {
            report("diagnostic", `recording the model of session ${input.session} failed: ${err.message}`, { severity: "error" });
        }
    };
    return { model: sel.model, ...(sel.fallbackModel ? { fallbackModel: sel.fallbackModel } : {}), onModel };
}
/** A worker type's role: `orchid:<role>` (plugin/agents), a bound blind reviewer, or by the agent's kind. */
export function workerRole(project, type, agent) {
    if (isBoundReviewer(project.ledger, agent.id))
        return "blind-reviewer";
    const name = type.replace(/^orchid:/, "");
    if (MODEL_ROLES.includes(name) && name !== "orchestrator")
        return name;
    return agent.kind === "reviewer" ? "reviewer" : "implementer";
}
