import { FINISH_ROUNDS, finishRoundsLine } from "../streams/finish.js";
import { apiLine } from "../streams/spend.js";
import { declinedText, modelLabel } from "../models/label.js";
import { DECLINE_MEMORY_DAYS, streamModel } from "../models/record.js";
import { modeBadge } from "../authority/sandbox.js";
import { BACKUP_FAILED } from "../backup/index.js";
import { bugReport, formatBugReport } from "../bugs/bugs.js";
import { configOrDefaults, loadConfig } from "../config.js";
import { ownerState, ownerStateKey } from "../owner/snapshot.js";
import { eventGate, gatesReport, reviewSlotLines } from "../ledger/gates-report.js";
import { changeable, noteable, pollAnswer, recommendationLine, tasksWithOpenQuestion, widgetFor } from "../ledger/questions.js";
import { OwnerQueue } from "./owner-queue.js";
import { MessageAcks, DONE, FAILED } from "./acks.js";
import { taskWaitsFor, workerLine, workerStatuses } from "../streams/worker-status.js";
import { progressLine, statusLabel } from "../streams/work-state.js";
import { taskHold } from "../streams/env-hold.js";
import { endedByEnvironment } from "../streams/heal.js";
import { isSpikeStream, isSpikeTask, SPIKE_BUDGET_REACHED } from "../streams/spike.js";
import { inboxLines, TASK_RECOMMENDED } from "../direction/inbox-card.js";
import { getGoal } from "../direction/goals.js";
import { ARTIFACT_POSTED, COMPRESSED, gzipCopy } from "../ledger/artifacts.js";
import { proveClaims } from "../streams/claims.js";
import { discordActor, EDIT_RESTORED, OWNER, ownerOnlyProblem } from "../authority/index.js";
import { DISCORD_OWNER_LABEL, withOwnerInteraction } from "../authority/applied.js";
import { FORUM_TAGS, streamState, streamTags, tagIdsFor, taskTags, tasksWaitingOnOwner } from "./forum-tags.js";
import { answerBadge, answerFromReply, cardLead, fromSelectValue, questionButtons, questionText, selectOptions } from "./question-view.js";
import { SETTING_HELD_POST, SETTING_MERGE_POST, SETTING_REMINDED, waitingItems, waitingText } from "./waiting.js";
import { ownerLands, unbuiltText } from "../owner/waiting.js";
import { TERMINAL_AGENT_STATUSES } from "../ledger/schema.js";
import { activeEditor, idleWork, nextWork, usageBudget, holdsSlot, awaitingMerge } from "../streams/next.js";
import { integrationPressure, pressureLines, waitLabel } from "../streams/pressure.js";
import { reviewHold } from "../streams/task-review.js";
import { holdLines, holdReason, modeLine, usageLines } from "../streams/usage-hold.js";
import { warningLine } from "../ledger/warnings.js";
import { cantEdit, DISCORD_ERRORS, discordError, MAX_MESSAGE, splitFenced, splitMessage } from "./chat.js";
import path from "node:path";
import { listSkills, readLoaded, skillsEmbeds } from "../skills/skills.js";
import { describeStreamModes, effectiveMode } from "../ledger/modes.js";
import { orchidRoot } from "../update/update.js";
import { isFromOwner } from "./hello.js";
import { Links, linkingClient } from "./links.js";
import { recordingClient, recordingNotifier } from "./record.js";
import { archiveOldAttachments, attachmentLines, saveAttachments, tooBigReply, withAttachments } from "./attachments.js";
import { OUTSIDE_REPLY, ProjectScope, scopedClient } from "./projects.js";
import { landsLocally, prRequired } from "../streams/merge.js";
import { approveLanding, builtCommit } from "../streams/local-land.js";
import { notNow, notNowText } from "../direction/not-now.js";
import { precision, precisionBadge } from "../direction/record.js";
import { markPromoted, whyLine } from "../direction/serves.js";
import { projectForge } from "../forge/forge.js";
import { actorRuns, HOURS, idleStatus, ownerIdle, ownerLeaveIdle, ownerResume, ownerSpendFreely, ownerSpendPaced, spendFreelyText } from "../actors/index.js";
import { TraceBatch } from "./trace-batch.js";
import { IDLE_RESUME, idleNotice } from "./idle-notice.js";
import { AgentImagePosts, imagePostRef } from "./agent-images.js";
import { IMAGE_SEEN, OWNER_NOTE_DELIVERED, latestOwnerNote, pruneAgentImages, queueOwnerNote, takeOwnerNotes } from "../ledger/agent-images.js";
import { everyTick } from "../db/ticks.js";
import { LINE_BREAK } from "../text/lines.js";
import { SENT_EVENTS } from "../measure/ledger.js";
import { sentence } from "../text/sentence.js";
/** The message under a stream's post that carries its Not now button (#86). */
const NOT_NOW_OFFER = "Not for now? Not now moves this stream's open tasks to Next release and stops it. Its branch is kept.";
/** How often the board is edited for what workers are doing; a change of state shows at once. */
const BOARD_EDIT_MS = 15_000;
/** How long nothing runs before the board says Orchid is idle with work to do. */
const IDLE_MS = 30_000;
/** How long an archived, locked or forbidden forum post is left before tagging it again. */
const TAG_BACKOFF_MS = 60 * 60_000;
/** How long a top-tier decline holds the work below it (#256), for a thread line; empty when it holds nothing. */
function declineHold(p) {
    return p.next ? ` ${p.task ? String(p.task) : "This work"} runs on ${modelLabel(String(p.next))} for the next ${DECLINE_MEMORY_DAYS} days.` : "";
}
/** The project's forge links, or none when it has no forge (or its config cannot be read). */
function projectLinks(root) {
    try {
        return projectForge(root, loadConfig(root))?.links;
    }
    catch {
        return undefined;
    }
}
export const DEFAULT_CHANNELS = {
    inbox: "inbox",
    orchestrator: "orchestrator",
    alerts: "alerts",
    activity: "activity",
    tasks: "tasks",
};
export const CHANNELS_SETTING = "discord.channels";
/** The ledger as a channel store. */
export function ledgerChannelStore(ledger) {
    return {
        get: () => JSON.parse(ledger.getSetting(CHANNELS_SETTING) ?? "{}"),
        set: (ids) => ledger.setSetting(CHANNELS_SETTING, JSON.stringify(ids)),
    };
}
/** The default category: "Orchid", or "Orchid · <project>" when several projects share a server. */
export function categoryName(label) {
    return label ? `Orchid · ${label}` : "Orchid";
}
/**
 * Find or make every channel Orchid needs, by saved id first and by name only the first time:
 * the category, four text channels and the tasks forum. A saved id that is gone (the channel
 * was deleted) is made again and reported in `recreated`. New and newly found channels go into
 * the category; channels the owner later moves elsewhere stay there unless `moveAll`.
 */
export async function setupChannels(client, names = DEFAULT_CHANNELS, opts = {}) {
    const result = { existing: [], created: [], failed: [], recreated: [], moved: [], ids: {} };
    const saved = opts.store?.get() ?? {};
    const ids = {};
    const byId = Boolean(client.channelInfo);
    let regather = false;
    const others = opts.others;
    // Name lookup when other projects may share the server: the channel list, read once.
    let listed;
    const findScoped = async (name, kind, parentId) => {
        if (!client.listChannels)
            return undefined;
        const all = await (listed ??= client.listChannels());
        const mine = (c) => (kind === "category" ? true : opts.category ? c.parentId === parentId : !(c.parentId && others.has(c.parentId)));
        return all.find((c) => c.kind === kind && c.name === name && !others.has(c.id) && mine(c))?.id;
    };
    // A saved id that still points at a channel of the right kind, the channel's details, or "gone".
    const check = async (id, kind) => {
        // Another project's channel (saved before #22 was fixed) is not this project's to use.
        if (id && others?.has(id))
            return undefined;
        if (!id || !client.channelInfo)
            return undefined;
        const info = await client.channelInfo(id);
        return info && info.kind === kind ? info : "gone";
    };
    if (opts.category && client.createChannel) {
        try {
            const known = await check(saved.category, "category");
            if (known && known !== "gone")
                ids.category = known.id;
            else {
                let found;
                try {
                    found = known === "gone" ? undefined : others ? await findScoped(opts.category, "category", undefined) : await client.resolveCategory?.(opts.category);
                }
                catch {
                    found = undefined;
                }
                ids.category = found ?? (await client.createChannel(opts.category, "category"));
                if (!found)
                    (known === "gone" ? result.recreated : result.created).push(`${opts.category} (category)`);
                // Its channels lost their category with it: put them in the new one.
                if (known === "gone")
                    regather = true;
            }
        }
        catch (err) {
            result.failed.push({ name: `${opts.category} (category)`, error: err.message });
        }
    }
    const wanted = [
        { key: "inbox", kind: "text" },
        { key: "orchestrator", kind: "text" },
        { key: "alerts", kind: "text" },
        { key: "activity", kind: "text" },
        { key: "tasks", kind: "forum" },
    ];
    for (const { key, kind } of wanted) {
        const name = names[key];
        const label = kind === "text" ? `#${name}` : `${name} (forum)`;
        try {
            const known = await check(saved[key], kind);
            if (known && known !== "gone") {
                ids[key] = known.id;
                result.existing.push(kind === "text" ? `#${known.name}` : `${known.name} (forum)`);
                if ((opts.moveAll || (regather && !known.parentId)) && ids.category && known.parentId !== ids.category && client.moveChannel) {
                    await client.moveChannel(known.id, ids.category);
                    result.moved.push(label);
                }
                continue;
            }
            let found;
            if (known !== "gone" && others) {
                // Inside the category it needs no move; with no category there is none to move into.
                if (!opts.category || ids.category)
                    found = await findScoped(name, kind, ids.category).catch(() => undefined);
                if (found) {
                    ids[key] = found;
                    result.existing.push(label);
                    continue;
                }
            }
            else if (known !== "gone") {
                try {
                    found = kind === "text" ? await client.resolveChannel(name) : (await client.resolveForum(name, [])).id;
                }
                catch {
                    found = undefined;
                }
            }
            if (found) {
                ids[key] = found;
                result.existing.push(label);
                if (ids.category && client.moveChannel && byId) {
                    const info = await client.channelInfo(found);
                    if (info && info.parentId !== ids.category) {
                        await client.moveChannel(found, ids.category);
                        result.moved.push(label);
                    }
                }
                continue;
            }
            if (!client.createChannel) {
                result.failed.push({ name: label, error: "this chat client cannot create channels" });
                continue;
            }
            ids[key] = await client.createChannel(name, kind, ids.category);
            (known === "gone" ? result.recreated : result.created).push(label);
        }
        catch (err) {
            result.failed.push({ name: label, error: err.message });
        }
    }
    result.ids = ids;
    if (opts.store && byId)
        opts.store.set({ ...saved, ...ids });
    return result;
}
export const COMMANDS = [
    {
        name: "status",
        description: "Orchestrator state, context use, agents and open questions (every project, or one)",
        options: [{ name: "project", description: "Only this project (with several projects)", type: "string" }],
    },
    { name: "agents", description: "List active agents" },
    { name: "pause", description: "Stop all Claude use until you resume" },
    { name: "resume", description: "Resume the orchestrator, and development if Orchid is idle" },
    { name: "idle", description: "Stop development; the orchestrator stays on to chat" },
    { name: "clear", description: "Checkpoint and clear the orchestrator at the next turn boundary" },
    {
        name: "answer",
        description: "Answer an open question",
        options: [
            { name: "id", description: "Question number", type: "integer", required: true },
            { name: "text", description: "Your answer", type: "string", required: true },
        ],
    },
    { name: "next", description: "What the orchestrator should work on next" },
    {
        name: "skills",
        description: "Skills Orchid's agents can use, by source, and the plugins (flags missing required ones)",
        options: [{ name: "filter", description: "Only skills whose name contains this", type: "string" }],
    },
    { name: "streams", description: "Streams, their slots and their editors" },
    {
        name: "usage",
        description: "Usage pacing now; set: free spends freely until the weekly reset, paced ends it",
        options: [{ name: "set", description: "free (until the weekly reset) or paced", type: "string" }],
    },
    {
        name: "priority",
        description: "Set a task's priority (higher runs sooner in its lane)",
        options: [
            { name: "task", description: "Task id", type: "string", required: true },
            { name: "value", description: "Priority", type: "integer", required: true },
        ],
    },
];
/** On the owner's message once its files are saved. */
const CLIP = "📎";
const URGENT = new Set(["inbox", "alerts"]);
const MERGE_RETRY_MAX_MS = 5 * 60_000;
/**
 * Phase 5: Discord as the whole remote interface. Mirrors the ledger into channels
 * and the tasks forum, puts questions in #inbox with buttons, runs slash commands,
 * and relays #orchestrator chat to and from the supervisor.
 */
/** How long stop() waits for an alert still being sent. */
export const ALERT_STOP_WAIT_MS = 5_000;
export class ControlBot {
    options;
    ids = {};
    /** What the last start found, created, recreated and moved. */
    setup;
    forum;
    timer;
    syncing = false;
    stopping = false;
    inFlight;
    /** Supervisor alerts being posted; stop() waits for them. */
    alertPosts = new Set();
    /** A merge post Discord did not take: when to try again, and how long the last wait was (offerMerges). */
    mergeRetry = new Map();
    names;
    /** Inbox items seen in this sync, with a likely duplicate if one was flagged. */
    pendingInbox = new Map();
    acks;
    /** Owner actions whose command is running now, by question id. */
    runningActions = new Set();
    /** Jump links and forge links, from the one links module. */
    links;
    /** The client, with issue and PR numbers linked in everything it posts. */
    client;
    /** Actor trace lines for #activity, batched (src/actors/registry.ts). */
    traces = new TraceBatch((t) => this.client.send(this.ids.activity, t), (id, t) => this.client.editMessage(this.ids.activity, id, t));
    /** The pictures agents look at, waiting to be posted in their stream's thread. */
    agentImages;
    /** When old attachment folders were last archived. */
    archivedAt = 0;
    /** This project's claims among the projects on the server, when several Orchids may share it. */
    scope;
    /** The push fallback, counted (recordingNotifier). */
    notifier;
    constructor(client, options) {
        this.options = options;
        if (!options.ownerId)
            throw new Error("ownerId is required");
        // One event per post and per push, for the owner-load measure (#285 F7).
        client = recordingClient(client, (via) => this.recordSent(SENT_EVENTS[0], { via }));
        this.notifier = options.notifier && recordingNotifier(options.notifier, () => this.recordSent(SENT_EVENTS[1], {}));
        const web = options.links ?? projectLinks(options.project.paths.root);
        this.scope = options.projects ? new ProjectScope(options.projects, client, options.project.paths.root, this.projectName) : undefined;
        const events = this.scope ? scopedClient(client, this.scope) : client;
        this.client = web ? linkingClient(events, web) : events;
        this.names = { ...DEFAULT_CHANNELS, ...options.channels };
        this.acks = new MessageAcks(client, { typingMs: options.typingMs });
        this.links = new Links(client, web);
        this.agentImages = new AgentImagePosts({
            ledger: this.ledger,
            client: this.client,
            thread: (stream) => this.streamThread(stream),
            enabled: () => this.showAgentImages(),
            taskName: (task) => this.taskName(task),
        }, options.agentImages);
    }
    /** A record of something sent to the owner; a closed ledger (a late timer after stop) records nothing. */
    recordSent(kind, payload) {
        try {
            this.ledger.logEvent(kind, payload, "discord");
        }
        catch {
            // Counting never fails a post.
        }
    }
    showAgentImages() {
        try {
            return loadConfig(this.options.project.paths.root).discord.showAgentImages;
        }
        catch {
            return true;
        }
    }
    /**
     * Whether a task is blocked with its own open question (an escalation): the question's card in
     * #inbox is its one notice, so #alerts, the feed and the thread do not repeat it (#285 F6).
     */
    escalated(taskId) {
        if (!taskId || this.ledger.getTask(taskId)?.status !== "blocked")
            return false;
        return tasksWithOpenQuestion(this.ledger.listQuestions("open"), (a) => this.ledger.getAgent(a)?.task_id).has(taskId);
    }
    /** Whether finished streams land through PRs that Orchid opens and merges itself. */
    /** How a finished stream reaches main: its PR, which Orchid merges; the owner's ✅; or a PR the orchestrator merges (a forge without CI). */
    landing() {
        try {
            const root = this.options.project.paths.root;
            const config = loadConfig(root);
            return prRequired(root, config).on ? "pr" : landsLocally(root, config) ? "local" : "hand";
        }
        catch {
            return "hand";
        }
    }
    get ledger() {
        return this.options.project.ledger;
    }
    async start() {
        await this.client.connect();
        // Try webhooks again after a restart (the owner may have granted Manage Webhooks since).
        this.ledger.setSetting("discord.forumWebhooks", undefined);
        // Channels by saved id; names matter only the first time (or for a client that cannot look ids up).
        const setup = await setupChannels(this.client, this.names, {
            store: ledgerChannelStore(this.ledger),
            category: this.options.category ?? categoryName(this.scope ? this.projectName : this.options.label),
            others: this.scope?.others(),
        });
        this.setup = setup;
        this.scope?.claim(setup.ids);
        // A name lookup across the whole server could find another project's channel: with others around, saved ids only.
        for (const key of ["inbox", "orchestrator", "alerts", "activity"]) {
            const id = setup.ids[key] ?? (this.scope ? undefined : await this.client.resolveChannel(this.names[key]));
            if (id)
                this.ids[key] = id;
        }
        try {
            if (setup.ids.tasks && this.client.forumById)
                this.forum = await this.client.forumById(setup.ids.tasks, [...FORUM_TAGS]);
            else if (this.scope)
                throw new Error("it could not be set up");
            else
                this.forum = await this.client.resolveForum(this.names.tasks, [...FORUM_TAGS]);
        }
        catch (err) {
            await this.post("alerts", `No forum channel named ${this.names.tasks} (${err.message}). Task posts are off.`);
        }
        if (setup.recreated.length) {
            await this.post("alerts", `${setup.recreated.join(", ")} ${setup.recreated.length === 1 ? "was" : "were"} deleted, so Orchid made ${setup.recreated.length === 1 ? "it" : "them"} again. Older messages and posts there are gone; the board and open questions are reposted as things change.`);
            this.ledger.setSetting("discord.boardMessage", undefined);
            this.ledger.setSetting("discord.boardText", undefined);
        }
        for (const f of setup.failed)
            await this.post("alerts", `Could not set up ${f.name}: ${f.error}`);
        // Several Orchids on one server share one command set: register it only when it changed or is old.
        if ((this.options.shared?.registerCommands ?? true) && (this.scope?.commandsDue(COMMANDS) ?? true)) {
            await this.client.registerCommands(COMMANDS);
            this.scope?.commandsRegistered(COMMANDS);
        }
        // What the owner does here is tied to the Discord interaction that asked for it, so the
        // daemon's watch can tell their decisions from forged ones (src/authority/applied.ts).
        const asOwner = (userId, id, via, run) => userId && userId === this.options.ownerId ? withOwnerInteraction({ id, via }, run) : run();
        this.client.onMessage((m) => asOwner(m.authorId, m.id, "message", () => this.onOwnerMessage(m)));
        this.client.onMessageEdit?.((m) => asOwner(m.authorId, m.id, "edit", () => this.onOwnerEdit(m)));
        this.client.onButton((press) => {
            if (this.options.shared && press.channelId !== this.ids.inbox && press.channelId !== this.ids.orchestrator)
                return;
            return asOwner(press.userId, press.interactionId ?? `button:${press.messageId}:${press.customId}`, "button", () => this.onButton(press));
        });
        this.client.onSelect?.((choice) => this.options.shared && choice.channelId !== this.ids.inbox ? undefined : asOwner(choice.userId, choice.interactionId ?? `select:${choice.messageId}`, "select", () => this.onSelect(choice)));
        this.client.onFormSubmit?.((form) => asOwner(form.userId, form.interactionId ?? `form:${form.customId}`, "form", () => this.onFormSubmit(form)));
        this.client.onPollVote?.((vote) => (vote.channelId === this.ids.inbox ? asOwner(vote.userId, `vote:${vote.messageId}:${vote.userId}`, "vote", () => this.onPollVote(vote)) : undefined));
        this.client.onReaction?.((r) => asOwner(r.userId, `reaction:${r.messageId}:${r.emoji}`, "reaction", () => this.onReaction(r)));
        this.client.onCommand((c) => asOwner(c.userId, c.interactionId ?? `command:${c.name}`, "command", () => this.routeCommand(c)));
        this.options.supervisor?.on({
            alert: (t, o) => {
                if (o?.told)
                    return;
                // stop() waits for these, so the told key is written before the daemon closes the ledger.
                const posting = this.post("alerts", t)
                    .then((ok) => {
                    if (ok)
                        o?.delivered?.();
                })
                    .catch((err) => console.error("Could not record the delivered alert:", err.message))
                    .finally(() => this.alertPosts.delete(posting));
                this.alertPosts.add(posting);
            },
            cleared: (c) => void this.post("alerts", `Context reset (${c.reason.replace("_", " ")}). Checkpoint: ${c.checkpoint === "agent" ? "written by the orchestrator" : "automatic"}. The fresh orchestrator is running.`),
        });
        await this.restoreQueue();
        if (this.ledger.getSetting("discord.lastEvent") === undefined) {
            // First run: start from now, but still post questions that are already open.
            this.ledger.setSetting("discord.lastEvent", String(this.ledger.lastEventId()));
        }
        await this.post("inbox", `Orchid is online${this.label}. /orchid status for a summary.`, false);
        await this.sync();
        const poll = this.options.pollMs ?? 2000;
        // Kept alive (the bot's poll is what the daemon waits on); stops once the ledger is closed (#178).
        if (poll > 0)
            this.timer = everyTick("discord sync", () => this.sync(), poll, { keepAlive: true, live: () => !this.stopping && this.ledger.isOpen });
    }
    async stop() {
        this.stopping = true;
        this.timer?.stop();
        // Let a sync that is under way finish before the daemon closes the ledger (round 3 crash).
        await this.inFlight?.catch(() => { });
        // Give an alert under way a few seconds to land, never longer: a slow network must not stall
        // shutdown. A confirmation that comes later is caught, and the halt is sent once more next start.
        await Promise.race([Promise.all(this.alertPosts), new Promise((r) => setTimeout(r, this.options.alertStopWaitMs ?? ALERT_STOP_WAIT_MS).unref())]);
        await this.traces.flush(true);
        await this.agentImages.flush(true);
        this.scope?.leave();
        // A shared client belongs to the daemon, which disconnects it once.
        if (!this.options.shared)
            await this.client.disconnect();
    }
    get label() {
        return this.options.label ? ` for ${this.options.label}` : "";
    }
    /**
     * Send to a channel. When Discord fails, urgent channels fall back to the push
     * notifier so nothing that needs you is lost silently.
     */
    /** Post in #alerts (Orchid updates, from the daemon). */
    async alert(text) {
        await this.post("alerts", text);
    }
    /** True once the owner has it: from Discord, or from the push fallback when Discord failed. */
    async post(channel, text, fallback = URGENT.has(channel), mention) {
        try {
            if (channel === "activity")
                this.traces.interrupted();
            // Linked before splitting, so no chunk grows past the limit afterwards.
            for (const chunk of splitMessage(this.links.refs(text)))
                await this.client.send(this.ids[channel], chunk, mention ? { mention } : undefined);
            return true;
        }
        catch (err) {
            if (fallback && this.notifier) {
                try {
                    await this.notifier.push(`Orchid${this.label}: #${this.names[channel]}`, text.slice(0, 3000));
                    console.error(`Discord send to #${this.names[channel]} failed; sent by push instead:`, err.message);
                    return true;
                }
                catch (pushErr) {
                    console.error("push fallback failed:", pushErr);
                }
            }
            console.error(`Discord send to #${this.names[channel]} failed:`, err.message);
            return false;
        }
    }
    // ---- the owner's messages ---------------------------------------------------------
    /**
     * The owner's messages in #orchestrator and #inbox. A Discord reply to a question's card
     * answers it; anything else goes to the orchestrator, acknowledged at once (src/discord/acks.ts).
     */
    async onOwnerMessage(m) {
        if (!isFromOwner(m, this.options.ownerId))
            return;
        // A thread started on a question's card has the card's id: what is said there is a note while
        // the note window is open, and after it a new message for the orchestrator (forward-facing).
        const threadOf = this.ledger.listQuestions().find((q) => q.discord_message_id === m.channelId);
        if (threadOf && this.canNote(threadOf)) {
            await this.acks.seen(m);
            const problem = await this.addNote(threadOf.id, withAttachments(m.content.trim(), await this.attach(m)));
            if (problem)
                await this.acks.replyTo(m, problem);
            await this.acks.settle(m, problem ? FAILED : DONE);
            return;
        }
        const streamId = threadOf ? undefined : this.streamOfThread(m.channelId);
        if (streamId)
            return this.onStreamThreadMessage(m, streamId);
        if (m.channelId !== this.ids.orchestrator && m.channelId !== this.ids.inbox && !threadOf)
            return;
        const text = m.content.trim();
        if (!text && !m.attachments?.length)
            return;
        await this.acks.seen(m);
        const files = await this.attach(m);
        const replied = m.replyToId && m.channelId === this.ids.inbox ? this.ledger.listQuestions().find((q) => q.discord_message_id === m.replyToId) : undefined;
        const card = replied && (replied.status === "open" || this.canNote(replied)) ? replied : undefined;
        if (card) {
            // The words answer; the files go with the answer as a note, so "yes" plus a screenshot keeps both.
            const problem = await this.answerFromReply(card.id, text || attachmentLines(files));
            if (!problem && text && files.length)
                await this.addNote(card.id, attachmentLines(files));
            if (problem)
                await this.acks.replyTo(m, problem);
            await this.acks.settle(m, problem ? FAILED : DONE);
            return;
        }
        const sup = this.options.supervisor;
        if (!sup) {
            await this.acks.replyTo(m, "No supervisor is running, so no orchestrator reads this. Start Orchid with `orchid supervise`.");
            await this.acks.settle(m, FAILED);
            return;
        }
        if (!text && !files.length) {
            await this.acks.settle(m, FAILED);
            return;
        }
        this.relay(m, withAttachments(text, files), "new");
    }
    /**
     * The agent stopped (finished, failed, stalled, paused) before its next tool call took the
     * owner's notes: they go to the orchestrator instead, each followed to its answer like any
     * owner message, so 👀 turns ✅ only once someone has read it.
     */
    async passOnOwnerNotes(agentId) {
        const notes = takeOwnerNotes(this.ledger, agentId, "orchestrator");
        for (const n of notes) {
            const m = { channelId: n.channelId, id: n.messageId };
            if (!this.options.supervisor) {
                await this.acks.replyTo(m, `${agentId} stopped before it read this, and no orchestrator is running to pass it on.`);
                await this.acks.settle(m, FAILED);
                continue;
            }
            const about = n.about ? `, replying to its picture ${n.about}` : "";
            this.relay(m, `The owner wrote to ${agentId} in its stream's thread${about}, but ${agentId} stopped before it read it. They said: ${n.text}`, "new", n.text);
        }
    }
    /** The stream whose forum thread a channel is. */
    streamOfThread(channelId) {
        return this.ledger.listStreams().find((x) => this.ledger.getSetting(`forum:stream:${x.id}`) === channelId)?.id;
    }
    /**
     * The owner wrote in a stream's thread. A reply to an agent's picture goes to that agent, anything
     * else to the stream's editor (its one implementer), as the owner's note on its next tool call (the PostToolUse
     * hook; ✅ once it has it). With no agent at work there, the orchestrator gets it.
     */
    async onStreamThreadMessage(m, streamId) {
        const text = m.content.trim();
        if (!text && !m.attachments?.length)
            return;
        await this.acks.seen(m);
        const words = withAttachments(text, await this.attach(m));
        const ref = m.replyToId ? imagePostRef(this.ledger, m.replyToId) : undefined;
        const agent = ref ? this.ledger.listAgents().find((a) => a.id === ref.agent && a.status === "running") : activeEditor(this.ledger, streamId);
        if (agent) {
            this.options.supervisor?.captureOwnerPreference?.(discordActor(m.authorId, this.options.ownerId), text);
            queueOwnerNote(this.ledger, { agent: agent.id, text: words, channelId: m.channelId, messageId: m.id, ...(ref ? { about: ref.names.join(", ") } : {}) });
            return;
        }
        if (!this.options.supervisor) {
            await this.acks.replyTo(m, "No agent is working in this stream now, and no orchestrator is running to pass this on. Start Orchid with `orchid supervise`.");
            await this.acks.settle(m, FAILED);
            return;
        }
        const name = this.ledger.getStream(streamId)?.display_name ?? streamId;
        const about = ref ? `, replying to ${ref.agent}'s picture ${ref.names.join(", ")}` : "";
        this.relay(m, `The owner wrote in stream ${name}'s thread${about}. No agent is working there now. They said: ${words}`, "new", words);
    }
    /**
     * Save the owner's attachments into the project (src/discord/attachments.ts) and mark the
     * message 📎. Files over the size cap or that failed get one short reply; `quiet` (an edit)
     * says nothing again.
     */
    async attach(m, quiet = false) {
        if (!m.attachments?.length)
            return [];
        const r = await saveAttachments(this.client, this.options.project.paths.dir, m.id, m.attachments);
        if (quiet)
            return r.saved;
        if (r.saved.length)
            await this.client.addReaction?.(m.channelId, m.id, CLIP).catch(() => { });
        const problems = [r.tooBig.length ? tooBigReply(r.tooBig) : "", ...r.failed.map((f) => `Could not save ${f.name}: ${f.error}.`)].filter(Boolean);
        if (problems.length)
            await this.acks.replyTo(m, problems.join("\n"));
        return r.saved;
    }
    /** Relayed messages whose turn has not finished, kept across restarts. */
    get queue() {
        return new OwnerQueue(this.ledger);
    }
    /** Tickets of relayed messages still in this process; the rest of a relay's state is in the ledger. */
    tickets = new Map();
    /**
     * A relayed owner message, kept in the ledger (`relay:<message id>`, with `reply:<id>` for the
     * answer and `relay.latest:<channel>`), so an edit after a restart is still followed.
     */
    relayState(id) {
        const raw = this.ledger.getSetting(`relay:${id}`);
        return raw ? JSON.parse(raw) : undefined;
    }
    saveRelay(id, state) {
        this.ledger.setSetting(`relay:${id}`, JSON.stringify(state));
    }
    /**
     * Send the owner's words to the orchestrator and follow them to the answer. "new" posts the
     * answer as a reply; "revise" edits the earlier answer to this message in place.
     */
    relay(m, text, mode, original = text, restored = false) {
        const sup = this.options.supervisor;
        if (!sup)
            return;
        const since = this.ledger.lastEventId();
        // Its link first, so a task filed for it can name the request it serves (#595). Never on a card's own text.
        const card = m.channelId === this.ids.inbox;
        const url = card ? undefined : this.links.messageUrl(m.channelId, m.id);
        const linked = (t) => (url ? `[Their message: ${url}. A task they ask for in it is filed with --serves "request:${url}".]\n${t}` : t);
        // Never a question's card: its text is Orchid's, and a saved relay stands for the owner's own message (src/direction/serves.ts).
        // Saved before it is sent, so a task the turn files for it can already name it (#620).
        if (!card)
            this.saveRelay(m.id, { channelId: m.channelId, text: original, done: false });
        const ticket = sup.sendFromHuman(linked(text), true, restored ? null : m.content ?? null);
        if (!restored && !card)
            this.ledger.setSetting(`relay.latest:${m.channelId}`, m.id);
        if (!ticket)
            return;
        const seq = this.queue.add({ id: m.id, channelId: m.channelId, text, original, mode });
        this.tickets.set(m.id, { ...ticket, edit: (t, words) => ticket.edit(linked(t), words ?? null) });
        void this.acks.follow(m, ticket, mode === "new" && !restored ? this.queuedLine() : undefined, (reply) => this.postAnswer(m, reply, mode, since));
        void ticket.done.then((result) => {
            if (this.tickets.get(m.id)?.done === ticket.done)
                this.tickets.delete(m.id);
            // Orchid stopped before the turn finished: the entry stays, and the next start sends it again.
            if (result.stopped || this.stopping)
                return;
            this.queue.remove(m.id, seq);
            const r = this.relayState(m.id);
            if (r)
                this.saveRelay(m.id, { ...r, done: true });
        });
    }
    /**
     * Send again, in order, the owner's messages a restart cut off; one line says so. The saved
     * queue is never cleared here: each message is queued again first (its entry replaced, not
     * removed), and an entry goes only when its turn finishes, so a stop at any point loses nothing.
     */
    async restoreQueue() {
        if (!this.options.supervisor)
            return;
        const waiting = this.queue.list();
        if (!waiting.length)
            return;
        for (const w of waiting)
            this.relay({ id: w.id, channelId: w.channelId }, w.text, w.mode, w.original, true);
        await this.post("orchestrator", `Picked up after a restart: ${waiting.length} message${waiting.length === 1 ? "" : "s"} still waiting for the orchestrator.`);
    }
    /**
     * The orchestrator's answer in Discord. Question numbers become jump links, and questions it
     * asked in that turn are linked even when it did not say their number, each card linking back.
     * "[edit-last]" corrects its previous answer in place instead of adding one.
     */
    async postAnswer(m, reply, mode, since) {
        await this.sync(); // the turn's questions get their cards, so they can be linked
        const edit = /^\s*\[edit-last\]\s*/i.exec(reply);
        // A claim that work is fixed or landed carries its proof, or is rewritten (src/streams/claims.ts).
        const proved = proveClaims(this.ledger, edit ? reply.slice(edit[0].length) : reply, { commit: (sha) => this.links.commitUrl(sha) });
        let text = this.linkRefs(proved.text);
        const asked = [
            ...new Set(this.ledger
                .eventsSince(since)
                .filter((e) => e.kind === "question.asked" || e.kind === "question.updated")
                .map((e) => Number(e.kind === "question.asked" ? e.payload.question.id : e.payload.id))),
        ].filter((id) => this.ledger.getQuestion(id)?.status === "open");
        const unmentioned = asked.filter((id) => !new RegExp(`#${id}\\b`).test(reply));
        if (unmentioned.length)
            text += `\n-# Waiting on you: ${unmentioned.map((id) => this.questionLink(id)).join(", ")}`;
        const last = JSON.parse(this.ledger.getSetting(`discord.lastReply:${m.channelId}`) ?? "null");
        const earlier = this.ledger.getSetting(`reply:${m.id}`);
        let id;
        if (mode === "revise" && /^no change\.?$/i.test(reply.trim()))
            return;
        if ((edit && last) || (mode === "revise" && earlier)) {
            id = mode === "revise" && earlier ? earlier : last;
            const body = mode === "revise" ? `Updated for your edit:\n${text}` : text;
            try {
                await this.client.editMessage(m.channelId, id, body.slice(0, 2000));
            }
            catch {
                id = undefined;
            }
        }
        if (!id) {
            const sent = await this.client.send(m.channelId, text.slice(0, 2000), { replyTo: m.id });
            id = sent.id;
        }
        this.ledger.setSetting(`reply:${m.id}`, id);
        this.ledger.setSetting(`discord.lastReply:${m.channelId}`, JSON.stringify(id));
        for (const q of asked) {
            if (this.ledger.getSetting(`qsource:${q}`))
                continue;
            this.ledger.setSetting(`qsource:${q}`, JSON.stringify({ channel: m.channelId, message: id }));
            await this.redraw(this.ledger.getQuestion(q));
        }
    }
    questionLink(id) {
        return this.links.message(`#${id}`, this.ids.inbox, this.ledger.getQuestion(id)?.discord_message_id);
    }
    /** "question #14" and "#14" (an open or recent question) become jump links; "PR #3" and "issue #9" forge links. */
    linkRefs(text) {
        // Forge links first, so "issue #9" is never taken for question 9.
        return this.links
            .refs(text)
            .replace(/(^|[^\[\w])((?:question\s+)?#(\d+))\b(?!\])/gi, (all, pre, label, n) => {
            const q = this.ledger.getQuestion(Number(n));
            const url = q ? this.links.messageUrl(this.ids.inbox, q.discord_message_id) : undefined;
            return url ? `${pre}[${label}](<${url}>)` : all;
        });
    }
    /**
     * The owner edited a message Orchid relayed. Still waiting: the new text replaces it. Already
     * answered and their newest: the orchestrator revises its answer in place. Otherwise: a
     * correction, answered with a new message. Edits that do not change the text are ignored.
     */
    async onOwnerEdit(m) {
        if (!isFromOwner(m, this.options.ownerId))
            return;
        const r = this.relayState(m.id);
        // An active worker gets a note directly, without an orchestrator relay. Match the
        // original message, but only the authenticated edit supplies new preference text.
        const note = !r && this.streamOfThread(m.channelId) ? latestOwnerNote(this.ledger, m.channelId, m.id) : undefined;
        if ((r ?? note)?.channelId !== m.channelId)
            return;
        // The relayed text carries the files, so removing one is an edit like changing a word.
        const text = withAttachments(m.content.trim(), await this.attach(m, true));
        if (!text || text === (r ?? note)?.text)
            return;
        if (!r) {
            this.options.supervisor?.captureOwnerPreference?.(discordActor(m.authorId, this.options.ownerId), m.content);
            if (note && this.ledger.listAgents().some((a) => a.id === note.agent && a.status === "running"))
                queueOwnerNote(this.ledger, { ...note, text });
            return;
        }
        this.saveRelay(m.id, { ...r, text });
        if (this.tickets.get(m.id)?.edit(text, m.content)) {
            this.queue.edit(m.id, text);
            return;
        }
        await this.acks.again(m);
        const newest = this.ledger.getSetting(`relay.latest:${m.channelId}`) === m.id;
        // After a restart a message that was never answered is gone from the queue: it is answered as a correction.
        if (r.done && newest) {
            this.relay(m, `The owner edited their last message (you already answered it): ${text}\nRevise your answer. If you already acted on the old text, say what you changed or undid, or ask if undoing it is not safe. If your answer stands, reply only: No change.`, "revise", text);
        }
        else {
            this.relay(m, `${this.tickets.has(m.id) ? "The owner edited the message you are answering" : "The owner corrected an earlier message"}: ${text}`, "new", text);
        }
    }
    /** One line saying why a message waits and when the orchestrator reads it. */
    queuedLine() {
        const st = this.options.supervisor?.status();
        if (!st)
            return "";
        if (st.limit?.kind === "budget")
            return `Queued: Orchid is stopped at the API budget. The orchestrator reads this after /orchid resume, or at the new month <t:${Math.round(Date.parse(st.limit.resumeAt) / 1000)}:R>.`;
        if (st.limit)
            return `Queued: the usage limit is reached. The orchestrator reads this when it resets <t:${Math.round(Date.parse(st.limit.resumeAt) / 1000)}:R>.`;
        if (st.state === "paused")
            return "Queued: Orchid is paused. The orchestrator reads this after /orchid resume.";
        if (st.state === "halted" || st.state === "stopped")
            return "Queued: the orchestrator is stopped. It reads this after /orchid resume.";
        if (st.state === "clearing")
            return "Queued: the orchestrator is reloading. It reads this next.";
        const ahead = st.queuedMessages - 1;
        return ahead > 0
            ? `Queued: the orchestrator is mid-turn; it reads this after ${ahead} earlier message${ahead === 1 ? "" : "s"}.`
            : "Queued: the orchestrator is mid-turn; it reads this next.";
    }
    // ---- ledger -> Discord ------------------------------------------------------
    /** Process ledger events since the last sync. Safe to call at any time. */
    async sync() {
        if (this.syncing || this.stopping)
            return;
        this.syncing = true;
        if (Date.now() - this.archivedAt > 86_400_000) {
            this.archivedAt = Date.now();
            archiveOldAttachments(this.options.project.paths.dir);
            pruneAgentImages(this.ledger);
        }
        const run = this.syncOnce();
        this.inFlight = run;
        try {
            await run;
        }
        finally {
            this.syncing = false;
            this.inFlight = undefined;
        }
    }
    async syncOnce() {
        if (!actorRuns(this.ledger, configOrDefaults(this.options.project.paths.root), "discordSync"))
            return;
        const last = Number(this.ledger.getSetting("discord.lastEvent") ?? "0");
        for (const event of this.ledger.eventsSince(last)) {
            await this.handleEvent(event);
            this.ledger.setSetting("discord.lastEvent", String(event.id));
        }
        await this.offerMerges();
        await this.postInboxCards();
        await this.postUnsentQuestions();
        await this.closeDuePolls();
        await this.postDailyTally();
        await this.postWeeklyBugReport();
        await this.updateBoard();
        await this.updateStreamTags();
        await this.updateTaskTags();
        await this.closeChangeWindows();
        await this.updateWaiting();
        await this.traces.flush();
        await this.agentImages.flush();
    }
    async handleEvent(e) {
        const p = e.payload;
        switch (e.kind) {
            case "question.answered":
            case "question.cancelled":
                await this.closeQuestion(Number(p.id));
                break;
            case "question.updated":
                await this.refreshQuestion(Number(p.id));
                break;
            case "question.reminded":
                this.reminded.push(Number(p.id));
                break;
            case "actor.trace":
                if (p.to === "activity")
                    this.traces.add(String(p.line), Date.parse(e.ts));
                break;
            case "idle.entered":
            case "idle.left":
                await idleNotice(this.client, this.ledger, this.ids.alerts, e);
                break;
            case "agent.registered": {
                const a = p.agent;
                if (a.stream_id)
                    await this.postAsStream("activity", a, `${a.id} registered${a.task_id ? ` for ${a.task_id}` : ""}.`);
                else
                    await this.post("activity", `${a.id} (${a.role}) registered${a.task_id ? ` for ${a.task_id}` : ""}.`);
                break;
            }
            case "stream.added":
                await this.createStreamPost(p.stream);
                break;
            case "stream.updated":
                await this.onStreamUpdated(String(p.id), (p.to ?? {}));
                break;
            case "stream.links": {
                // GitHub sync found a stream's PR or filed its tasks' issues: the thread links them.
                const pr = p.pr;
                const issues = (p.issues ?? []);
                if (pr)
                    this.ledger.setSetting(`pr:${String(p.stream)}`, JSON.stringify(pr));
                const parts = [
                    ...(pr ? [`PR [#${pr.number}](<${pr.url}>)`] : []),
                    ...(issues.length ? [`issues ${issues.map((i) => `[#${i.number}](<${i.url}>) (${i.task})`).join(", ")}`] : []),
                ];
                await this.streamLine(String(p.stream), `On GitHub: ${parts.join(" · ")}.`);
                break;
            }
            case "model.changed":
                // Once per change: the ledger logs it only when the stream's model really changed (src/models/record.ts).
                await this.streamLine(String(p.stream), `Now on ${modelLabel(String(p.to))}, was ${modelLabel(String(p.from))}: ${sentence(String(p.why ?? p.reason))}${declineHold(p)}`);
                break;
            case "model.fallback":
                // A decline that went on with another model is a model.changed; this one ended the turn.
                if (p.to === null && p.stream)
                    await this.streamLine(String(p.stream), `${declinedText(String(p.from), p.category === null || p.category === undefined ? null : String(p.category))}, so its turn ended.${declineHold(p)}`);
                break;
            case FINISH_ROUNDS:
                await this.streamLine(String(p.stream), finishRoundsLine(p));
                break;
            case "stream.pr_merged":
                await this.streamLine(String(p.stream), `Merged PR #${String(p.pr)}${p.base ? ` into ${String(p.base)}` : ""}.`);
                break;
            case "stream.merged_locally":
                await this.post("orchestrator", `Merged stream ${this.streamName(String(p.stream))} into ${String(p.base)}.`);
                break;
            case "stream.merge_held": {
                const line = `Stream ${this.streamName(String(p.stream))} is not merged yet. ${String(p.why)}`;
                if (p.who === "owner") {
                    // Its id is what the pin links for the held merge (src/discord/waiting.ts); unsent, the push fallback still tells the owner.
                    const id = await this.sendTo("alerts", line);
                    if (id)
                        this.ledger.setSetting(SETTING_HELD_POST(String(p.stream)), id);
                    else
                        await this.post("alerts", line);
                }
                else
                    await this.streamLine(String(p.stream), p.who === "stream" ? `${line} The orchestrator has it fixed, then Orchid asks you again.` : line);
                break;
            }
            case "stream.land_waiting": {
                const why = (p.why ?? []);
                await this.streamLine(String(p.stream), `${p.pr ? `PR #${String(p.pr)}` : "The PR"} waits to merge: ${why.join(" ")}`);
                break;
            }
            case "inbox.duplicate":
                this.pendingInbox.set(String(p.task), String(p.like));
                break;
            case "stream.premerge_rounds":
                if (p.text)
                    await this.post("alerts", String(p.text).replace(/^Owner: /, ""));
                break;
            case TASK_RECOMMENDED:
                await this.onRecommended(String(p.task));
                break;
            case "task.admitted":
                await this.postAdmittedNotice(String(p.task), String(p.goal), String(p.parent), p.evidence ? String(p.evidence) : undefined);
                break;
            case "run.finished": {
                const task = p.task_id ? this.ledger.getTask(String(p.task_id)) : undefined;
                if (task?.stream_id) {
                    const ok = Number(p.exit_code) === 0;
                    await this.streamLine(task.stream_id, `${task.id}: ${String(p.kind)} run #${String(p.id)} ${ok ? "passed" : `failed (exit ${String(p.exit_code)})`}.`);
                }
                break;
            }
            case "agent.updated":
                await this.onAgentUpdated(String(p.id), (p.to ?? {}));
                break;
            case "task.added": {
                const t = p.task;
                if (t.status === "inbox") {
                    if (!this.pendingInbox.has(t.id))
                        this.pendingInbox.set(t.id, undefined);
                }
                else if (t.stream_id)
                    await this.streamLine(t.stream_id, `${t.id} added: ${t.title}`);
                else
                    await this.createTaskPost(t);
                break;
            }
            case "task.updated":
                await this.onTaskUpdated(String(p.id), (p.to ?? {}));
                break;
            case "image.posted":
                await this.postImage(p);
                break;
            case ARTIFACT_POSTED:
                await this.postArtifact(p);
                break;
            case IMAGE_SEEN:
                this.agentImages.add(p);
                break;
            case OWNER_NOTE_DELIVERED:
                // The agent has the owner's words: their message gets ✅. Passed on to the orchestrator, the relay settles it.
                if (p.to === "orchestrator")
                    break;
                for (const m of (p.messages ?? []))
                    await this.acks.settle({ channelId: m.channelId, id: m.messageId }, DONE);
                break;
            case BACKUP_FAILED:
                // A hook's snapshot failed: told once per place and cause (src/supervisor/sandboxing.ts snapshotFailed).
                await this.post("alerts", String(p.text ?? ""));
                break;
            case "worktree.orphan":
                await this.post("alerts", `Orphan worktree: ${p.path}${p.branch ? ` (${p.branch})` : ""}. No agent owns it. Orchid will not delete it; decide what to do.`);
                break;
            case EDIT_RESTORED: {
                // The check after an edit (src/authority/after-edit.ts) caught a change to the owner's part of a file.
                const what = p.kind === "purpose" ? "the purpose in ROADMAP.md" : p.kind === "config" ? "your keys in orchid.config.json" : String(p.rel);
                const by = p.agent ? ` (${String(p.agent)})` : "";
                await this.post("alerts", p.restored
                    ? `An agent's ${String(p.tool)}${by} changed ${what} at ${String(p.file)}. Orchid put the file back as it was ${String(p.restored)}${p.saved ? `; the agent's version is in ${String(p.saved)}` : ""}.`
                    : `An agent's ${String(p.tool)}${by} changed ${what} at ${String(p.file)}, and Orchid has no earlier version to put back. Check the file${p.saved ? `; the agent's version is also in ${String(p.saved)}` : ""}.`);
                break;
            }
            case "checkpoint":
                await this.post("activity", `Checkpoint ${p.id} saved (${p.source === "auto" ? "automatic" : "by the orchestrator"}).`);
                break;
            case "stream.not_now":
                await this.onNotNowDone(p);
                break;
            case SPIKE_BUDGET_REACHED: {
                // One line, once per spike: the agent was told; nothing was stopped (#136).
                const b = (p.budget ?? {});
                if (p.stream)
                    await this.streamLine(String(p.stream), `Spike ${String(p.task)} reached its budget (${String(b.minutes)} minutes or ${String(b.toolCalls)} tool calls). ${String(p.agent)} was told to record its finding and stop; nothing was stopped.`);
                break;
            }
            case "maintenance.report":
                await this.post("activity", String(p.text ?? ""));
                break;
        }
    }
    async onAgentUpdated(id, to) {
        if (!to.status)
            return;
        if (to.status !== "running" && to.status !== "queued")
            await this.passOnOwnerNotes(id);
        const agent = this.ledger.getAgent(id);
        if (agent?.stream_id) {
            const said = to.last_summary ?? agent.last_summary;
            const line = {
                running: `started ${agent.task_id ?? ""}`.trim() + ".",
                done: `${agent.task_id && this.ledger.getTask(agent.task_id)?.status?.match(/^(paused|blocked)$/) ? "stopped before finishing" : "finished"} ${agent.task_id ?? ""}${said ? `: ${said}` : "."}`,
                blocked: `is blocked${said ? `: ${said}` : "."}`,
                stalled: `stalled${said ? `: ${said}` : "."}`,
                failed: `failed${said ? `: ${said}` : "."}`,
                paused: "paused for the usage limit.",
            };
            const text = line[to.status];
            if (text) {
                // A handoff shows as one line in the stream's thread, and in #activity under the stream's name.
                await this.streamLine(agent.stream_id, `${agent.kind} ${agent.id} ${text}`);
                // A failure that escalated has one notice, its question card (#285 F6).
                const failure = to.status === "failed" || to.status === "stalled";
                // So does one a cause in the machine ended: the cause's question is its notice (#500).
                if (!(failure && (this.escalated(agent.task_id) || endedByEnvironment(this.ledger, agent))))
                    await this.postAsStream(failure ? "alerts" : "activity", agent, `${agent.id} ${text}`);
                return;
            }
        }
        // Prefer the summary from this change; the agent may have moved on since.
        const text = to.last_summary ?? agent?.last_summary;
        const summary = text ? `: ${text}` : "";
        switch (to.status) {
            case "running":
                await this.post("activity", `${id} started${agent?.task_id ? ` on ${agent.task_id}` : ""}.`);
                break;
            case "done":
                await this.post("activity", `${id} finished${summary}`);
                break;
            case "blocked":
                await this.post("inbox", `${id} is blocked${summary}`);
                break;
            case "stalled":
                await this.post("inbox", `${id} is stalled: it was running but its session is gone.${agent?.worktree_path ? ` Worktree: ${agent.worktree_path}` : ""}`);
                break;
            case "failed":
                if (!this.escalated(agent?.task_id) && !(agent && endedByEnvironment(this.ledger, agent)))
                    await this.post("alerts", `${id} failed${summary}`);
                break;
            case "abandoned":
                // A restart or a pause: the task goes on, and its own line says so.
                if (!text?.startsWith("Interrupted by "))
                    await this.post("alerts", `${id} was abandoned${summary}`);
                break;
        }
    }
    /** An agent's picture, with a caption Orchid writes: who sent it, for which task, and their one-line note. */
    async postImage(img) {
        const task = img.task ? this.ledger.getTask(img.task) : undefined;
        const stream = img.stream ? this.ledger.getStream(img.stream) : undefined;
        const from = [stream?.display_name, img.agent].filter(Boolean).join(" · ");
        const about = task ? ` on ${this.taskName(task)}` : "";
        const head = img.question ? `Picture for question #${img.question}` : `Picture${from ? ` from ${from}` : ""}${about}`;
        const text = `${head}${img.caption ? `: ${img.caption}` : "."}`.slice(0, 1900);
        const file = { path: img.file, name: img.name };
        try {
            if (!this.client.sendFile) {
                await this.post("activity", `${text} (this chat client cannot upload files; it is at ${img.file})`);
                return;
            }
            if (img.question) {
                await this.client.sendFile(this.ids.inbox, text, file);
                return;
            }
            const thread = img.stream ? await this.streamThread(img.stream) : undefined;
            if (thread && this.client.postFileInThread)
                await this.client.postFileInThread(thread, text, file);
            else
                await this.client.sendFile(this.ids.orchestrator, text, file);
        }
        catch (err) {
            console.error("uploading an image failed:", err.message);
            await this.post("alerts", `Could not upload image ${img.id} (${img.name}): ${err.message}. It is at ${img.file}.`);
        }
    }
    /**
     * A spike's artifact (#136), in the spike's thread with its note. Over the server's upload limit
     * (or refused by Discord as too large) it is gzipped once; if that does not fit either, the
     * thread gets its path and size (and the preview, when there is one) and #alerts tells the owner
     * once. The record is the stream notes; this is only the view.
     */
    async postArtifact(a) {
        const task = this.ledger.getTask(a.task);
        const head = `${a.agent ?? "Orchid"} shared \`${a.name}\`${a.revision > 1 ? ` (revision ${a.revision})` : ""} for ${task ? this.taskName(task) : a.task}: ${a.note}`.slice(0, 1700);
        const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
        try {
            const thread = await this.streamThread(a.stream);
            if (!thread || !this.client.postFilesInThread) {
                await this.post("activity", `${head} (no thread to upload it to; it is at ${a.file})`);
                return;
            }
            const limit = await this.client.uploadLimit?.(thread).catch(() => undefined);
            const fits = (bytes) => limit === undefined || bytes <= limit;
            const upload = async (file, text) => {
                try {
                    await this.client.postFilesInThread(thread, text, [file]);
                    return true;
                }
                catch (err) {
                    if (/too large|entity|\b413\b|40005/i.test(err.message))
                        return false;
                    throw err;
                }
            };
            if (!a.kept && fits(a.bytes) && (await upload({ path: a.file, name: a.name }, head)))
                return;
            if (!a.kept && !COMPRESSED.test(a.name)) {
                const gz = gzipCopy(a.file);
                if (fits(gz.bytes) && (await upload({ path: gz.file, name: `${a.name}.gz` }, `${head}\nCompressed to ${a.name}.gz (${mb(gz.bytes)}) to fit Discord's upload limit.`)))
                    return;
            }
            const kept = `\`${a.name}\` is too large to upload (${mb(a.bytes)}${limit !== undefined ? `; the limit here is ${mb(limit)}` : ""}), so it stays on this machine: ${a.file}`;
            const previewed = a.preview && fits(a.preview.bytes) ? await upload({ path: a.preview.file, name: a.preview.name }, `${head}\n${kept}\nA smaller preview is attached.`) : false;
            if (!previewed)
                await this.streamLine(a.stream, `${head}\n${kept}${a.preview ? ` The preview (${a.preview.name}) did not fit either.` : ""}`);
            await this.post("alerts", `Spike ${a.task}: ${kept}.`);
        }
        catch (err) {
            console.error("uploading an artifact failed:", err.message);
            await this.post("alerts", `Could not upload ${a.name} for spike ${a.task}: ${err.message}. It is at ${a.file}.`);
        }
    }
    // ---- #orchestrator: the feed and the board --------------------------------------------
    streamName(id) {
        return this.ledger.getStream(id)?.display_name || id;
    }
    /** A task by name, for people: "**Add sum.js** (M1)". */
    taskName(t) {
        return `**${t.title}** (${t.issue ? this.links.issue(t.issue, t.id) : t.id})`;
    }
    /**
     * One short line in #orchestrator per event that matters to the owner, written by Orchid from
     * the ledger, never by the model: a task started, finished, got blocked or paused. Each start
     * gets exactly this one line, pointing at the board for what the worker is doing, also while
     * the orchestrator answers an owner message: that answer is about the owner's message (#635).
     */
    async feedLine(task, status) {
        // A task blocked with its own open question has one notice: that question's card (#285 F6).
        if ((status === "blocked" && this.escalated(task.id)) || taskWaitsFor(this.ledger, task).length)
            return;
        // A task a cause in the machine holds has one notice for the cause (its question) and shows the
        // cause on its own thread and the board: no feed line, and no 🔁 that would start into it (#500).
        if (taskHold(this.ledger, task.id))
            return;
        const spike = isSpikeTask(this.ledger, task.id);
        // The last open task of a stream that lands: the stream's merge post is the one notice (offerMerges).
        if (status === "done" && !spike && task.stream_id && this.ledger.streamTasks(task.stream_id).every((t) => t.id === task.id || t.status === "done" || t.status === "dropped"))
            return;
        const stream = task.stream_id ? (this.ledger.getStream(task.stream_id)?.display_name ?? task.stream_id) : undefined;
        // A stream named as its task is said once.
        const where = stream && stream !== task.id && stream !== task.title ? ` in ${stream}` : "";
        const line = {
            running: `Started ${this.taskName(task)}${where}. ${this.boardLink("The board")} shows what its worker is doing.`,
            done: spike ? `Explored: ${this.taskName(task)}${where}. It is a spike: nothing lands, and its finding is in the stream notes.` : `Built: ${this.taskName(task)}${where}, not landed yet.`,
            // Nothing is posted to #alerts for a blocked task, so the line does not point there (#500).
            blocked: `Blocked: ${this.taskName(task)}${where}.`,
            paused: `Paused: ${this.taskName(task)}${where}.`,
        };
        const said = line[status];
        if (!said)
            return;
        if (status === "blocked" || status === "paused")
            await this.postWithShortcut(`${said} React 🔁 to retry it.`, "🔁", { action: "retry", task: task.id });
        else
            await this.post("orchestrator", said);
    }
    /**
     * Each finished stream's one post in #orchestrator: Orchid merges its PR, or asks the owner. Read
     * from the ledger as it stands, not from the event that finished it: the worker's turn may
     * outlast its last task, and the stream waits for a merge only once its editor is gone (#609).
     * The owner's ✅ says yes to the commit named, which its checks passed on, and to no later one.
     */
    async offerMerges() {
        for (const stream of this.ledger.listStreams()) {
            if (!awaitingMerge(this.ledger, stream) || isSpikeStream(this.ledger, stream) || !this.ledger.streamTasks(stream.id).some((t) => t.status === "done"))
                continue;
            const sha = builtCommit(this.ledger, this.options.project.paths.root, stream.id);
            const offered = `merge.offered:${stream.id}`;
            if (this.ledger.getSetting(offered) === (sha ?? "none"))
                continue;
            const retry = this.mergeRetry.get(stream.id);
            if (retry && Date.now() < retry.at)
                continue;
            const pr = JSON.parse(this.ledger.getSetting(`pr:${stream.id}`) ?? "null");
            const thread = this.ledger.getSetting(`forum:stream:${stream.id}`);
            const head = `Stream ${thread ? this.links.thread(stream.display_name, thread) : stream.display_name} has finished all its tasks and waits to be merged (branch ${stream.branch ?? "?"}${pr ? `, ${this.links.pr(pr.number)}` : ""}). Its slot is free.`;
            // Where streams land through PRs, Orchid merges them itself (src/streams/land.ts): nothing to ask.
            const how = this.landing();
            // A review of its tasks is not over (#710): asked once it is. The board says what it waits for.
            if (how === "local" && this.reviewOf(stream))
                continue;
            let post;
            if (how === "pr")
                post = await this.sendOrchestrator(`${head} Orchid merges its PR once the checks are green.`);
            else if (how === "hand")
                post = await this.sendOrchestrator(`${head} Orchid found no CI to wait for, so the orchestrator merges its PR. To merge on this machine without PRs, set merge.requirePr to false.`);
            else if (sha)
                post = await this.postWithShortcut(`${head} React ✅ and Orchid merges commit ${sha.slice(0, 7)} into main.`, "✅", { action: "merge", stream: stream.id, sha });
            else
                post = await this.sendOrchestrator(`${head} Orchid can't merge it yet. ${unbuiltText(this.ledger, stream.id)}`);
            // One Discord did not take is offered again, after 2 s, then twice as long each time up to 5 min (one error logged per try);
            // one it took is what the pin links (src/discord/waiting.ts).
            if (!post) {
                const wait = Math.min((retry?.wait ?? 1000) * 2, MERGE_RETRY_MAX_MS);
                this.mergeRetry.set(stream.id, { at: Date.now() + wait, wait });
                continue;
            }
            this.mergeRetry.delete(stream.id);
            this.ledger.setSetting(SETTING_MERGE_POST(stream.id), post);
            this.ledger.setSetting(offered, sha ?? "none");
        }
    }
    /**
     * Reactions are never a way to answer questions; they are two fixed shortcuts on Orchid's own
     * posts: ✅ on "waits to be merged" has Orchid merge it into main, 🔁 on "Blocked"/"Paused"
     * puts the task back to ready. Orchid adds the emoji itself, so it is one tap.
     */
    async postWithShortcut(text, emoji, shortcut) {
        const id = await this.sendOrchestrator(text, false);
        if (!id)
            return undefined;
        this.ledger.setSetting(`react:${id}`, JSON.stringify({ ...shortcut, emoji, text }));
        await this.client.addReaction?.(this.ids.orchestrator, id, emoji).catch(() => { });
        return id;
    }
    /** One message in #orchestrator: its id, or undefined when Discord did not take it. */
    sendOrchestrator(text, linkRefs = true) {
        return this.sendTo("orchestrator", linkRefs ? this.links.refs(text) : text);
    }
    /** One message: its id, or undefined when Discord did not take it. */
    async sendTo(channel, text) {
        try {
            return (await this.client.send(this.ids[channel], text)).id;
        }
        catch (err) {
            console.error(`Discord send to #${this.names[channel]} failed:`, err.message);
            return undefined;
        }
    }
    async onReaction(r) {
        if (r.userId !== this.options.ownerId || r.channelId !== this.ids.orchestrator)
            return;
        const raw = this.ledger.getSetting(`react:${r.messageId}`);
        if (!raw)
            return;
        const shortcut = JSON.parse(raw);
        if (r.emoji !== shortcut.emoji)
            return;
        this.ledger.setSetting(`react:${r.messageId}`, undefined); // one use
        // The post's own edit is the confirmation; nothing new is posted.
        let badge;
        if (shortcut.action === "merge") {
            this.ledger.setSetting(SETTING_MERGE_POST(shortcut.stream), undefined);
            const stream = this.ledger.getStream(shortcut.stream);
            if (!stream || stream.status === "merged" || stream.status === "dropped")
                return;
            // The stream went on since this post, or the post is from before posts named a commit: the newer post asks.
            if (!shortcut.sha || builtCommit(this.ledger, this.options.project.paths.root, stream.id) !== shortcut.sha) {
                if (shortcut.text)
                    await this.client.editMessage(this.ids.orchestrator, r.messageId, `${shortcut.text}\n\nNot merged: the stream has newer work. React on its newer post instead.`).catch(() => { });
                return;
            }
            approveLanding(this.ledger, stream.id, shortcut.sha);
            badge = "✅ Approved. Orchid merges it into main.";
        }
        else {
            const task = this.ledger.getTask(shortcut.task);
            if (!task || (task.status !== "blocked" && task.status !== "paused"))
                return;
            // Held by a cause in the machine (#500): a retry would start into it. It comes back through the cause's re-check.
            const hold = taskHold(this.ledger, task.id);
            if (hold) {
                if (shortcut.text)
                    await this.client.editMessage(this.ids.orchestrator, r.messageId, `${shortcut.text}\n\nNot retried: ${statusLabel(this.ledger, task, this.hookCommand())}.`).catch(() => { });
                return;
            }
            this.ledger.updateTask(task.id, { status: "ready" });
            this.ledger.logEvent("task.retry_requested", { task: task.id, via: "discord" }, "owner");
            this.options.project.snapshot();
            badge = "🔁 Ready again.";
        }
        if (shortcut.text)
            await this.client.editMessage(this.ids.orchestrator, r.messageId, `${shortcut.text}\n\n${badge}`).catch(() => { });
        if (shortcut.action === "merge")
            this.options.onMergeApproved?.();
        await this.sync();
    }
    /** The review of its tasks that holds the owner's merge of a finished stream (#710): none where streams land through PRs. */
    reviewOf(stream) {
        const root = this.options.project.paths.root;
        const config = configOrDefaults(root);
        return ownerLands(root, config) ? reviewHold(this.ledger, stream.id, config) : undefined;
    }
    inReview = (stream) => !!this.reviewOf(stream);
    /** A stream's state tag (src/discord/forum-tags.ts). */
    streamState(stream) {
        return streamState(this.ledger, stream, this.inReview);
    }
    /** Re-tag posts whose tags differ from their state: every sync, and so a backfill on start. */
    async updateStreamTags() {
        if (!this.forum)
            return;
        const waiting = tasksWaitingOnOwner(this.ledger);
        for (const stream of this.ledger.listStreams()) {
            const thread = this.ledger.getSetting(`forum:stream:${stream.id}`);
            if (!thread)
                continue;
            await this.retag(thread, `forum:stream:tag:${stream.id}`, streamTags(this.ledger, stream, this.inReview, waiting));
        }
    }
    async updateTaskTags() {
        if (!this.forum)
            return;
        const waiting = tasksWaitingOnOwner(this.ledger);
        for (const task of this.ledger.listTasks()) {
            const thread = this.ledger.getSetting(`forum:${task.id}`);
            // A task that moved into a stream's thread keeps its archived post untagged.
            if (!thread || this.ledger.getSetting(`forum:${task.id}:moved`))
                continue;
            await this.retag(thread, `forum:tag:${task.id}`, taskTags(this.ledger, task, waiting));
        }
    }
    /**
     * Set a post's tags when they differ from what was last set. A deleted post is never tried
     * again (recorded as gone); an archived or locked thread, or one the bot may not edit, waits
     * TAG_BACKOFF_MS before the next try, instead of failing on every sync.
     */
    async retag(thread, key, names) {
        const want = names.join(",");
        if (this.ledger.getSetting(key) === want)
            return;
        const stopKey = `forum:tagstop:${thread}`;
        const stopped = this.ledger.getSetting(stopKey);
        if (stopped === "gone" || (stopped && Date.now() - Date.parse(stopped) < TAG_BACKOFF_MS))
            return;
        try {
            await this.client.setPostTags(thread, tagIdsFor(this.forum.tags, names));
            this.ledger.setSetting(key, want);
            if (stopped)
                this.ledger.setSetting(stopKey, undefined);
        }
        catch (err) {
            const { code, status } = discordError(err);
            if (code === DISCORD_ERRORS.unknownChannel)
                this.ledger.setSetting(stopKey, "gone");
            else if (code === DISCORD_ERRORS.archivedThread || status === 403)
                this.ledger.setSetting(stopKey, new Date().toISOString());
            console.error("tagging a forum post failed:", err.message);
        }
    }
    /** The command name the owner runs Orchid by, for what a status tells them to run (#500). */
    hookCommand() {
        try {
            return loadConfig(this.options.project.paths.root).hookCommand;
        }
        catch {
            return "orchid";
        }
    }
    /**
     * The board: one message in #orchestrator, edited in place (and pinned when the bot may).
     * `live` false leaves out what each worker is doing this minute.
     */
    /** A worker's line in Discord: its time a relative timestamp (or none), its questions jump links. */
    workerText(w, time = true) {
        return workerLine(w, (at) => (time ? `<t:${Math.floor(Date.parse(at) / 1000)}:R>` : ""), (id) => this.links.message(`#${id}`, this.ids.inbox, this.ledger.getQuestion(id)?.discord_message_id));
    }
    /** A jump link to the board, the pinned message in #orchestrator that says what each worker does. */
    boardLink(label) {
        return this.links.message(label, this.ids.orchestrator, this.ledger.getSetting("discord.boardMessage"));
    }
    /** The config behind a list of the project's state; one that does not load is named in `problem` (#432). */
    shownConfig(problem) {
        return configOrDefaults(this.options.project.paths.root, (text) => problem.push(`⚠️ ${text} Until it loads, limits shown here are Orchid's defaults, not yours.`));
    }
    boardText(live = true) {
        const problem = [];
        const config = this.shownConfig(problem);
        const tasks = this.ledger.listTasks();
        const streams = this.ledger.listStreams().filter((x) => x.status !== "merged" && x.status !== "dropped");
        const budget = usageBudget(this.ledger, config);
        const holding = streams.filter((x) => holdsSlot(this.ledger, x)).length;
        // What holds work back, and the spend-freely switch while it is on, in the shared words (usage-hold.ts, #232).
        const lines = [`**Orchid board**${this.label}`, ...problem, `Stream slots: ${holding} of ${budget.cap} in use${budget.cap !== config.maxStreams ? ` (your cap is ${config.maxStreams})` : ""}.`, ...holdLines(budget, config.usage, config.hookCommand), ...pressureLines(integrationPressure(this.ledger, config))];
        const idle = this.idleLine(config);
        if (idle)
            lines.push(idle);
        const workers = workerStatuses(this.ledger);
        const worker = (w) => {
            const said = live ? w : { ...w, detail: w.state === "working" ? undefined : w.detail };
            return `- ${this.workerText(said, live || w.state !== "working")}`;
        };
        for (const x of streams) {
            const mine = tasks.filter((t) => t.stream_id === x.id && t.status !== "dropped");
            const current = mine.find((t) => t.status === "running" || t.status === "verifying") ?? mine.find((t) => t.status === "blocked" || t.status === "paused");
            const state = awaitingMerge(this.ledger, x)
                ? `built, ${this.reviewOf(x)?.why ?? waitLabel(this.ledger, x)}`
                : current && taskHold(this.ledger, current.id)
                    ? `${this.taskName(current)} ${statusLabel(this.ledger, current, config.hookCommand)}`
                    : current
                        ? `${current.status === "verifying" ? "checking" : current.status === "running" ? "working on" : current.status} ${this.taskName(current)}`
                        : activeEditor(this.ledger, x.id)
                            ? "working"
                            : "idle";
            // The model as a badge (#256), only while something works in the stream.
            const model = streamModel(this.ledger, x.id);
            lines.push(`- **${x.display_name}**${model ? ` \`${modelLabel(model.model)}\`` : ""}: ${state}. ${progressLine(this.ledger, mine)}.`, ...workers.filter((w) => w.agent.stream_id === x.id).map((w) => `  ${worker(w)}`));
        }
        lines.push(...workers.filter((w) => !streams.some((x) => x.id === w.agent.stream_id)).map(worker));
        if (!streams.length)
            lines.push("- No streams open.");
        const loose = tasks.filter((t) => !t.stream_id);
        const ready = loose.filter((t) => t.status === "ready" || t.status === "paused");
        if (ready.length)
            lines.push(`Up next: ${ready.slice(0, 4).map((t) => this.taskName(t)).join(", ")}${ready.length > 4 ? ` and ${ready.length - 4} more` : ""}.`);
        const planned = loose.filter((t) => t.status === "planned").length;
        const inbox = loose.filter((t) => t.status === "inbox").length;
        const questions = this.waitingCount();
        const rest = [planned ? `${planned} being planned` : "", inbox ? `${inbox} in the inbox` : "", questions ? `${questions} ${this.links.message("waiting on you", this.ids.inbox, this.ledger.getSetting("discord.waitingMessage"))}` : ""].filter(Boolean);
        if (rest.length)
            lines.push(`${rest.join(", ")}.`.replace(/^./, (c) => c.toUpperCase()));
        const warnings = warningLine(this.ledger);
        if (warnings)
            lines.push(warnings);
        const taken = recommendationLine(this.ledger.listQuestions("answered"));
        if (taken)
            lines.push(taken);
        const aim = precisionBadge(precision(this.ledger));
        if (aim)
            lines.push(`Orchid-found work: ${aim}`);
        return lines.join("\n");
    }
    /** Since when nothing has run, and what the board says of it (worked out every IDLE_MS, as it reads git and the account). */
    idleNow;
    /** The board's line while the orchestrator is idle with approved work to do, and has not asked the owner something. */
    idleLine(config) {
        const sup = this.options.supervisor?.status();
        const asked = () => this.ledger.listQuestions("open").some((q) => !q.agent_id?.includes(":") && this.ledger.getAgent(q.agent_id ?? "")?.role !== "worker");
        const works = () => this.ledger.listAgents({ active: true }).some((a) => a.role === "worker" && a.status === "running");
        if (sup?.state !== "running" || sup.turnActive || sup.queuedMessages || works() || asked())
            return void (this.idleNow = undefined);
        const now = Date.now();
        const idle = (this.idleNow ??= { since: now });
        if (now - idle.since >= IDLE_MS && now - (idle.looked ?? 0) >= IDLE_MS) {
            const work = idleWork(this.ledger, config, this.options.project.paths.dir, this.options.project.paths.root);
            idle.looked = now;
            idle.line = work && `**Orchid is idle, and approved work waits**: ${"task" in work ? this.taskName(work.task) : `stream ${work.stream.display_name}`}.`;
        }
        return idle.line;
    }
    /** The board last posted, without what each worker is doing, and when. */
    boardSettled;
    async updateBoard() {
        const text = this.boardText();
        if (this.ledger.getSetting("discord.boardText") === text)
            return;
        const id = this.ledger.getSetting("discord.boardMessage");
        // Workers act every few seconds: that alone edits the board only every BOARD_EDIT_MS, well inside Discord's rate limit.
        const settled = this.boardText(false);
        if (id && this.boardSettled?.text === settled && Date.now() - this.boardSettled.at < BOARD_EDIT_MS)
            return;
        // Discord refuses a longer message, and with it every later edit: room is left for the two lines below.
        const [shown, ...rest] = splitMessage(text, MAX_MESSAGE - 100);
        const more = rest.join("\n").split(LINE_BREAK).length;
        const stamped = `${shown}${rest.length ? `\n…and ${more} more line${more === 1 ? "" : "s"}: /orchid streams lists every stream.` : ""}\n-# Updated <t:${Math.floor(Date.now() / 1000)}:R>`;
        try {
            if (id) {
                await this.client.editMessage(this.ids.orchestrator, id, stamped);
            }
            else {
                const msg = await this.client.send(this.ids.orchestrator, stamped);
                this.ledger.setSetting("discord.boardMessage", msg.id);
                await this.client.pinMessage?.(this.ids.orchestrator, msg.id).catch(() => { });
            }
            this.ledger.setSetting("discord.boardText", text);
            this.boardSettled = { text: settled, at: Date.now() };
        }
        catch (err) {
            // Posted anew next time only once this one can't be edited; after any other failure it is edited again.
            if (id && cantEdit(err))
                this.ledger.setSetting("discord.boardMessage", undefined);
            console.error("updating the board failed:", err.message);
        }
    }
    // ---- questions ----------------------------------------------------------------
    /** Question ids reminded in this sync: one ping for them together, once each. */
    reminded = [];
    /** Where a question comes from, linked: the asking agent's stream thread and task issue. */
    questionFrom(q) {
        const agent = q.agent_id ? this.ledger.getAgent(q.agent_id) : undefined;
        const taskId = agent?.task_id ?? (q.agent_id?.includes(":") ? q.agent_id.slice(q.agent_id.indexOf(":") + 1) : undefined);
        const task = taskId ? this.ledger.getTask(taskId) : undefined;
        const streamId = agent?.stream_id ?? task?.stream_id;
        const stream = streamId ? this.ledger.getStream(streamId) : undefined;
        const thread = stream ? this.ledger.getSetting(`forum:stream:${stream.id}`) : undefined;
        const parts = [
            stream ? (thread ? this.links.thread(stream.display_name, thread) : stream.display_name) : undefined,
            agent ? agent.id : q.agent_id && !q.agent_id.includes(":") ? q.agent_id : undefined,
            task ? `on ${this.taskName(task)}` : undefined,
        ].filter(Boolean);
        return parts.length ? parts.join(" · ") : undefined;
    }
    pollState(id) {
        return JSON.parse(this.ledger.getSetting(`poll:${id}`) ?? "null");
    }
    changeWindowMs() {
        return configOrDefaults(this.options.project.paths.root).questions.changeWindowMinutes * 60_000;
    }
    noteWindowMs() {
        return configOrDefaults(this.options.project.paths.root).questions.noteWindowMinutes * 60_000;
    }
    canNote(q) {
        return noteable(q, this.noteWindowMs(), Date.now());
    }
    canChange(q) {
        return changeable(q, this.changeWindowMs(), Date.now());
    }
    changing(id) {
        return this.ledger.getSetting(`qchange:${id}`) === "1";
    }
    /** The buttons an answered card shows, as drawn last: "change,note", "note" or "". */
    windowsOf(q) {
        return [this.canChange(q) ? "change" : "", this.canNote(q) ? "note" : ""].filter(Boolean).join(",");
    }
    /** Cards whose change or note window has passed lose that button. */
    async closeChangeWindows() {
        for (const q of this.ledger.listQuestions("answered")) {
            const drawn = this.ledger.getSetting(`qwin:${q.id}`);
            if (drawn === undefined || drawn === this.windowsOf(q))
                continue;
            if (!this.canChange(q))
                this.ledger.setSetting(`qchange:${q.id}`, undefined);
            await this.redraw(q);
        }
    }
    /** Where a question's whole text was posted when it is too long for its card (sendQuestion): how many messages above the card. */
    partsKey = (id) => `qparts:${id}`;
    /** The card, and whether it had to leave the question's text out to fit one message. */
    card(q) {
        const whole = this.wholeCard(q);
        if (whole.length <= MAX_MESSAGE)
            return { text: whole, cut: false };
        const parts = Number(this.ledger.getSetting(this.partsKey(q.id)) ?? 0);
        const where = parts ? `is in the ${parts === 1 ? "message" : `${parts} messages`} just above. Read ${parts === 1 ? "it" : "them"} before you answer.` : `is shown by \`orchid question show ${q.id}\`.`;
        const short = `${cardLead(q.text)}\n\n**The whole request is too long for this card:** it ${where}`;
        return { text: this.wholeCard({ ...q, text: short }), cut: true };
    }
    cardText(q) {
        return this.card(q).text;
    }
    wholeCard(q) {
        const note = [
            this.pollState(q.id)?.closed && q.status === "open" ? "The poll closed with no votes, so nothing was picked. Pick below, or answer later." : "",
            this.ledger.getSetting(`qnote:${q.id}`) ?? "",
        ]
            .filter(Boolean)
            .join("\n");
        const raised = JSON.parse(this.ledger.getSetting(`qsource:${q.id}`) ?? "null");
        return questionText(q, {
            label: this.label,
            from: this.questionFrom(q),
            note: note || undefined,
            changing: this.changing(q.id),
            changedFrom: this.ledger.getSetting(`qchanged:${q.id}`),
            raisedIn: raised ? this.links.message("raised here", raised.channel, raised.message) : undefined,
        });
    }
    cardButtons(q) {
        if (q.status === "answered") {
            const windows = this.windowsOf(q);
            this.ledger.setSetting(`qwin:${q.id}`, windows || undefined);
        }
        return questionButtons(q, !!this.pollState(q.id)?.closed, this.changing(q.id), this.canChange(q), this.canNote(q));
    }
    /** Redraw a question's card from the ledger. */
    async redraw(q) {
        if (!q.discord_message_id || q.discord_message_id === "push-fallback")
            return;
        await this.client.editMessage(this.ids.inbox, q.discord_message_id, this.cardText(q), this.cardButtons(q)).catch((err) => console.error("updating question message failed:", err.message));
    }
    /** Post a question with the one control its type maps to (src/ledger/questions.ts). */
    async sendQuestion(q) {
        const widget = widgetFor(q);
        this.ledger.setSetting(this.partsKey(q.id), undefined);
        if (this.card(q).cut) {
            const parts = splitFenced(q.text, MAX_MESSAGE - 60);
            for (const [i, part] of parts.entries())
                await this.client.send(this.ids.inbox, `**Question #${q.id}**, whole request, ${i + 1} of ${parts.length}:\n${part}`);
            this.ledger.setSetting(this.partsKey(q.id), String(parts.length));
        }
        if (widget === "select" && this.client.sendWithSelect) {
            return this.client.sendWithSelect(this.ids.inbox, this.cardText(q), { id: `q:${q.id}:select`, placeholder: "Choose…", options: selectOptions(q) });
        }
        if (widget === "poll" && this.client.sendPoll) {
            const card = await this.client.send(this.ids.inbox, this.cardText(q));
            const hours = Math.max(1, Math.ceil((Date.parse(q.expires_at ?? "") - Date.now()) / 3_600_000) || 24);
            const poll = await this.client.sendPoll(this.ids.inbox, `#${q.id}: ${q.text}`.slice(0, 300), q.options, hours, q.multi);
            this.ledger.setSetting(`poll:${q.id}`, JSON.stringify({ card: card.id, poll: poll.id }));
            return card;
        }
        // Buttons, and the fallback for a client without dropdowns or polls (first four options; /orchid answer for the rest).
        return this.client.sendWithButtons(this.ids.inbox, this.cardText(q), this.cardButtons(q));
    }
    async postUnsentQuestions() {
        for (const q of this.ledger.listQuestions("open")) {
            if (q.discord_message_id)
                continue;
            try {
                const msg = await this.sendQuestion(q);
                this.ledger.setQuestionMessage(q.id, msg.id);
            }
            catch (err) {
                // Mark it so the push goes out once, not on every poll.
                this.ledger.setQuestionMessage(q.id, "push-fallback");
                if (this.notifier) {
                    await this.notifier.push(`Orchid${this.label}: question #${q.id}`, q.text).catch(() => { });
                }
                console.error("posting question failed:", err.message);
            }
        }
    }
    /**
     * One question per decision: an asker restated or re-asked an open question, and the ledger
     * updated it. Edit its card in place; a card whose control changed kind (a dropdown or a poll)
     * is marked replaced and posted again, so one live card remains.
     */
    async refreshQuestion(id) {
        const q = this.ledger.getQuestion(id);
        if (!q || q.status !== "open" || !q.discord_message_id || q.discord_message_id === "push-fallback")
            return;
        // Text too long for its card stands in messages above it, so a changed one is posted again below, whole.
        const long = this.ledger.getSetting(this.partsKey(q.id)) !== undefined || this.card(q).cut;
        const editable = !long && (widgetFor(q) === "buttons" || widgetFor(q) === "form");
        try {
            if (editable && !this.ledger.getSetting(`poll:${q.id}`)) {
                await this.client.editMessage(this.ids.inbox, q.discord_message_id, this.cardText(q), this.cardButtons(q));
                return;
            }
            const msg = await this.sendQuestion(q);
            await this.client.editMessage(this.ids.inbox, q.discord_message_id, `**Question #${q.id}**: ↪️ ${this.links.message("updated below", this.ids.inbox, msg.id)}`, []);
            this.ledger.setQuestionMessage(q.id, msg.id);
        }
        catch (err) {
            console.error("updating question message failed:", err.message);
        }
    }
    /** Polls past their deadline: the votes settle them; with none, nothing is picked and they stay open. */
    async closeDuePolls() {
        for (const q of this.ledger.listQuestions("open")) {
            if (q.kind !== "poll" || !q.expires_at || Date.parse(q.expires_at) > Date.now() || this.pollState(q.id)?.closed)
                continue;
            await this.resolvePoll(q, "deadline");
        }
    }
    async resolvePoll(q, why) {
        const ids = this.pollState(q.id);
        let counts = [];
        if (ids && this.client.pollResults) {
            try {
                counts = await this.client.pollResults(this.ids.inbox, ids.poll);
            }
            catch (err) {
                console.error("reading poll results failed:", err.message);
            }
        }
        const answer = pollAnswer(q, counts);
        if (ids && this.client.endPoll)
            await this.client.endPoll(this.ids.inbox, ids.poll).catch(() => { });
        this.ledger.logEvent("question.poll_closed", { id: q.id, answer: answer ?? null, voted: answer !== undefined, why, counts });
        if (answer !== undefined) {
            this.ledger.answerQuestion(q.id, answer, OWNER);
            this.options.project.snapshot();
            return;
        }
        // No votes: no default runs. The question stays in #inbox, now with buttons to pick from.
        this.ledger.setSetting(`poll:${q.id}`, JSON.stringify({ card: ids?.card ?? q.discord_message_id, poll: ids?.poll ?? "", closed: true }));
        const card = ids?.card ?? q.discord_message_id;
        if (card && card !== "push-fallback")
            await this.client.editMessage(this.ids.inbox, card, this.cardText(q), this.cardButtons(q)).catch(() => { });
    }
    async onPollVote(vote) {
        if (vote.userId !== this.options.ownerId)
            return;
        const q = this.ledger.listQuestions("open").find((x) => x.kind === "poll" && this.pollState(x.id)?.poll === vote.messageId);
        // A single-choice poll is settled by the owner's vote; a multi-choice one waits for its deadline.
        if (!q || q.multi)
            return;
        await this.resolvePoll(q, "vote");
        await this.sync();
    }
    async onSelect(choice) {
        const m = /^q:(\d+):select$/.exec(choice.customId);
        if (!m)
            return;
        await this.answerFromDiscord(Number(m[1]), choice.userId, fromSelectValue(choice.values[0]), choice.reply);
    }
    async onFormSubmit(form) {
        const m = /^q:(\d+):(form|note)$/.exec(form.customId);
        if (!m)
            return;
        if (m[2] === "form")
            return this.answerFromDiscord(Number(m[1]), form.userId, form.value.trim(), form.reply);
        if (form.userId !== this.options.ownerId)
            return form.reply("Orchid only takes notes from its owner.");
        const problem = await this.addNote(Number(m[1]), form.value);
        if (problem)
            await form.reply(problem);
    }
    /** Why an answer cannot be taken, or undefined when it can. */
    answerProblem(q, id) {
        if (!q)
            return `Question #${id} no longer exists.`;
        if (q.status === "cancelled")
            return `Question #${q.id} was cancelled; nothing to answer.`;
        return undefined;
    }
    /**
     * The owner's answer, first or changed. A first answer is recorded; a change replaces the answer
     * until it is acted on, and after that goes to the orchestrator as a new decision to undo the
     * git way. The card's redraw is the confirmation.
     */
    async settle(q, answer) {
        if (q.status === "open") {
            this.ledger.answerQuestion(q.id, answer, OWNER);
        }
        else {
            this.ledger.setSetting(`qchange:${q.id}`, undefined);
            if (answer === q.answer)
                return this.redraw(q);
            const r = this.ledger.changeAnswer(q.id, answer, this.changeWindowMs(), OWNER);
            if (r.outcome === "relay") {
                this.ledger.setSetting(`qchanged:${q.id}`, r.from);
                this.relayAboutCard(r.question, `The owner changed their answer to question #${q.id} ("${q.text}", ${this.links.messageUrl(this.ids.inbox, q.discord_message_id) ?? "in #inbox"}) from "${r.from}" to "${answer}" after it was acted on. ` +
                    "Undo the first answer the git way: a merged PR gets a revert PR (through the normal PR and CI path), a deleted branch is restored from its recorded tip commit, " +
                    "a published release is marked superseded and a new release reverts the change (never move a published tag), started work is stopped and its branch archived. " +
                    "Reply with what you changed or undid and link the revert, restore or release; if undoing is not safe, ask first.");
            }
            else if (this.options.supervisor?.heardAnswer(q.id)) {
                // Told but not used yet (an approval whose command has not run again): nothing to undo.
                this.relayAboutCard(r.question, `The owner changed their answer to question #${q.id} ("${q.text}") from "${r.from}" to "${answer}". Go by the new answer.`);
            }
            await this.redraw(this.ledger.getQuestion(q.id));
        }
        this.options.project.snapshot();
        await this.sync();
    }
    /** Something about an answered question for the orchestrator; its reply goes under the card. */
    relayAboutCard(q, text) {
        const sup = this.options.supervisor;
        if (!sup)
            return;
        // No card to answer under: the orchestrator hears it all the same.
        if (!q.discord_message_id || q.discord_message_id === "push-fallback")
            return void sup.sendFromHuman(text);
        const anchor = { channelId: this.ids.inbox, id: q.discord_message_id };
        void this.acks.seen(anchor);
        // Kept like the owner's own messages, so a restart does not lose it (owner-queue.ts).
        this.relay(anchor, text, "new", text, true);
    }
    /** The owner's note: on the card, and to the orchestrator with the answer (or now, if that was acted on). */
    async addNote(id, note) {
        const q = this.ledger.getQuestion(id);
        if (!q)
            return `Question #${id} no longer exists.`;
        if (!note.trim())
            return "The note is empty.";
        let noted;
        try {
            noted = this.ledger.addQuestionNote(id, note, this.noteWindowMs());
        }
        catch (err) {
            return err.message;
        }
        if (noted.status === "answered" && (noted.acted_at || this.options.supervisor?.heardAnswer(id))) {
            this.relayAboutCard(noted, `The owner added a note to question #${id} ("${q.text}", answered "${q.answer}", ${this.links.messageUrl(this.ids.inbox, q.discord_message_id) ?? "in #inbox"}): ${note.trim()} Say what changes, if anything.`);
        }
        await this.redraw(noted);
        this.options.project.snapshot();
        return undefined;
    }
    async answerFromDiscord(id, userId, answer, reply) {
        if (ownerOnlyProblem(discordActor(userId, this.options.ownerId), "question.answer"))
            return reply("Orchid only takes answers from its owner.");
        const q = this.ledger.getQuestion(id);
        const problem = this.answerProblem(q, id) ?? (!answer ? "The answer is empty." : q.options.length && !q.options.includes(answer) ? "That option no longer exists." : undefined);
        if (problem)
            return reply(problem);
        await this.settle(q, answer);
    }
    /** A Discord reply to a question's card: the answer while it is open, a note once answered. */
    async answerFromReply(id, text) {
        const q = this.ledger.getQuestion(id);
        const problem = this.answerProblem(q, id);
        if (problem)
            return problem;
        if (q.status === "answered")
            return this.addNote(id, text);
        const r = answerFromReply(q, text);
        if ("problem" in r)
            return r.problem;
        await this.settle(q, r.answer);
        return undefined;
    }
    async closeQuestion(id) {
        const q = this.ledger.getQuestion(id);
        if (!q)
            return;
        // The supervisor relays the answer to the orchestrator itself (relayDecisions).
        await this.redraw(q);
    }
    /** An owner action's button: run the command as the owner, then show the result on the card. */
    async runOwnerAction(q, reply) {
        if (!q.action)
            return reply(`Question #${q.id} has no command to run.`);
        if (!this.options.runOwnerCommand)
            return reply("This Orchid cannot run commands from Discord. Answer with Decline, or run it where Orchid runs.");
        // Once per question: a second press while it runs, or after it ran, never runs it again.
        // Changing a done action's answer goes the undo way (the orchestrator), not through here.
        if (this.runningActions.has(q.id))
            return reply(`Question #${q.id}'s command is already running.`);
        if (this.ledger.getSetting(`qran:${q.id}`))
            return reply(`Question #${q.id}'s command already ran. To undo it, pick Decline: the orchestrator undoes it.`);
        this.runningActions.add(q.id);
        let result;
        try {
            result = await this.options.runOwnerCommand(q.action);
        }
        finally {
            this.runningActions.delete(q.id);
        }
        const first = result.output.trim().split(LINE_BREAK).filter(Boolean).at(-1)?.slice(0, 300) ?? "";
        this.ledger.logEvent("owner.action", { question: q.id, argv: q.action, code: result.code, ...(result.code ? { said: first || `exit ${result.code}` } : {}) }, "owner");
        if (result.code === 0) {
            this.ledger.setSetting(`qran:${q.id}`, new Date().toISOString());
            this.ledger.setSetting(`qnote:${q.id}`, undefined);
            await this.settle(q, `Done${first ? `: ${first}` : ""}`);
            // It ran: a later change is undone by the orchestrator, not by replacing the answer.
            this.ledger.markActed(q.id);
            return;
        }
        // Failed: the question stays as it was, with the reason on its card, to try again or decline.
        this.ledger.setSetting(`qnote:${q.id}`, `⚠️ Last try failed: ${first || `exit ${result.code}`}`);
        await this.redraw(q);
        await reply(`It did not run: ${first || `exit ${result.code}`}. Press it again once that is fixed, or Decline.`);
    }
    /** A slash command, routed to the project whose channel it came from. */
    async routeCommand(c) {
        if (this.scope) {
            const where = await this.scope.route(c.channelId);
            if (where === "mine")
                return this.onCommand(c.name, c.userId, c.options, c.reply, true);
            // Used outside every project's channels: exactly one running Orchid answers.
            if (where === "other" || !this.scope.answersOutside())
                return;
            if (c.name !== "status" && this.scope.liveProjects().length > 1)
                return c.reply(OUTSIDE_REPLY, { ephemeral: true });
            return this.onCommand(c.name, c.userId, c.options, c.reply, false);
        }
        if (this.options.shared && !this.owns(c.channelId)) {
            // A channel no project owns: the bot that registered the commands answers /orchid status for all.
            const owned = (this.options.peers?.() ?? []).some((b) => b.owns(c.channelId));
            if (owned || !this.options.shared.registerCommands || c.name !== "status")
                return;
        }
        return this.onCommand(c.name, c.userId, c.options, c.reply, this.owns(c.channelId));
    }
    async onButton(press) {
        const { customId, userId, reply } = press;
        if (ownerOnlyProblem(discordActor(userId, this.options.ownerId), "question.answer"))
            return reply("Orchid only takes answers from its owner.");
        if (customId === IDLE_RESUME) {
            // The notice's edit is the confirmation.
            if (ownerLeaveIdle(this.ledger, "owner (Discord)", configOrDefaults(this.options.project.paths.root)))
                this.options.supervisor?.noticeIdle?.();
            return this.sync();
        }
        const t = /^t:([^:]+):(promote|drop|merge)$/.exec(customId);
        if (t)
            return this.onInboxButton(t[1], t[2], reply);
        const s = /^s:([^:]+):notnow$/.exec(customId);
        if (s)
            return this.onNotNow(s[1], reply);
        const m = /^q:(\d+):(approve|reject|later|run|decline|change|note|form|take|o\d+)$/.exec(customId);
        if (!m)
            return;
        const q = this.ledger.getQuestion(Number(m[1]));
        const problem = this.answerProblem(q, Number(m[1]));
        if (problem)
            return reply(problem);
        const action = m[2];
        const form = (id, title, label, value) => press.showForm ? press.showForm({ id, title: title.slice(0, 45), label: label.slice(0, 45), value }) : reply(`Use /orchid answer id:${q.id} text:...`);
        if (action === "note" && !this.canNote(q)) {
            await this.redraw(q);
            return reply(`Question #${q.id} was answered too long ago for notes. Say it in #orchestrator instead.`);
        }
        if (action === "note")
            return form(`q:${q.id}:note`, `Note on question #${q.id}`, "Your note");
        if (action === "form")
            return form(`q:${q.id}:form`, `Question #${q.id}`, q.text, q.status === "answered" ? (q.answer ?? undefined) : (q.recommended ?? undefined));
        if (action === "change") {
            if (!this.canChange(q)) {
                await this.redraw(q);
                return reply(`Question #${q.id} was answered too long ago to change. To revert that decision, ask for it in #orchestrator.`);
            }
            // A typed answer is changed in its form; every other kind gets its controls back.
            if (q.kind === "text")
                return form(`q:${q.id}:form`, `Question #${q.id}`, q.text, q.answer ?? undefined);
            this.ledger.setSetting(`qchange:${q.id}`, "1");
            return this.redraw(q);
        }
        // "Answer later" leaves an open card as it is, and takes a card that was being changed back.
        if (action === "later") {
            if (this.changing(q.id)) {
                this.ledger.setSetting(`qchange:${q.id}`, undefined);
                await this.redraw(q);
            }
            return;
        }
        if (q.status === "answered" && !(this.changing(q.id) && this.canChange(q))) {
            return reply(this.canChange(q) ? `Question #${q.id} is answered: ${answerBadge(q)}. Press Change answer first.` : `Question #${q.id} was answered too long ago to change. To revert that decision, ask for it in #orchestrator.`);
        }
        if (action === "run")
            return this.runOwnerAction(q, reply);
        const answer = action === "approve" ? "Approved" : action === "reject" ? "Rejected" : action === "decline" ? "Declined" : action === "take" ? (q.kind === "text" ? (q.recommended ?? undefined) : undefined) : q.options[Number(action.slice(1))];
        if (answer === undefined)
            return reply("That option no longer exists.");
        await this.settle(q, answer);
    }
    // ---- waiting on you -------------------------------------------------------------
    /** How many things wait on the owner, for the bot's status: the owner state's count, as every surface says it (#539). */
    waitingCount() {
        return this.ownerNow().waitingCount;
    }
    /**
     * The pinned "Waiting on you" message, edited in place, never reposted while it exists. A
     * reminder edits it (⏰) and pings the owner once per item; the bot's status shows the count.
     */
    async updateWaiting() {
        const due = this.reminded.splice(0).filter((id) => this.ledger.getQuestion(id)?.status === "open" && !this.ledger.getSetting(SETTING_REMINDED(id)));
        for (const id of due)
            this.ledger.setSetting(SETTING_REMINDED(id), "1");
        const items = waitingItems(this.ownerNow().waiting, this.ledger, this.links, this.ids.inbox, this.ids.orchestrator, this.ids.alerts);
        const text = waitingText(items, this.label);
        const id = this.ledger.getSetting("discord.waitingMessage");
        if (this.ledger.getSetting("discord.waitingText") !== text || !id) {
            try {
                if (id)
                    await this.client.editMessage(this.ids.inbox, id, text);
                else {
                    const msg = await this.client.send(this.ids.inbox, text);
                    this.ledger.setSetting("discord.waitingMessage", msg.id);
                    await this.client.pinMessage?.(this.ids.inbox, msg.id).catch(() => { });
                }
                this.ledger.setSetting("discord.waitingText", text);
            }
            catch (err) {
                // Only one that can't be edited is forgotten (a new one is posted next time). Anything else
                // (network, rate limit, outage) keeps it, to edit on a later sync instead of reposting.
                if (id && cantEdit(err))
                    this.ledger.setSetting("discord.waitingMessage", undefined);
                console.error("updating Waiting on you failed:", err.message);
            }
        }
        if (due.length) {
            const list = due.map((q) => this.links.message(`#${q}`, this.ids.inbox, this.ledger.getQuestion(q)?.discord_message_id)).join(", ");
            const minutes = configOrDefaults(this.options.project.paths.root).questionReminderMinutes;
            const waiting = this.links.message("Waiting on you", this.ids.inbox, this.ledger.getSetting("discord.waitingMessage"));
            await this.post("inbox", `<@${this.options.ownerId}> ${list} ${due.length === 1 ? "has" : "have"} waited ${minutes}+ minutes and the orchestrator is idle. See ${waiting}.`, undefined, [this.options.ownerId]);
        }
        this.updateStatus(this.waitingCount());
    }
    /**
     * The owner's state (src/owner/snapshot.ts): the line the supervise window, `orchid status` and the
     * dashboard print (#539). Built again only when ownerStateKey changes, as the daemon's window
     * does, since the sync reads it every 2 s.
     */
    ownerNow() {
        const key = ownerStateKey(this.ledger, this.options.supervisor);
        if (this.owner?.key === key)
            return this.owner.value;
        const root = this.options.project.paths.root;
        const now = Date.now();
        // Read again once a minute: loading it runs git (the base branch).
        let config = this.owner && now - this.owner.configAt < 60_000 ? this.owner.config : undefined;
        const configAt = config ? this.owner.configAt : now;
        config ??= configOrDefaults(root);
        const value = ownerState({ ledger: this.ledger, root, config, supervisor: this.options.supervisor }, now);
        this.owner = { key, value, config, configAt };
        return value;
    }
    owner;
    updateStatus(mine) {
        const owner = this.ownerNow();
        // Idle is a lasting state, so it stays in the status line beside the waiting count, with
        // when work starts again for the working-hours Idle; Maintenance is the roadmap-done Idle (#415).
        const st = idleStatus(this.ledger, configOrDefaults(this.options.project.paths.root));
        const idle = st.state === "maintenance" ? "Maintenance" : st.state !== "idle" ? undefined : st.idle?.by === HOURS && st.untilText ? `Idle until ${st.untilText}` : "Idle";
        // Unsandboxed agents are a lasting state too: the badge leads the line (src/authority/sandbox.ts).
        const badge = modeBadge(this.ledger);
        // The presence's "Idle" is /orchid idle's, which the owner toggles here: with Idle off and nothing to do it says so.
        // Working, Paused and Blocked lead the count, Blocked with its cause ("Usage limit until 14:00 UTC", "Blocked: halted").
        const lead = idle ?? (owner.state === "working" || owner.state === "paused" || owner.state === "blocked" ? owner.short : undefined);
        const base = (waiting) => (waiting ? `${lead ? `${lead} · ` : ""}${waiting} waiting on you` : (lead ?? "Nothing to do"));
        const line = (waiting) => (badge ? `${badge} · ${base(waiting)}` : base(waiting));
        if (this.scope) {
            // Each Orchid reports its own line; the presence joins every project's (one bot user for all).
            // Reported even without a status line: it is also the project's heartbeat.
            const presence = this.scope.presence(line(mine));
            this.client.setStatus?.(presence);
            return;
        }
        if (!this.client.setStatus)
            return;
        const peers = this.options.peers?.() ?? [this];
        const total = peers.reduce((n, b) => n + (b === this ? mine : b.waitingCount()), 0);
        this.client.setStatus(line(total));
    }
    // ---- forum ----------------------------------------------------------------------
    taskTagIds(task) {
        return this.forum ? tagIdsFor(this.forum.tags, taskTags(this.ledger, task)) : [];
    }
    async createTaskPost(task) {
        if (!this.forum || this.ledger.getSetting(`forum:${task.id}`))
            return;
        try {
            const body = [task.title, task.issue ? `Issue: ${this.links.issue(task.issue)}` : "", task.roadmap_ref ? `Roadmap: ${task.roadmap_ref}` : "", task.depends_on.length ? `Depends on: ${task.depends_on.join(", ")}` : ""]
                .filter(Boolean)
                .join("\n");
            const post = await this.client.createForumPost(this.forum.id, `${task.id}: ${task.title}`.slice(0, 100), body, this.taskTagIds(task));
            this.ledger.setSetting(`forum:${task.id}`, post.threadId);
            this.ledger.setSetting(`forum:tag:${task.id}`, taskTags(this.ledger, task).join(","));
        }
        catch (err) {
            console.error("creating task post failed:", err.message);
        }
    }
    async onTaskUpdated(id, to) {
        const streamTask = this.ledger.getTask(id);
        if (streamTask && to.status)
            await this.feedLine(streamTask, to.status);
        if (streamTask?.stream_id) {
            // A task that had its own post before it joined a stream: point to the stream's thread and
            // archive the post, so the forum keeps one live thread per piece of work (round 4).
            const own = this.ledger.getSetting(`forum:${id}`);
            if (own && !this.ledger.getSetting(`forum:${id}:moved`)) {
                this.ledger.setSetting(`forum:${id}:moved`, streamTask.stream_id);
                try {
                    const name = this.ledger.getStream(streamTask.stream_id)?.display_name ?? streamTask.stream_id;
                    await this.client.postInThread(own, `Moved to the ${name} stream; its thread has the updates.`);
                    await this.client.setPostTags(own, []);
                    await this.client.setPostArchived(own, true);
                }
                catch (err) {
                    console.error("archiving task post failed:", err.message);
                }
            }
            if (to.status && !(to.status === "blocked" && this.escalated(id)))
                await this.streamLine(streamTask.stream_id, `${id}: ${statusLabel(this.ledger, streamTask, this.hookCommand())}${streamTask.owner_agent ? ` (${streamTask.owner_agent})` : ""}`);
            return;
        }
        // Inbox items live as cards in #inbox; they get a forum post once promoted.
        if (streamTask?.status === "inbox")
            return;
        if (!this.forum)
            return;
        let threadId = this.ledger.getSetting(`forum:${id}`);
        const task = this.ledger.getTask(id);
        if (!task)
            return;
        if (!threadId) {
            await this.createTaskPost(task);
            threadId = this.ledger.getSetting(`forum:${id}`);
            if (!threadId)
                return;
        }
        if (!to.status)
            return;
        // A post Discord says is deleted gets no more updates.
        if (this.ledger.getSetting(`forum:tagstop:${threadId}`) === "gone")
            return;
        try {
            await this.client.setPostArchived(threadId, false);
            await this.retag(threadId, `forum:tag:${task.id}`, taskTags(this.ledger, task));
            if (!(to.status === "blocked" && this.escalated(task.id)))
                await this.client.postInThread(threadId, `Status: ${statusLabel(this.ledger, task, this.hookCommand())}${task.owner_agent ? ` (owner ${task.owner_agent})` : ""}`);
            if (to.status === "done" || to.status === "dropped")
                await this.client.setPostArchived(threadId, true);
        }
        catch (err) {
            if (discordError(err).code === DISCORD_ERRORS.unknownChannel)
                this.ledger.setSetting(`forum:tagstop:${threadId}`, "gone");
            console.error("updating task post failed:", err.message);
        }
    }
    // ---- slash commands ---------------------------------------------------------------
    async onCommand(name, userId, options, reply, fromOwnChannel = true) {
        if (userId !== this.options.ownerId)
            return reply("Orchid only takes commands from its owner.", { ephemeral: true });
        const sup = this.options.supervisor;
        const needSup = () => reply("No supervisor is running.", { ephemeral: true });
        switch (name) {
            case "status":
                return reply(this.statusAcross(typeof options.project === "string" ? options.project : undefined, fromOwnChannel));
            case "agents":
                return reply(this.agentsText());
            case "pause":
                if (!sup)
                    return needSup();
                await sup.pause();
                return reply("Paused. The orchestrator and its workers stopped, running tasks are marked paused, and nothing runs until /orchid resume.");
            case "idle": {
                const entered = ownerIdle(this.ledger, sup, "owner (Discord)");
                // The Idle notice in #alerts is the confirmation; this only acknowledges the command.
                return reply(entered ? "✅ Idle" : "Already idle.", { ephemeral: true });
            }
            case "resume":
                switch (await ownerResume(this.ledger, sup, "owner (Discord)", configOrDefaults(this.options.project.paths.root))) {
                    case "left-idle":
                        return reply("✅ Resumed", { ephemeral: true });
                    case "no-supervisor":
                        return needSup();
                    // The cause still holds: the reason and fix are the answer (#111).
                    case "halted":
                        return reply(sup?.haltReason ?? "Still halted; the reason is in #alerts.");
                    // A pause lifted during a usage limit that still holds: back to waiting for the reset (#120).
                    // The alert in #alerts is the confirmation; this only acknowledges the command.
                    case "pause-lifted":
                        return reply("✅ Pause lifted", { ephemeral: true });
                    case "trying":
                        return reply("Trying now. If the usage limit has not reset, Orchid will pause again and say when.");
                    // Still over the API budget: the amount and the key to raise are the answer (#142).
                    case "over-budget":
                        return reply(sup?.budgetReason ?? "Still over the API budget; the reason is in #alerts.");
                    case "resumed":
                        return reply("Resumed.");
                }
                break;
            case "usage": {
                // The same owner action as `orchid usage free-until-reset` and `orchid usage paced` (#232).
                const who = discordActor(userId, this.options.ownerId);
                const set = typeof options.set === "string" ? options.set.trim().toLowerCase() : "";
                const config = loadConfig(this.options.project.paths.root);
                if (set === "free")
                    return reply(spendFreelyText(ownerSpendFreely(this.ledger, who), config.hookCommand));
                if (set === "paced")
                    return reply(ownerSpendPaced(this.ledger, who) ? "Paced again: usage pacing applies as orchid.config.json sets it." : "Not spending freely: pacing already applies.");
                if (set)
                    return reply(`"${set}" is not a choice: use set:free or set:paced.`, { ephemeral: true });
                const budget = usageBudget(this.ledger, config);
                return reply([modeLine(budget, config.usage), ...usageLines(budget, config.usage, config.hookCommand)].join("\n"));
            }
            case "clear":
                if (!sup)
                    return needSup();
                sup.requestClear();
                return reply("Clear requested. The orchestrator will checkpoint at its next turn boundary, then reload.");
            case "answer": {
                const id = Number(options.id);
                const text = String(options.text ?? "").trim();
                const q = this.ledger.getQuestion(id);
                const problem = this.answerProblem(q, id) ?? (!text ? "The answer is empty." : undefined);
                if (problem)
                    return reply(problem, { ephemeral: true });
                await this.settle(q, text);
                // Discord needs a reply to a command: a compact badge that jumps to the card.
                return reply(`✅ ${this.links.message(`#${id}`, this.ids.inbox, q.discord_message_id)}`, { ephemeral: true });
            }
            case "next": {
                const next = nextWork(this.ledger, loadConfig(this.options.project.paths.root), this.options.project.paths.dir, this.options.project.paths.root);
                if (next.action === "continue")
                    return reply(`Continue stream **${next.stream.id}** with ${next.task.id}: ${next.task.title}${next.resumed ? " (interrupted earlier)" : ""}.`);
                if (next.action === "queue")
                    return reply(`Queue ${next.task.id} on stream **${next.stream.id}**: both change ${next.file}.`);
                if (next.action === "open")
                    return reply(`Open a ${next.lane} stream for ${next.task.id}: ${next.task.title}${next.critical ? " (critical)" : ""}.`);
                if (next.action === "look")
                    return reply(`Look at stream **${next.stream.id}**'s review findings first: ${next.findings.join(", ")} need the orchestrator's recommendation before its PR merges.`);
                if (next.action === "finish")
                    return reply(`Finish stream **${next.stream.id}**: PR #${next.pr} is stuck and gets one fix task when the orchestrator next asks.`);
                if (next.action === "plan")
                    return reply(`Plan ${next.task.id}: ${next.task.title}, then mark it ready.`);
                if (next.action === "roadmap")
                    return reply(`Add the roadmap's tasks first: ${next.sections.length} section(s) have none (${next.sections.slice(0, 5).join(", ")}${next.sections.length > 5 ? ", …" : ""}).`);
                return reply(`Nothing to start: ${next.reason}`);
            }
            case "streams":
                return reply(this.streamsText());
            case "skills": {
                const root = this.options.project.paths.root;
                const report = listSkills({
                    root,
                    env: this.options.env,
                    orchidPlugin: path.join(orchidRoot(), "plugin"),
                    required: loadConfig(root).requiredPlugins,
                    filter: options.filter ? String(options.filter) : undefined,
                    loaded: readLoaded(this.options.project.ledger),
                });
                return reply("", { embeds: skillsEmbeds(report) });
            }
            case "priority": {
                const id = String(options.task ?? "");
                if (!this.ledger.getTask(id))
                    return reply(`No task ${id}.`, { ephemeral: true });
                const updated = this.ledger.updateTask(id, { priority: Number(options.value) });
                this.options.project.snapshot();
                return reply(`${updated.id}: priority ${updated.priority}.`);
            }
            default:
                return reply(`Unknown command /${name}.`, { ephemeral: true });
        }
    }
    // ---- streams ------------------------------------------------------------------------
    /** Post under the stream's name ("parser · implementer"). */
    async postAsStream(channel, agent, text) {
        const stream = agent.stream_id ? this.ledger.getStream(agent.stream_id) : undefined;
        if (!stream) {
            await this.post(channel, text);
            return;
        }
        const name = `${stream.display_name} · ${agent.kind}`;
        if (this.client.sendAs) {
            try {
                for (const chunk of splitMessage(text))
                    await this.client.sendAs(this.ids[channel], name, chunk);
                return;
            }
            catch (err) {
                console.error("posting as a stream failed (does the bot have Manage Webhooks?):", err.message);
            }
        }
        await this.post(channel, `**${name}**: ${text}`);
    }
    async createStreamPost(stream) {
        if (!this.forum || this.ledger.getSetting(`forum:stream:${stream.id}`))
            return;
        try {
            const body = [
                whyLine(this.ledger, stream.id),
                `Stream ${stream.display_name} (${stream.lane} lane)`,
                stream.branch ? `Branch: ${stream.branch}` : "",
                stream.owned_paths.length ? `Owns: ${stream.owned_paths.join(", ")}` : "",
                stream.depends_on.length ? `Waits for: ${stream.depends_on.join(", ")}` : "",
            ]
                .filter(Boolean)
                .join("\n");
            const names = streamTags(this.ledger, stream, this.inReview);
            const tags = tagIdsFor(this.forum.tags, names);
            const title = `${stream.display_name}`.slice(0, 100);
            // Posted under the stream's name through the forum's webhook (round 4: every thread read "Orchid").
            let post;
            if (this.client.createForumPostAs && this.ledger.getSetting("discord.forumWebhooks") !== "off") {
                try {
                    post = await this.client.createForumPostAs(this.forum.id, stream.display_name, title, body, tags);
                }
                catch (err) {
                    this.ledger.setSetting("discord.forumWebhooks", "off");
                    console.error("posting as the stream failed (does the bot have Manage Webhooks?):", err.message);
                }
            }
            post ??= await this.client.createForumPost(this.forum.id, title, body, tags);
            this.ledger.setSetting(`forum:stream:${stream.id}`, post.threadId);
            this.ledger.setSetting(`forum:stream:tag:${stream.id}`, names.join(","));
            const offer = await this.client.sendWithButtons(post.threadId, NOT_NOW_OFFER, [{ id: `s:${stream.id}:notnow`, label: "Not now", style: "secondary" }]);
            this.ledger.setSetting(`notnow:${stream.id}`, JSON.stringify({ channel: post.threadId, message: offer.id }));
        }
        catch (err) {
            console.error("creating stream post failed:", err.message);
        }
    }
    /** One line in the stream's forum thread: its tasks, handoffs, runs and PR, in order. */
    /** The stream's forum thread, created on first use. */
    async streamThread(streamId) {
        if (!this.forum)
            return undefined;
        const known = this.ledger.getSetting(`forum:stream:${streamId}`);
        if (known)
            return known;
        const stream = this.ledger.getStream(streamId);
        if (!stream)
            return undefined;
        await this.createStreamPost(stream);
        return this.ledger.getSetting(`forum:stream:${streamId}`);
    }
    async streamLine(streamId, text) {
        const thread = await this.streamThread(streamId);
        if (!thread)
            return;
        try {
            const name = this.ledger.getStream(streamId)?.display_name;
            if (name && this.client.postInThreadAs && this.ledger.getSetting("discord.forumWebhooks") !== "off") {
                try {
                    await this.client.postInThreadAs(thread, name, text);
                    return;
                }
                catch (err) {
                    // Without Manage Webhooks: post as the bot from now on, and say why once.
                    this.ledger.setSetting("discord.forumWebhooks", "off");
                    console.error("posting as the stream failed (does the bot have Manage Webhooks?):", err.message);
                }
            }
            await this.client.postInThread(thread, text);
        }
        catch (err) {
            console.error("posting in stream thread failed:", err.message);
        }
    }
    async onStreamUpdated(id, to) {
        if (!to.status)
            return;
        // After Not now, its badge is the one notice in the thread.
        const notNowed = to.status === "dropped" && this.ledger.listEvents({ kind: "stream.not_now", limit: 100_000 }).some((e) => e.payload.stream === id);
        // A finished spike is dropped by design (#136): say so, not just "dropped".
        const spike = to.status === "dropped" && isSpikeStream(this.ledger, id);
        if (!notNowed)
            await this.streamLine(id, spike ? `Spike finished: nothing from it lands on main. Its findings are in the stream notes (orchid stream notes ${id}).` : `Stream is now ${to.status}.`);
        const thread = this.ledger.getSetting(`forum:stream:${id}`);
        if (!thread || !this.forum)
            return;
        const stream = this.ledger.getStream(id);
        try {
            if (stream)
                await this.retag(thread, `forum:stream:tag:${id}`, streamTags(this.ledger, stream, this.inReview));
            if (to.status === "merged" || to.status === "dropped")
                await this.client.setPostArchived(thread, true);
        }
        catch (err) {
            console.error("updating stream post failed:", err.message);
        }
    }
    streamsText() {
        const problem = [];
        const config = this.shownConfig(problem);
        const streams = this.ledger.listStreams().filter((x) => x.status !== "merged" && x.status !== "dropped");
        const budget = usageBudget(this.ledger, config);
        const holding = streams.filter((x) => holdsSlot(this.ledger, x)).length;
        const lines = [...problem, `Stream slots: ${holding} of ${budget.cap}${budget.cap !== config.maxStreams ? ` (your cap is ${config.maxStreams})` : ""}.`, ...usageLines(budget, config.usage, config.hookCommand)];
        for (const x of streams) {
            const editor = activeEditor(this.ledger, x.id);
            const tasks = this.ledger.streamTasks(x.id);
            lines.push(`**${x.display_name}** ${awaitingMerge(this.ledger, x) ? `built, ${this.reviewOf(x)?.why ?? waitLabel(this.ledger, x)}` : x.status}, ${x.lane}: ${progressLine(this.ledger, tasks)}${editor ? `, ${editor.id} on ${editor.task_id ?? "?"}` : ""} · gates ${describeStreamModes(this.ledger, config, x.id)}`);
            const tight = tasks.filter((t) => t.status !== "done" && t.status !== "dropped").map((t) => [t.id, effectiveMode(this.ledger, config, undefined, t)]).filter(([, m]) => m === "strict" || m === "block");
            if (tight.length)
                lines.push(`  ${tight.map(([id, m]) => `${id} ${m}`).join(", ")}`);
        }
        return lines.join("\n");
    }
    // ---- inbox --------------------------------------------------------------------------
    /** Inbox items wait for the owner: one card each in #inbox with Promote, Drop and (for a likely duplicate) Merge. */
    async postInboxCards() {
        for (const [id, like] of this.pendingInbox) {
            this.pendingInbox.delete(id);
            const task = this.ledger.getTask(id);
            if (!task || task.status !== "inbox" || this.ledger.getSetting(`inbox:${id}`))
                continue;
            try {
                const text = this.inboxText(task, like);
                const msg = await this.client.sendWithButtons(this.ids.inbox, text, this.inboxButtons(id, like));
                this.ledger.setSetting(`inbox:${id}`, JSON.stringify({ message: msg.id, like: like ?? null, text }));
            }
            catch (err) {
                console.error("posting inbox item failed:", err.message);
            }
        }
    }
    /** An inbox card: the item, then its relevance, impact and the orchestrator's recommendation (#623). */
    inboxText(task, like) {
        const from = task.parent ? ` (follow-up to ${task.parent})` : task.issue ? ` (issue ${this.links.issue(task.issue)})` : "";
        const dup = like ? `\nLooks like **${like}**: ${this.ledger.getTask(like)?.title ?? ""}` : "";
        return [`**Inbox: ${task.id}**${from}${this.label}`, task.title, ...inboxLines(this.ledger, task), `Lane ${task.lane}, severity ${task.severity}.${dup}`].join("\n");
    }
    inboxButtons(id, like) {
        return [
            { id: `t:${id}:promote`, label: "Promote", style: "success" },
            ...(like ? [{ id: `t:${id}:merge`, label: `Merge into ${like}`.slice(0, 80), style: "primary" }] : []),
            { id: `t:${id}:drop`, label: "Drop", style: "danger" },
        ];
    }
    /** The orchestrator's recommendation came after the card: the card is re-drawn with it, in place. */
    async onRecommended(id) {
        const task = this.ledger.getTask(id);
        const card = JSON.parse(this.ledger.getSetting(`inbox:${id}`) ?? "{}");
        if (!task || task.status !== "inbox" || !card.message || card.admitted)
            return;
        const like = card.like ?? undefined;
        const text = this.inboxText(task, like);
        try {
            await this.client.editMessage(this.ids.inbox, card.message, text, this.inboxButtons(id, like));
            this.ledger.setSetting(`inbox:${id}`, JSON.stringify({ ...card, text }));
        }
        catch (err) {
            console.error("updating inbox item failed:", err.message);
        }
    }
    /**
     * A follow-up admitted straight to planned work for its parent's goal, because it fixes a proven
     * failure in the parent's work (#286 D2): a notice in
     * #inbox that needs no answer, with Drop for the owner who disagrees. It is not a question, so
     * it never waits on them or reminds them.
     */
    async postAdmittedNotice(id, goal, parent, evidence) {
        const task = this.ledger.getTask(id);
        if (!task || this.ledger.getSetting(`inbox:${id}`))
            return;
        try {
            const text = `**Added: ${id}** (follow-up to ${parent})${this.label}\n${task.title}\nFixes a failure in ${parent}'s work${evidence ? ` (${evidence})` : ""}. Planned work for ${getGoal(this.ledger, goal) ? `the goal "${goal}"` : goal}, which ${parent} serves. Nothing to answer; Drop removes it.`;
            const msg = await this.client.sendWithButtons(this.ids.inbox, text, [{ id: `t:${id}:drop`, label: "Drop", style: "danger" }]);
            this.ledger.setSetting(`inbox:${id}`, JSON.stringify({ message: msg.id, like: null, text, admitted: true }));
        }
        catch (err) {
            console.error("posting the admitted notice failed:", err.message);
        }
    }
    /** Not now on a stream's post (#86): its tasks wait in Next release, it stops, its branch is kept. The badge is the confirmation. */
    async onNotNow(streamId, reply) {
        try {
            notNow(this.ledger, loadConfig(this.options.project.paths.root), this.options.project.paths.root, streamId, "owner");
        }
        catch (err) {
            return reply(err.message);
        }
        this.options.project.snapshot();
        await this.sync();
    }
    /**
     * Not now, pressed here or run as `orchid stream not-now`: the offer's button becomes the badge,
     * and each moved task gets an inbox card again, since promoting it is the way back.
     */
    async onNotNowDone(r) {
        for (const id of r.moved) {
            this.ledger.setSetting(`inbox:${id}`, undefined);
            this.pendingInbox.set(id, undefined);
        }
        const at = JSON.parse(this.ledger.getSetting(`notnow:${r.stream}`) ?? "null");
        if (!at)
            return;
        try {
            await this.client.editMessage(at.channel, at.message, notNowText(r), []);
        }
        catch (err) {
            console.error("updating the Not now message failed:", err.message);
        }
    }
    async onInboxButton(id, action, reply) {
        const task = this.ledger.getTask(id);
        if (!task)
            return reply(`Task ${id} no longer exists.`);
        const card = JSON.parse(this.ledger.getSetting(`inbox:${id}`) ?? "{}");
        // An admitted follow-up's notice offers only Drop, until work on it starts (#286 D2).
        const droppable = card.admitted && action === "drop" && (task.status === "planned" || task.status === "ready");
        if (task.status !== "inbox" && !droppable)
            return reply(`${id} is already ${task.status}; nothing changed.`);
        let badge;
        // The owner's click, recorded like a question answer: their event, tied to the interaction (#285 F7).
        if (action === "promote") {
            this.ledger.updateTask(id, { status: "planned" });
            this.ledger.logEvent("task.promoted", { task: id, via: "discord" }, DISCORD_OWNER_LABEL);
            markPromoted(this.ledger, id, "discord");
            badge = "✅ Promoted";
        }
        else if (action === "merge" && card.like) {
            this.ledger.updateTask(id, { status: "dropped" });
            this.ledger.logEvent("task.merged", { task: id, into: card.like, via: "discord" }, DISCORD_OWNER_LABEL);
            badge = `↪️ Merged into ${card.like}`;
        }
        else {
            this.ledger.updateTask(id, { status: "dropped" });
            this.ledger.logEvent("task.dropped", { task: id, reason: "owner pressed Drop", via: "discord" }, DISCORD_OWNER_LABEL);
            badge = "❌ Dropped";
        }
        // The owner decided here: a question still asking them to promote it would ask the same thing twice (#595).
        for (const q of this.ledger.listQuestions("open")) {
            if (q.action?.[0] === "task" && q.action[1] === "promote" && q.action[2] === id && !this.runningActions.has(q.id))
                this.ledger.cancelQuestion(q.id);
        }
        this.ledger.ownerApplied(`inbox:${id}:${action === "merge" && card.like ? "merge" : action === "promote" ? "promote" : "drop"}`);
        this.options.project.snapshot();
        // The card's badge is the confirmation; a reply would only repeat it.
        if (card.message) {
            try {
                await this.client.editMessage(this.ids.inbox, card.message, `${card.text ?? `**Inbox: ${id}**\n${task.title}`}\n\n${badge}`, []);
            }
            catch (err) {
                console.error("updating inbox card failed:", err.message);
            }
        }
        await this.sync();
    }
    /** In warn mode, once a day: how many moves block mode would have refused. */
    /** Once every `bugs.reportDays` days, the bug report goes to #activity. */
    async postWeeklyBugReport() {
        const days = configOrDefaults(this.options.project.paths.root).bugs.reportDays;
        const last = this.ledger.getSetting("discord.bugReportAt");
        const now = Date.now();
        if (last && now - Date.parse(last) < days * 86_400_000)
            return;
        this.ledger.setSetting("discord.bugReportAt", new Date(now).toISOString());
        if (!last)
            return; // start the clock the first time
        const config = configOrDefaults(this.options.project.paths.root);
        // Run numbers without their commands and logs, which can name the home folder; `orchid bug report` has those.
        const bugs = formatBugReport(bugReport(this.ledger, days, new Date(now), false));
        await this.post("activity", bugs);
        // The review slot: a server event an hour from now, with the week's reports in its description.
        if (!this.client.createScheduledEvent)
            return;
        const budget = usageBudget(this.ledger, config);
        const gates = reviewSlotLines(gatesReport(this.ledger, config, days));
        const start = new Date(Math.ceil((now + 3_600_000) / 3_600_000) * 3_600_000);
        const description = [
            holdReason(budget, config.usage, { cmd: config.hookCommand }) ?? `Usage: ${budget.cap} of ${config.maxStreams} stream slots.`,
            ...gates,
            // Last, so a long one is what the limit cuts; #activity has all of it.
            bugs,
        ]
            .filter(Boolean)
            .join("\n\n")
            .slice(0, 1000);
        try {
            await this.client.createScheduledEvent({
                name: `Orchid weekly review${this.label}`.slice(0, 100),
                start: start.toISOString(),
                end: new Date(start.getTime() + 30 * 60_000).toISOString(),
                description,
                location: `#${this.names.orchestrator}`,
            });
        }
        catch (err) {
            console.error("creating the weekly review event failed (it needs Manage Events):", err.message);
        }
    }
    async postDailyTally() {
        const config = configOrDefaults(this.options.project.paths.root);
        if (config.enforcement !== "warn")
            return;
        const today = new Date().toISOString().slice(0, 10);
        const last = this.ledger.getSetting("discord.tallyDate");
        if (last === today)
            return;
        this.ledger.setSetting("discord.tallyDate", today);
        if (!last)
            return; // first day: start counting from now
        const since = Date.now() - 24 * 3_600_000;
        const events = this.ledger.listEvents({ kind: "gate.would_block", limit: 10_000 }).filter((e) => Date.parse(e.ts) >= since);
        if (!events.length) {
            await this.post("activity", "Warn mode, last 24 hours: nothing would have been blocked.");
            return;
        }
        const byRule = new Map();
        for (const e of events) {
            const rule = eventGate(e);
            byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
        }
        await this.post("activity", `Warn mode, last 24 hours: block mode would have refused ${events.length} move(s): ${[...byRule].map(([r, n]) => `${r} ${n}`).join(", ")}. \`orchid gates report\` says which gates are ready for block.`);
    }
    statusText() {
        const lines = [`State: ${this.ownerNow().line}`];
        const config = configOrDefaults(this.options.project.paths.root, (problem) => lines.push(`⚠️ ${problem} Until it loads, Orchid can't tell your working hours here or which merges are yours, and says neither.`));
        const sup = this.options.supervisor?.status();
        if (sup) {
            const ctx = sup.context ? `${Math.round(sup.context.fraction * 100)}% context` : "context unknown";
            if (sup.limit?.kind === "budget") {
                const sec = Math.round(Date.parse(sup.limit.resumeAt) / 1000);
                lines.push(`Orchestrator: **stopped at the API budget** until <t:${sec}:f> (<t:${sec}:R>); raise the budget and /orchid resume to start sooner.`);
            }
            else if (sup.limit) {
                const sec = Math.round(Date.parse(sup.limit.resumeAt) / 1000);
                const paused = sup.limit.pausedTasks.length ? ` Paused tasks: ${sup.limit.pausedTasks.join(", ")}.` : "";
                lines.push(`Orchestrator: **waiting for the usage limit**. Resumes <t:${sec}:f> (<t:${sec}:R>); /orchid resume tries now.${paused}`);
            }
            else {
                lines.push(`Orchestrator: **${sup.state}**, ${ctx}, ${sup.compactions} compaction(s) this session${sup.queuedMessages ? `, ${sup.queuedMessages} message(s) queued` : ""}.`);
            }
            if (sup.api)
                lines.push(`${apiLine(sup.api.spent, sup.api.budget)}.`);
        }
        else {
            lines.push("No supervisor running.");
        }
        // The reason and the next change come from the one formatter every status display uses (#415).
        const st = idleStatus(this.ledger, config);
        const since = st.idle ? `<t:${Math.round(Date.parse(st.idle.since) / 1000)}:f>` : "";
        if (st.state === "maintenance")
            lines.push(`**Maintenance** since ${since}: the roadmap is done. Orchid fixes reproduced bugs and security issues, and starts no new features. /orchid resume starts development again.`);
        else if (st.idle?.by === HOURS)
            lines.push(`**Idle** outside working hours${st.untilText ? `; work starts again ${st.untilText}` : ""}. /orchid resume starts work now.`);
        else if (st.idle)
            lines.push(`**Idle** since ${since}: no new development. /orchid resume continues it.`);
        else if (st.line)
            lines.push(st.line);
        const agents = this.ledger.listAgents();
        const count = (s) => agents.filter((a) => a.status === s).length;
        lines.push(`Agents: ${count("running")} running, ${count("queued")} queued, ${count("blocked")} blocked, ${count("stalled")} stalled.`);
        const tasks = this.ledger.listTasks();
        const open = tasks.filter((t) => t.status !== "done" && t.status !== "dropped");
        lines.push(`Tasks: ${open.length} open of ${tasks.length}.`);
        const questions = this.ledger.listQuestions("open");
        lines.push(questions.length ? `Open questions: ${questions.map((q) => this.links.message(`#${q.id}`, this.ids.inbox, q.discord_message_id)).join(", ")}.` : "No open questions.");
        const cp = this.ledger.latestCheckpoint();
        if (cp)
            lines.push(`Last checkpoint ${cp.ts}: ${cp.note.split(LINE_BREAK)[0].slice(0, 200)}`);
        // What each worker does, here and on the board, which the owner's chat pushes out of sight (#635); last, so a long list cut at 2000 characters loses only workers.
        const workers = workerStatuses(this.ledger);
        lines.push(`${this.boardLink("The board")} shows each stream and what its worker is doing${workers.length ? ":" : "; no worker is running."}`, ...workers.map((w) => `- ${this.workerText(w)}.`));
        return lines.join("\n");
    }
    /** Whether a channel is one of this project's. */
    owns(channelId) {
        return Object.values(this.ids).includes(channelId) || this.forum?.id === channelId;
    }
    /** The project's name in messages. */
    get projectName() {
        return this.options.label ?? path.basename(this.options.project.paths.root);
    }
    /** One line for the cross-project status. */
    summaryLine() {
        const streams = this.ledger.listStreams().filter((x) => holdsSlot(this.ledger, x)).length;
        // Workers that work, as the line counts them: one that asked and did nothing since waits (#539).
        const owner = this.ownerNow();
        return `**${this.projectName}**: ${owner.line} ${streams} stream(s), ${owner.workersWorking} worker(s) working.`;
    }
    /** /orchid status: this project in full, then a line per project; or one named project in full. */
    statusAcross(project, fromOwnChannel = true) {
        const peers = this.options.peers?.() ?? [this];
        if (project) {
            const match = peers.find((b) => b.projectName.toLowerCase() === project.trim().toLowerCase());
            if (!match)
                return `No project named ${project}. Projects: ${peers.map((b) => b.projectName).join(", ")}.`;
            return `**${match.projectName}**\n${match.statusText()}`;
        }
        if (peers.length <= 1)
            return this.statusText();
        const mine = fromOwnChannel ? `**${this.projectName}**\n${this.statusText()}\n\n` : "";
        return `${mine}All projects:\n${peers.map((b) => b.summaryLine()).join("\n")}`;
    }
    agentsText() {
        const active = this.ledger.listAgents().filter((a) => !TERMINAL_AGENT_STATUSES.includes(a.status));
        if (!active.length)
            return "No active agents.";
        return active
            .map((a) => `\`${a.id}\` ${a.status}${a.task_id ? ` on ${a.task_id}` : ""}${a.branch ? ` (${a.branch})` : ""}${a.last_summary ? `: ${a.last_summary.slice(0, 150)}` : ""}`)
            .join("\n");
    }
}
