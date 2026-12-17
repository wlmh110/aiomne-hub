/**
 * Replay window for one (agent, topic) stream.
 *
 * The hub records every `event` an agent pushes here even when nobody is
 * subscribed, so a UI that reconnects and subscribes with `since` can catch up
 * without asking the agent to replay. Bounds: last 300 events or 5 minutes,
 * whichever is smaller (see MAX_EVENTS_PER_TOPIC / RING_TTL_MS in hub.ts).
 */

export interface RingItem<T> {
  seq: number;
  /** Unix ms when the hub received the event. */
  at: number;
  data: T;
}

export class EventRing<T> {
  private items: RingItem<T>[] = [];

  constructor(
    readonly maxEvents = 300,
    readonly ttlMs = 5 * 60_000,
  ) {}

  /** Append an event, dropping expired entries and old events beyond capacity. */
  push(seq: number, data: T, at = Date.now()): void {
    this.prune(at);
    this.items.push({ seq, at, data });
    while (this.items.length > this.maxEvents) this.items.shift();
  }

  /** Drop entries older than the TTL. */
  prune(now = Date.now()): void {
    const cutoff = now - this.ttlMs;
    let drop = 0;
    while (drop < this.items.length) {
      const item = this.items[drop];
      if (!item || item.at >= cutoff) break;
      drop++;
    }
    if (drop > 0) this.items.splice(0, drop);
  }

  oldestSeq(now = Date.now()): number | null {
    this.prune(now);
    return this.items[0]?.seq ?? null;
  }

  newestSeq(now = Date.now()): number | null {
    this.prune(now);
    return this.items[this.items.length - 1]?.seq ?? null;
  }

  /** Buffered events with `seq >= from`, oldest first. */
  since(from: number, now = Date.now()): RingItem<T>[] {
    this.prune(now);
    return this.items.filter((item) => item.seq >= from);
  }

  /** The newest `limit` events, oldest first. */
  tail(limit: number, now = Date.now()): RingItem<T>[] {
    this.prune(now);
    if (limit >= this.items.length) return [...this.items];
    return this.items.slice(this.items.length - Math.max(0, limit));
  }

  get size(): number {
    return this.items.length;
  }
}
