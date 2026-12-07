import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { rateLimiter } from '../../src/rate-limiter.js';
import { registry } from '../../src/providers/registry.js';
import { FakeProvider } from '../helpers/fake-provider.js';
import { getDomainAtLevel } from '../../src/dispatcher.js';
import { evaluateDispatch, resolveDispatchOrder, saveRule } from '../../src/dispatch-rules.js';
import { getDb } from '../../src/db.js';

describe('Property tests: RateLimiter & Dispatch Rules (ff5033b, 57f4abc, b16c5c1, e97839c, 652caff)', () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const name of ['prop-rl-a', 'prop-rl-b']) registry.unregister(name);
  });

  it('ff5033b / 57f4abc: stateful RateLimiter never exceeds createPerMinute, keeps cooldowns monotonic, and prunes pollWindows', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.array(
          fc.oneof(
            fc.record({ op: fc.constant('reserve' as const), p: fc.constantFrom('prop-rl-a', 'prop-rl-b') }),
            fc.record({ op: fc.constant('refund' as const), p: fc.constantFrom('prop-rl-a', 'prop-rl-b'), idx: fc.nat(10) }),
            fc.record({ op: fc.constant('success' as const), p: fc.constantFrom('prop-rl-a', 'prop-rl-b') }),
            fc.record({ op: fc.constant('ratelimit' as const), p: fc.constantFrom('prop-rl-a', 'prop-rl-b'), sec: fc.integer({ min: 1, max: 600 }) }),
            fc.record({ op: fc.constant('transient' as const), p: fc.constantFrom('prop-rl-a', 'prop-rl-b') }),
            fc.record({ op: fc.constant('poll' as const), p: fc.constantFrom('prop-rl-a', 'prop-rl-b') }),
            fc.record({ op: fc.constant('advance' as const), ms: fc.integer({ min: 100, max: 70_000 }) }),
          ),
          { minLength: 10, maxLength: 60 },
        ),
        (limit, actions) => {
          vi.useFakeTimers();
          let now = 1_750_000_000_000;
          vi.setSystemTime(now);
          rateLimiter.reset();
          registry.register(new FakeProvider({ name: 'prop-rl-a', rateLimit: { createPerMinute: limit, pollPerMinute: 0 } }));
          registry.register(new FakeProvider({ name: 'prop-rl-b', rateLimit: { createPerMinute: limit, pollPerMinute: 0 } }));

          const activeIds: Record<string, string[]> = { 'prop-rl-a': [], 'prop-rl-b': [] };
          const pollTs: Record<string, number[]> = { 'prop-rl-a': [], 'prop-rl-b': [] };

          for (const act of actions) {
            if (act.op === 'advance') {
              now += act.ms;
              vi.setSystemTime(now);
            } else if (act.op === 'reserve') {
              const beforeCool = rateLimiter.getCreateStatus(act.p);
              const id = rateLimiter.reserveCreate(act.p);
              const after = rateLimiter.getCreateStatus(act.p);
              expect(after.currentCount).toBeLessThanOrEqual(limit);
              if (!beforeCool.available) expect(id).toBeNull();
              if (id) activeIds[act.p].push(id);
            } else if (act.op === 'refund') {
              const list = activeIds[act.p];
              const target = list.length ? list[act.idx % list.length] : 'non-existent';
              const before = rateLimiter.getCreateStatus(act.p).currentCount;
              rateLimiter.refundCreate(act.p, target);
              const after = rateLimiter.getCreateStatus(act.p).currentCount;
              expect(after).toBeGreaterThanOrEqual(0);
              expect(after).toBeLessThanOrEqual(before);
              // Idempotent second refund
              rateLimiter.refundCreate(act.p, target);
              expect(rateLimiter.getCreateStatus(act.p).currentCount).toBe(after);
            } else if (act.op === 'success') {
              rateLimiter.recordCreateSuccess(act.p);
              expect(rateLimiter.getCreateStatus(act.p).cooldownReason).toBeNull();
            } else if (act.op === 'ratelimit') {
              const prev = rateLimiter.getCreateStatus(act.p);
              const prevDeadline = prev.cooldownReason && prev.nextAvailableAt ? Date.parse(prev.nextAvailableAt) : 0;
              rateLimiter.recordRateLimitFailure(act.p, String(act.sec));
              const next = rateLimiter.getCreateStatus(act.p);
              const nextDeadline = next.nextAvailableAt ? Date.parse(next.nextAvailableAt) : 0;
              if (prevDeadline > now) expect(nextDeadline).toBeGreaterThanOrEqual(prevDeadline);
            } else if (act.op === 'transient') {
              const prev = rateLimiter.getCreateStatus(act.p);
              const prevDeadline = prev.cooldownReason && prev.nextAvailableAt ? Date.parse(prev.nextAvailableAt) : 0;
              rateLimiter.recordTransientFailure(act.p);
              const next = rateLimiter.getCreateStatus(act.p);
              const nextDeadline = next.nextAvailableAt ? Date.parse(next.nextAvailableAt) : 0;
              if (prevDeadline > now) expect(nextDeadline).toBeGreaterThanOrEqual(prevDeadline);
            } else if (act.op === 'poll') {
              rateLimiter.recordPoll(act.p);
              pollTs[act.p].push(now);
              const recent = pollTs[act.p].filter((t) => t > now - 60_000);
              pollTs[act.p] = recent;
              expect(rateLimiter.getPollStatus(act.p).currentCount).toBe(recent.length);
            }
          }
          vi.useRealTimers();
        },
      ),
      { numRuns: 30 },
    );
  });

  it('b16c5c1 / e97839c: resolveDispatchOrder & evaluateDispatch invariants hold for arbitrary rules', () => {
    const allRegistered = registry.getAll().map((p) => p.meta.name);
    fc.assert(
      fc.property(
        fc.shuffledSubarray(allRegistered, { minLength: 1, maxLength: Math.min(5, allRegistered.length) }),
        fc.constantFrom<'append' | 'exclude'>('append', 'exclude'),
        fc.boolean(),
        fc.boolean(),
        (svcOrder, others, disableFirst, manualSecond) => {
          getDb().prepare(`DELETE FROM dispatch_rules`).run();
          getDb().prepare(`UPDATE provider_config SET enabled = 1, auto_dispatch = 1`).run();

          saveRule('prop.example.org'.replace('example.org', 'svc.io'), { order: svcOrder, others });
          if (disableFirst) {
            getDb().prepare(`UPDATE provider_config SET enabled = 0 WHERE provider = ?`).run(svcOrder[0]);
          }
          if (manualSecond && allRegistered.length > 1) {
            const target = allRegistered.find((n) => !svcOrder.includes(n)) ?? svcOrder[0];
            getDb().prepare(`UPDATE provider_config SET auto_dispatch = 0 WHERE provider = ?`).run(target);
          }

          const resolved = resolveDispatchOrder('prop.svc.io');
          expect(new Set(resolved.order).size).toBe(resolved.order.length);
          if (others === 'exclude') {
            expect(resolved.order).toEqual(svcOrder);
          } else {
            for (const name of allRegistered) expect(resolved.order).toContain(name);
          }

          const evaluated = evaluateDispatch({ service: 'prop.svc.io', needPolling: true });
          const byName = new Map(evaluated.candidates.map((c) => [c.provider, c]));
          if (disableFirst) {
            expect(byName.get(svcOrder[0])).toMatchObject({ eligible: false, reason: 'disabled' });
          }
          // Every provider named by the service rule is never rejected as manual_only.
          for (const named of svcOrder) {
            expect(byName.get(named)?.reason).not.toBe('manual_only');
          }
        },
      ),
      { numRuns: 25 },
    );
  });

  it('getDomainAtLevel returns at most `level` labels and is always a dot-boundary suffix', () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z0-9]{1,8}$/), { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 1, max: 6 }),
        (labels, level) => {
          const domain = labels.join('.');
          const out = getDomainAtLevel(domain, level);
          expect(out.split('.').length).toBeLessThanOrEqual(level);
          expect(domain === out || domain.endsWith(`.${out}`)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});
