import { AsyncQueue, } from "./session.js";
export class FakeSession {
    options;
    script;
    queue = new AsyncQueue();
    received = [];
    usage = { fraction: 0.1, totalTokens: 20_000, maxTokens: 200_000 };
    closed = false;
    interrupted = 0;
    /** The running total each turn_end reports as costUsd, as the SDK's total_cost_usd does; unset reports none. */
    cost;
    /** What reloadPlugins does: apply, hold for the prompt cache, or refuse as busy. */
    reloadResult = "ok";
    reloads = [];
    /** The model a session started without one runs on. */
    static defaultModel = "claude-default-1";
    /** The Claude Code version the init event reports. */
    static claudeVersion;
    /** What the init event says the session loaded (#266). */
    static loaded;
    inbox = [];
    busy = false;
    turnEnded = false;
    constructor(options, script) {
        this.options = options;
        this.script = script;
        this.sandbox = options.sandbox;
        this.queue.push({ type: "init", sessionId: options.sessionId, ...(FakeSession.claudeVersion ? { claudeVersion: FakeSession.claudeVersion } : {}), ...(FakeSession.loaded ? { loaded: FakeSession.loaded } : {}) });
        // As Claude Code does at init: the model it runs on, the one asked for or its default.
        options.onModel?.({ type: "running", model: options.model ?? FakeSession.defaultModel });
        this.inbox.push(options.firstMessage);
        queueMicrotask(() => void this.pump());
    }
    get events() {
        return this.queue;
    }
    async reloadPlugins(options) {
        this.reloads.push(options);
        if (this.reloadResult === "busy")
            throw Object.assign(new Error("session busy"), { errorCode: "reload_plugins_busy" });
        return { held: this.reloadResult === "held" };
    }
    /** The sandbox the session runs in now: its start's, or the last update's. */
    sandbox;
    async updateSandbox(settings) {
        this.sandbox = settings;
    }
    emit(event) {
        this.queue.push(event);
    }
    setUsage(fraction) {
        this.usage = { fraction, totalTokens: Math.round(fraction * 200_000), maxTokens: 200_000 };
    }
    /** The model declined a request: with `to`, Claude Code went on with it there, as its refusal fallback does. */
    decline(from, to, category = "cyber") {
        this.options.onModel?.({ type: "declined", from, ...(to ? { to } : {}), category });
    }
    /** End the current turn now (for scripts that want to fail it or end it early). */
    endTurn(ok = true, error) {
        this.turnEnded = true;
        this.emit({ type: "turn_end", ok, error, ...this.costField() });
    }
    /** Claude Code running the Skill tool: its PreToolUse hook fires, canUseTool is not asked (#263). */
    useSkill(name, agentId) {
        this.options.onSkill?.(name, agentId ? { agentId } : {});
    }
    /** A Bash call finished with this output (`failed`: it failed): what Orchid's PostToolUse hook adds to the agent's context. */
    bashResult(command, output, agentId, failed = true) {
        return this.options.afterBash?.(command, output, agentId ? { agentId, failed } : { failed });
    }
    /** Simulate the process dying. */
    crash(error = "process exited with code 1") {
        this.closed = true;
        this.emit({ type: "exit", error });
        this.queue.end();
    }
    costField() {
        return this.cost === undefined ? {} : { costUsd: this.cost };
    }
    send(text) {
        if (this.closed)
            throw new Error("Session is closed");
        this.inbox.push(text);
        void this.pump();
    }
    async pump() {
        if (this.busy)
            return;
        this.busy = true;
        try {
            while (this.inbox.length && !this.closed) {
                const message = this.inbox.shift();
                this.received.push(message);
                this.turnEnded = false;
                await this.script(message, this);
                if (!this.turnEnded && !this.closed)
                    this.emit({ type: "turn_end", ok: true, ...this.costField() });
            }
        }
        finally {
            this.busy = false;
        }
    }
    async contextUsage() {
        return this.usage;
    }
    async interrupt() {
        this.interrupted++;
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.emit({ type: "exit" });
        this.queue.end();
    }
}
export class FakeSessionRunner {
    script;
    sessions = [];
    constructor(script = () => { }) {
        this.script = script;
    }
    /** Tests run anywhere; a test that needs the sandbox missing sets this. */
    support = { supported: true, missing: [] };
    sandboxSupport() {
        return this.support;
    }
    start(options) {
        const session = new FakeSession(options, (m, s) => this.script(m, s));
        this.sessions.push(session);
        return session;
    }
    get current() {
        return this.sessions.at(-1);
    }
}
