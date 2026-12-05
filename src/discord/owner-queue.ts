import type { Ledger } from "../ledger/ledger.js";

/** One owner message relayed to the orchestrator whose turn has not finished yet. */
export interface QueuedOwnerMessage {
  /** The Discord message id; one entry per message. */
  id: string;
  channelId: string;
  /** What the orchestrator is sent. */
  text: string;
  /** What the owner wrote (differs from `text` for an edit relayed as a correction). */
  original: string;
  mode: "new" | "revise";
  /** Which relay of this message the entry belongs to, so a finished earlier relay does not remove a later one. */
  seq: number;
}

const KEY = "owner.queue";

/**
 * The owner's messages the orchestrator has not finished answering, in the ledger so a restart
 * does not lose them. At least once: a message whose turn ended as Orchid stopped is sent again.
 */
export class OwnerQueue {
  constructor(private readonly ledger: Ledger) {}

  list(): QueuedOwnerMessage[] {
    return JSON.parse(this.ledger.getSetting(KEY) ?? "[]") as QueuedOwnerMessage[];
  }

  /** Add a message at the end (replacing an earlier entry for it); returns its seq. */
  add(entry: Omit<QueuedOwnerMessage, "seq">): number {
    const items = this.list();
    const seq = Math.max(0, ...items.map((i) => i.seq)) + 1;
    this.save([...items.filter((i) => i.id !== entry.id), { ...entry, seq }]);
    return seq;
  }

  /** The owner edited a message that still waits. */
  edit(id: string, text: string): void {
    this.save(this.list().map((i) => (i.id === id ? { ...i, text, original: text } : i)));
  }

  /** The turn that read this relay of the message finished. */
  remove(id: string, seq: number): void {
    const items = this.list();
    const kept = items.filter((i) => !(i.id === id && i.seq === seq));
    if (kept.length !== items.length) this.save(kept);
  }

  /** Take every entry, for sending again after a restart. */
  drain(): QueuedOwnerMessage[] {
    const items = this.list();
    if (items.length) this.save([]);
    return items;
  }

  private save(items: QueuedOwnerMessage[]): void {
    this.ledger.setSetting(KEY, items.length ? JSON.stringify(items) : undefined);
  }
}
