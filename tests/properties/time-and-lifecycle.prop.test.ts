import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { parseTimestamp, providerTime, toUtcIso, utcFields } from '../../src/time.js';
import {
  isMessageWithinInboxLifetime,
  parseInboxEndTimestamp,
  parseInboxStartTimestamp,
} from '../../src/inbox-lifecycle.js';
import { imapLeasesOverlap, overlappingImapLeaseIds } from '../../src/db.js';

const pad2 = (n: number) => String(n).padStart(2, '0');

const arbValidDateParts = fc.record({
  year: fc.integer({ min: 2000, max: 2035 }),
  month: fc.integer({ min: 1, max: 12 }),
  day: fc.integer({ min: 1, max: 28 }),
  hour: fc.integer({ min: 0, max: 23 }),
  minute: fc.integer({ min: 0, max: 59 }),
  second: fc.integer({ min: 0, max: 59 }),
  ms: fc.integer({ min: 0, max: 999 }),
});

describe('Property tests: time contract & inbox lifecycle (fb6e598, 151bd0d)', () => {

  it('fb6e598: providerTime enforces explicit zone for iso and handles unix seconds/ms bounds', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2_000_000_000 }), (sec) => {
        const fromSec = providerTime(sec, 'unix_seconds');
        const fromMs = providerTime(sec * 1000, 'unix_milliseconds');
        expect(fromSec).toBe(new Date(sec * 1000).toISOString());
        expect(fromMs).toBe(fromSec);

        // Zone-less string in 'iso' mode must be rejected, but accepted in 'utc' mode.
        const bare = fromSec.slice(0, 19).replace('T', ' ');
        expect(providerTime(bare, 'iso')).toBe('');
        expect(providerTime(bare, 'utc')).toBe(new Date(Math.floor(sec) * 1000).toISOString());
      }),
      { numRuns: 100 },
    );
  });

  it('151bd0d: inbox lifetime enforces [created_at + 1s, min(closed_at, expires_at)) and fails closed when closed end unknown', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_700_000_000, max: 1_800_000_000 }),
        fc.integer({ min: 10, max: 3600 }),
        fc.integer({ min: -5000, max: 5000 }),
        (baseSec, durSec, deltaMs) => {
          const createdAt = new Date(baseSec * 1000).toISOString().slice(0, 19).replace('T', ' ');
          const expiresAt = new Date((baseSec + durSec) * 1000).toISOString();
          const startMs = parseInboxStartTimestamp(createdAt);
          const endMs = parseInboxEndTimestamp({ closed_at: null, expires_at: expiresAt })!;

          expect(startMs).toBe(baseSec * 1000 + 1000);
          expect(endMs).toBe((baseSec + durSec) * 1000);

          const probeMs = Math.max(0, startMs + deltaMs);
          const probeIso = new Date(probeMs).toISOString();
          const expected = probeMs >= startMs && probeMs < endMs;
          expect(isMessageWithinInboxLifetime(probeIso, {
            created_at: createdAt,
            closed_at: null,
            expires_at: expiresAt,
            status: 'active',
          })).toBe(expected);

          // Closed inbox with unknown end fails closed even for valid/missing dates.
          expect(isMessageWithinInboxLifetime(probeIso, {
            created_at: createdAt,
            closed_at: null,
            expires_at: null,
            status: 'closed',
          })).toBe(false);
          expect(isMessageWithinInboxLifetime(undefined, {
            created_at: createdAt,
            closed_at: null,
            expires_at: null,
            status: 'closed',
          })).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('marks exactly the same leases as pairwise comparison, including nested and unknown bounds', () => {
    const time = fc.integer({ min: 0, max: 30 }).map(s => new Date(1_700_000_000_000 + s * 1000).toISOString());
    const end = fc.oneof(time, fc.constant(null), fc.constant('invalid'));
    const lease = fc.record({ created_at: fc.oneof(time, fc.constant('invalid')), closed_at: end, expires_at: end });
    fc.assert(fc.property(fc.array(lease, { maxLength: 35 }), rows => {
      const leases = rows.map((row, i) => ({ ...row, id: String(i) }));
      const expected = leases.filter(a => leases.some(b => a !== b && imapLeasesOverlap(a, b)));
      expect(overlappingImapLeaseIds(leases)).toEqual(new Set(expected.map(row => row.id)));
    }), { numRuns: 500 });
  });

  it('imapLeasesOverlap is symmetric and allows adjacent non-overlapping reuse', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_700_000_000, max: 1_800_000_000 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.integer({ min: 1, max: 1000 }),
        (t0, d1, d2) => {
          const a = {
            created_at: new Date(t0 * 1000).toISOString(),
            closed_at: new Date((t0 + d1) * 1000).toISOString(),
            expires_at: null,
          };
          const adjacent = {
            created_at: new Date((t0 + d1) * 1000).toISOString(),
            closed_at: new Date((t0 + d1 + d2) * 1000).toISOString(),
            expires_at: null,
          };
          const overlapping = {
            created_at: new Date((t0 + d1 - 1) * 1000).toISOString(),
            closed_at: new Date((t0 + d1 + d2) * 1000).toISOString(),
            expires_at: null,
          };
          expect(imapLeasesOverlap(a, adjacent)).toBe(false);
          expect(imapLeasesOverlap(adjacent, a)).toBe(false);
          expect(imapLeasesOverlap(a, overlapping)).toBe(true);
          expect(imapLeasesOverlap(overlapping, a)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});
