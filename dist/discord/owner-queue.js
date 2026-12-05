const KEY = "owner.queue";
/**
 * The owner's messages the orchestrator has not finished answering, in the ledger so a restart
 * does not lose them. At least once: a message whose turn ended as Orchid stopped is sent again.
 */
export class OwnerQueue {
    ledger;
    constructor(ledger) {
        this.ledger = ledger;
    }
    list() {
        return JSON.parse(this.ledger.getSetting(KEY) ?? "[]");
    }
    /** Add a message at the end (replacing an earlier entry for it); returns its seq. */
    add(entry) {
        const items = this.list();
        const seq = Math.max(0, ...items.map((i) => i.seq)) + 1;
        this.save([...items.filter((i) => i.id !== entry.id), { ...entry, seq }]);
        return seq;
    }
    /** The owner edited a message that still waits. */
    edit(id, text) {
        this.save(this.list().map((i) => (i.id === id ? { ...i, text, original: text } : i)));
    }
    /** The turn that read this relay of the message finished. */
    remove(id, seq) {
        const items = this.list();
        const kept = items.filter((i) => !(i.id === id && i.seq === seq));
        if (kept.length !== items.length)
            this.save(kept);
    }
    /** Take every entry, for sending again after a restart. */
    drain() {
        const items = this.list();
        if (items.length)
            this.save([]);
        return items;
    }
    save(items) {
        this.ledger.setSetting(KEY, items.length ? JSON.stringify(items) : undefined);
    }
}
