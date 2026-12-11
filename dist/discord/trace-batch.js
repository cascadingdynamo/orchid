import { MAX_MESSAGE } from "./chat.js";
import { report } from "../output/report.js";
/**
 * Actor trace lines for #activity, at most one post or edit a minute. While the last batch is
 * still the newest post in the channel and has room, new lines are appended to it by an edit,
 * so a busy hour reads as one growing message instead of many pings.
 */
export class TraceBatch {
    send;
    edit;
    o;
    pending = [];
    last;
    lastFlush = Number.NEGATIVE_INFINITY;
    constructor(send, edit, o = {}) {
        this.send = send;
        this.edit = edit;
        this.o = o;
    }
    add(line, at = this.now()) {
        this.pending.push(`<t:${Math.round(at / 1000)}:t> ${line}`);
    }
    /** Something else was posted in the channel: the next batch starts a new message below it. */
    interrupted() {
        this.last = undefined;
    }
    get waiting() {
        return this.pending.length;
    }
    /** Post what is waiting, once a minute; `force` posts now (on stop). */
    async flush(force = false) {
        if (!this.pending.length)
            return;
        const now = this.now();
        if (!force && now - this.lastFlush < (this.o.everyMs ?? 60_000))
            return;
        this.lastFlush = now;
        const lines = this.pending.splice(0);
        try {
            let text = this.last ? `${this.last.text}\n${lines.join("\n")}` : lines.join("\n");
            if (this.last && text.length <= MAX_MESSAGE) {
                await this.edit(this.last.id, text);
                this.last = { id: this.last.id, text };
                return;
            }
            // A new message: as many lines as fit; the rest wait for the next minute.
            text = "";
            while (lines.length && (text ? text.length + 1 : 0) + lines[0].length <= MAX_MESSAGE)
                text += (text ? "\n" : "") + lines.shift();
            if (!text)
                text = lines.shift().slice(0, MAX_MESSAGE);
            this.pending.unshift(...lines);
            const { id } = await this.send(text);
            this.last = { id, text };
        }
        catch (err) {
            // Lost lines stay in the ledger as actor.trace events; Discord is only the view.
            report("diagnostic", `posting actor traces failed: ${err.message}`, { severity: "error" });
            this.last = undefined;
        }
    }
    now() {
        return (this.o.now ?? Date.now)();
    }
}
