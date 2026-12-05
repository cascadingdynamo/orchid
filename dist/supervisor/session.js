/**
 * The slice of a Claude session the supervisor drives. The Agent SDK adapter and
 * the scripted fake both implement it, so the supervisor is tested offline.
 */
/** An async queue: push values in, iterate them out. Used by both runners. */
export class AsyncQueue {
    items = [];
    waiters = [];
    closed = false;
    push(item) {
        if (this.closed)
            return;
        const waiter = this.waiters.shift();
        if (waiter)
            waiter({ value: item, done: false });
        else
            this.items.push(item);
    }
    end() {
        this.closed = true;
        for (const w of this.waiters.splice(0))
            w({ value: undefined, done: true });
    }
    get isClosed() {
        return this.closed;
    }
    [Symbol.asyncIterator]() {
        return {
            next: () => {
                if (this.items.length)
                    return Promise.resolve({ value: this.items.shift(), done: false });
                if (this.closed)
                    return Promise.resolve({ value: undefined, done: true });
                return new Promise((resolve) => this.waiters.push(resolve));
            },
            return: () => {
                this.end();
                return Promise.resolve({ value: undefined, done: true });
            },
        };
    }
}
