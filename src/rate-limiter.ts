import { nanoid } from 'nanoid';
import { registry } from './providers/registry.js';

interface Queue<T> {
  items: T[];
  head: number;
}

interface CreateReservation {
  id: string;
  timestamp: number;
}

export interface RateLimitStatus {
  provider: string;
  maxPerWindow: number;
  windowSeconds: number;
  currentCount: number;
  available: boolean;
  nextAvailableAt: string | null;
  cooldownReason?: string | null;
}

class RateLimiter {
  private createWindows = new Map<string, Queue<CreateReservation>>();
  private pollWindows = new Map<string, Queue<number>>();
  private cooldowns = new Map<string, number>();
  private cooldownReasons = new Map<string, string>();
  private rateLimitFailures = new Map<string, number>();

  private getOrCreateQueue<T>(map: Map<string, Queue<T>>, provider: string): Queue<T> {
    let q = map.get(provider);
    if (!q) {
      q = { items: [], head: 0 };
      map.set(provider, q);
    }
    return q;
  }

  private pruneQueue<T>(q: Queue<T>, cutoff: number, getTs: (item: T) => number): number {
    const items = q.items;
    let head = q.head;
    while (head < items.length && getTs(items[head]) <= cutoff) {
      head++;
    }
    if (head >= 64 && head * 2 >= items.length) {
      q.items = items.slice(head);
      q.head = 0;
    } else {
      q.head = head;
    }
    return q.items.length - q.head;
  }

  private insertByTime<T>(q: Queue<T>, item: T, timestamp: number, getTimestamp: (item: T) => number): void {
    let index = q.items.length;
    // Ordinarily this is a push. If the wall clock moved back, insert before
    // newer entries so the head still identifies what expires next.
    while (index > q.head && getTimestamp(q.items[index - 1]) > timestamp) index--;
    if (index === q.items.length) q.items.push(item);
    else q.items.splice(index, 0, item);
  }

  private prunePollWindow(provider: string, now = Date.now()): Queue<number> {
    const q = this.getOrCreateQueue(this.pollWindows, provider);
    this.pruneQueue(q, now - 60_000, (t) => t);
    return q;
  }

  private getCreateQueue(provider: string, now = Date.now()): Queue<CreateReservation> {
    const q = this.getOrCreateQueue(this.createWindows, provider);
    this.pruneQueue(q, now - 60_000, (entry) => entry.timestamp);
    return q;
  }

  /** Refund only the named request after proving it produced no asset. */
  refundCreate(provider: string, reservationId: string): void {
    const q = this.createWindows.get(provider);
    if (!q) return;
    for (let i = q.head; i < q.items.length; i++) {
      if (q.items[i].id === reservationId) {
        q.items.splice(i, 1);
        return;
      }
    }
  }

  /** The availability check and reservation are synchronous, before any await. */
  reserveCreate(provider: string): string | null {
    if (!this.isCreateAvailable(provider)) return null;
    const now = Date.now();
    const id = nanoid();
    this.insertByTime(this.getCreateQueue(provider, now), { id, timestamp: now }, now, entry => entry.timestamp);
    return id;
  }

  recordPoll(provider: string): void {
    const now = Date.now();
    const q = this.prunePollWindow(provider, now);
    this.insertByTime(q, now, now, timestamp => timestamp);
  }

  /**
   * A cooldown can only be extended, never cut short. The writers are
   * in-flight requests that started before the provider went cold (dispatch
   * never calls a provider that is already cooling down), so a later, shorter
   * verdict — a 30 s transient after a 600 s Retry-After — is stale, not
   * fresher. The reason travels with the deadline that wins.
   */
  setCooldown(provider: string, untilMs: number, reason = 'cooldown'): void {
    const current = this.cooldowns.get(provider);
    if (current !== undefined && current > Date.now() && current >= untilMs) return;
    this.cooldowns.set(provider, untilMs);
    this.cooldownReasons.set(provider, reason);
  }

  clearCooldown(provider: string): void {
    this.cooldowns.delete(provider);
    this.cooldownReasons.delete(provider);
    this.rateLimitFailures.delete(provider);
  }

  recordCreateSuccess(provider: string): void {
    this.clearCooldown(provider);
  }

  recordRateLimitFailure(provider: string, retryAfter?: string): void {
    const now = Date.now();
    const retryAfterMs = this.parseRetryAfter(retryAfter, now);
    let delayMs = retryAfterMs;
    if (delayMs === null) {
      const failures = (this.rateLimitFailures.get(provider) ?? 0) + 1;
      this.rateLimitFailures.set(provider, failures);
      delayMs = Math.min(60_000 * 2 ** (failures - 1), 600_000);
    }
    this.setCooldown(provider, now + delayMs, 'rate-limit');
  }

  recordTransientFailure(provider: string): void {
    this.setCooldown(provider, Date.now() + 30_000, 'transient-error');
  }

  private parseRetryAfter(retryAfter: string | undefined, now: number): number | null {
    if (!retryAfter) return null;
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 600_000);
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) return Math.min(Math.max(dateMs - now, 0), 600_000);
    return null;
  }

  isCreateAvailable(provider: string): boolean {
    const cooldown = this.cooldowns.get(provider);
    if (cooldown && Date.now() < cooldown) return false;

    const p = registry.get(provider);
    if (!p) return false;

    const limit = p.meta?.rateLimit?.createPerMinute ?? 0;
    if (limit <= 0) return true;

    const q = this.getCreateQueue(provider);
    return (q.items.length - q.head) < limit;
  }

  isPollAvailable(provider: string): boolean {
    const p = registry.get(provider);
    if (!p) return false;

    const limit = p.meta?.rateLimit?.pollPerMinute ?? 0;
    if (limit <= 0) return true;

    const q = this.prunePollWindow(provider);
    return (q.items.length - q.head) < limit;
  }

  getPollStatus(provider: string): RateLimitStatus {
    return this.getStatus(provider, 'poll');
  }

  getCreateStatus(provider: string): RateLimitStatus {
    return this.getStatus(provider, 'create');
  }

  private getStatus(provider: string, type: 'create' | 'poll'): RateLimitStatus {
    const p = registry.get(provider);
    const limit = type === 'create'
      ? (p?.meta?.rateLimit?.createPerMinute ?? 0)
      : (p?.meta?.rateLimit?.pollPerMinute ?? 0);
    const windowMs = 60_000;
    const now = Date.now();

    let count: number;
    let oldestTimestamp: number | undefined;
    if (type === 'create') {
      const q = this.getCreateQueue(provider, now);
      count = q.items.length - q.head;
      oldestTimestamp = count > 0 ? q.items[q.head].timestamp : undefined;
    } else {
      const q = this.prunePollWindow(provider, now);
      count = q.items.length - q.head;
      oldestTimestamp = count > 0 ? q.items[q.head] : undefined;
    }

    const cooldown = type === 'create' ? this.cooldowns.get(provider) : undefined;
    const inCooldown = cooldown ? now < cooldown : false;
    if (cooldown && !inCooldown && type === 'create') {
      this.cooldowns.delete(provider);
      this.cooldownReasons.delete(provider);
    }

    let nextAvailableAt: string | null = null;
    if (inCooldown && cooldown) {
      nextAvailableAt = new Date(cooldown).toISOString();
    } else if (limit > 0 && count >= limit && oldestTimestamp !== undefined) {
      nextAvailableAt = new Date(oldestTimestamp + windowMs).toISOString();
    }

    return {
      provider,
      maxPerWindow: limit,
      windowSeconds: 60,
      currentCount: count,
      available: !inCooldown && (limit <= 0 || count < limit),
      nextAvailableAt,
      cooldownReason: inCooldown ? (this.cooldownReasons.get(provider) ?? 'cooldown') : null,
    };
  }

  reset(): void {
    this.createWindows.clear();
    this.pollWindows.clear();
    this.cooldowns.clear();
    this.cooldownReasons.clear();
    this.rateLimitFailures.clear();
  }
}

export const rateLimiter = new RateLimiter();
