/** A push fallback for when Discord cannot be reached. */
export interface PushNotifier {
  push(title: string, message: string, priority?: "default" | "high"): Promise<void>;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number }>;

/**
 * ntfy (https://ntfy.sh or self-hosted). `url` is the full topic URL, for example
 * https://ntfy.sh/my-secret-topic. Pick a topic name nobody can guess.
 */
export class NtfyNotifier implements PushNotifier {
  constructor(
    private readonly url: string,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
  ) {}

  async push(title: string, message: string, priority: "default" | "high" = "high"): Promise<void> {
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { Title: title.replace(/[^\x20-\x7E]/g, "?"), Priority: priority === "high" ? "4" : "3", Tags: "orchid" },
      body: message,
    });
    if (!res.ok) throw new Error(`ntfy returned HTTP ${res.status}`);
  }
}

/** Records pushes; for tests and for running without a fallback. */
export class MemoryNotifier implements PushNotifier {
  readonly pushed: { title: string; message: string }[] = [];
  async push(title: string, message: string): Promise<void> {
    this.pushed.push({ title, message });
  }
}
