import { afterEach, describe, expect, it, vi } from 'vitest';
import { rateLimiter } from '../src/rate-limiter.js';
import { registry } from '../src/providers/registry.js';
import { FakeProvider } from './helpers/fake-provider.js';

// A refund belongs to one request, even when other requests finish first.
describe('create reservations', () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const name of ['reserved', 'cold-reservation-provider', 'other-reserved']) registry.unregister(name);
  });

  function setup(name = 'reserved', limit = 2): void {
    registry.register(new FakeProvider({ name, rateLimit: { createPerMinute: limit, pollPerMinute: 0 } }));
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-07T00:00:00Z'));
  }

  it('checks and reserves capacity atomically, including cooldowns and unknown providers', () => {
    setup('reserved', 1);
    expect(rateLimiter.reserveCreate('reserved')).toEqual(expect.any(String));
    expect(rateLimiter.reserveCreate('reserved')).toBeNull();
    expect(rateLimiter.getCreateStatus('reserved').currentCount).toBe(1);
    expect(rateLimiter.reserveCreate('unknown-reservation-provider')).toBeNull();
    rateLimiter.setCooldown('cold-reservation-provider', Date.now() + 60_000);
    registry.register(new FakeProvider({ name: 'cold-reservation-provider' }));
    expect(rateLimiter.reserveCreate('cold-reservation-provider')).toBeNull();
    expect(rateLimiter.getCreateStatus('cold-reservation-provider').currentCount).toBe(0);
  });
});

describe('rate limiter cooldowns never shorten', () => {
  // Two creates in flight on the same provider: one gets 429 Retry-After 600,
  // the other times out on getDomains a moment later. The later, shorter
  // transient verdict must not reopen the provider after 30 s.
  it('keeps a longer rate-limit cooldown when a transient failure lands after it', () => {
    registry.register(new FakeProvider({ name: 'cool-a' }));
    rateLimiter.recordRateLimitFailure('cool-a', '600');
    const before = rateLimiter.getCreateStatus('cool-a');

    rateLimiter.recordTransientFailure('cool-a');
    const after = rateLimiter.getCreateStatus('cool-a');

    expect(after.available).toBe(false);
    expect(after.cooldownReason).toBe('rate-limit');
    expect(after.nextAvailableAt).toBe(before.nextAvailableAt);
    expect(Date.parse(after.nextAvailableAt!) - Date.now()).toBeGreaterThan(500_000);
    registry.unregister('cool-a');
  });
});
