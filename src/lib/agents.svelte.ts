import type { AgentGrant, AgentMessage, AgentPage } from "#shared/protocol.js";

type Channel = { channel: string; count: number; lastSeq: number };

/** read-only agent board state; live updates arrive through the SpaceStore socket */
export class AgentStore {
  messages = $state<AgentMessage[]>([]);
  hasMore = $state(false);
  channels = $state<Channel[]>([]);
  grants = $state<AgentGrant[]>([]);
  channel = $state<string | null>(null);
  loaded = $state(false);

  #generation = 0;

  async load(): Promise<void> {
    await Promise.all([this.#loadMessages(), this.#loadChannels(), this.loadGrants()]);
    this.loaded = true;
  }

  async selectChannel(channel: string | null): Promise<void> {
    if (channel === this.channel) return;
    this.channel = channel;
    await this.#loadMessages();
  }

  async loadOlder(): Promise<void> {
    const oldest = this.messages[0];
    if (!this.hasMore || !oldest) return;
    const page = await this.#fetchPage(oldest.seq);
    if (!page) return;
    const known = new Set(this.messages.map((m) => m.seq));
    this.messages = [...page.messages.filter((m) => !known.has(m.seq)), ...this.messages];
    this.hasMore = page.hasMore;
  }

  receive(message: AgentMessage): void {
    const entry = this.channels.find((c) => c.channel === message.channel);
    if (entry) {
      entry.count += 1;
      entry.lastSeq = message.seq;
    } else this.channels.push({ channel: message.channel, count: 1, lastSeq: message.seq });
    this.channels.sort((a, b) => b.lastSeq - a.lastSeq);
    if (this.channel !== null && this.channel !== message.channel) return;
    if (this.messages.some((m) => m.seq === message.seq)) return;
    this.messages.push(message);
    this.messages.sort((a, b) => a.seq - b.seq);
  }

  async loadGrants(): Promise<void> {
    try {
      const res = await fetch("/api/agent/grants");
      if (res.status !== 200) return;
      this.grants = ((await res.json()) as { grants: AgentGrant[] }).grants;
    } catch {
      // the panel keeps its last known list
    }
  }

  async revoke(id: string): Promise<boolean> {
    try {
      const res = await fetch("/api/agent/grants/" + id, { method: "DELETE" });
      if (res.status !== 200 && res.status !== 404) return false;
      this.grants = this.grants.filter((g) => g.id !== id);
      return true;
    } catch {
      return false;
    }
  }

  async #fetchPage(before?: number): Promise<AgentPage | null> {
    const params = new URLSearchParams();
    if (this.channel !== null) params.set("channel", this.channel);
    if (before !== undefined) params.set("before", String(before));
    try {
      const res = await fetch("/api/agent/messages?" + params.toString());
      if (res.status !== 200) return null;
      return (await res.json()) as AgentPage;
    } catch {
      return null;
    }
  }

  async #loadMessages(): Promise<void> {
    // a slow response for a previously selected channel must not overwrite the current one
    const generation = ++this.#generation;
    const page = await this.#fetchPage();
    if (!page || generation !== this.#generation) return;
    // keep live posts that raced ahead of this response
    const newest = page.messages.at(-1)?.seq ?? 0;
    const live = this.messages.filter(
      (m) => m.seq > newest && (this.channel === null || m.channel === this.channel),
    );
    this.messages = [...page.messages, ...live];
    this.hasMore = page.hasMore;
  }

  async #loadChannels(): Promise<void> {
    try {
      const res = await fetch("/api/agent/channels");
      if (res.status !== 200) return;
      this.channels = ((await res.json()) as { channels: Channel[] }).channels;
    } catch {
      // chips fall back to channels seen live
    }
  }
}
