/**
 * ntfy (https://ntfy.sh or self-hosted). `url` is the full topic URL, for example
 * https://ntfy.sh/my-secret-topic. Pick a topic name nobody can guess.
 */
export class NtfyNotifier {
    url;
    fetchImpl;
    constructor(url, fetchImpl = fetch) {
        this.url = url;
        this.fetchImpl = fetchImpl;
    }
    async push(title, message, priority = "high") {
        const res = await this.fetchImpl(this.url, {
            method: "POST",
            headers: { Title: title.replace(/[^\x20-\x7E]/g, "?"), Priority: priority === "high" ? "4" : "3", Tags: "orchid" },
            body: message,
        });
        if (!res.ok)
            throw new Error(`ntfy returned HTTP ${res.status}`);
    }
}
/** Records pushes; for tests and for running without a fallback. */
export class MemoryNotifier {
    pushed = [];
    async push(title, message) {
        this.pushed.push({ title, message });
    }
}
