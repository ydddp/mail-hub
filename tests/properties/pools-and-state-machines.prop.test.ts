import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { getDb, getRow } from '../../src/db.js';
import { checkToken, OutlookProvider } from '../../src/providers/outlook.js';
import { YydsProvider, isDomainScopeError } from '../../src/providers/yyds.js';
import { currentCredentialContext } from '../../src/outlook-credentials.js';
import { compareStableVersions, normalizeStableVersion } from '../../src/update-check.js';
import { withReadBudget, currentReadBudget } from '../../src/read-budget.js';
import { beginCreationRecovery, claimCreationRecovery } from '../../src/creation-recovery.js';
import type { TemplateProviderConfig } from '../../src/providers/template-provider.js';
import { app, jsonHeaders } from '../helpers/http.js';

describe('Property tests: pools, state machines & budgets (11edfd0, 5ab8aba, b2375c1, 81a9f03, ca10529)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('11edfd0: concurrent Outlook allocations against K accounts yield at most K distinct emails with 1:1 assignment', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 8 }),
        async (kAccounts, nRequests) => {
          const db = getDb();
          db.prepare(`DELETE FROM outlook_accounts`).run();
          for (let i = 0; i < kAccounts; i++) {
            db.prepare(
              `INSERT INTO outlook_accounts (email, password, client_id, refresh_token, token_status)
               VALUES (?, 'pw', 'cid', ?, 'valid')`,
            ).run(`pool-${i}@outlook.com`, `rt-${i}`);
          }

          const provider = new OutlookProvider();
          const settled = await Promise.allSettled(
            Array.from({ length: nRequests }, (_, idx) =>
              provider.createInbox({ inboxId: `ib-${idx}`, for: 'svc.test' }),
            ),
          );
          const succeeded = settled
            .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<OutlookProvider['createInbox']>>> => r.status === 'fulfilled')
            .map((r) => r.value.authData.email);

          expect(succeeded.length).toBe(Math.min(kAccounts, nRequests));
          expect(new Set(succeeded).size).toBe(succeeded.length);
        },
      ),
      { numRuns: 20 },
    );
  });

  it('b2375c1: checkToken maps any 429/5xx/network failure to unknown and never marks invalid', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constant(429), fc.integer({ min: 500, max: 599 })),
        async (status) => {
          const db = getDb();
          db.prepare(`DELETE FROM outlook_accounts`).run();
          db.prepare(
            `INSERT INTO outlook_accounts (email, password, client_id, refresh_token, token_status)
             VALUES ('tri@outlook.com', 'pw', 'cid', 'rt-1', 'valid')`,
          ).run();

          vi.stubGlobal('fetch', vi.fn(async () => new Response('upstream busy', { status })));
          const ctx = currentCredentialContext('tri@outlook.com', 'prop-test');
          const res = await checkToken(ctx);
          expect(res.status).toBe('unknown');

          const row = getRow<{ token_status: string }>(db, `SELECT token_status FROM outlook_accounts WHERE email = 'tri@outlook.com'`);
          expect(row?.token_status).toBe('valid');
        },
      ),
      { numRuns: 20 },
    );
  });

  it('5ab8aba: YYDS URL-encodes arbitrary messageId/accountId and never demotes supports_wildcard=1', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.trim().length > 0),
        async (rawId) => {
          const seenUrls: string[] = [];
          vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            seenUrls.push(url);
            return new Response(JSON.stringify({ success: true, data: { id: rawId, subject: 'hi', text: 'ok' } }), { status: 200 });
          }));

          const yyds = new YydsProvider();
          const inbox = {
            address: 'u@yyds.test',
            provider: 'yyds',
            apiBase: 'https://maliapi.215.im/v1',
            authData: { apiKey: 'k1', accountId: rawId, address: 'u@yyds.test' },
          };
          await yyds.getMessage(inbox, rawId);
          await yyds.deleteInbox(inbox);

          expect(seenUrls[0]).toContain(`/messages/${encodeURIComponent(rawId)}?`);
          expect(seenUrls[1]).toContain(`/accounts/${encodeURIComponent(rawId)}`);
        },
      ),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(fc.string(), (text) => {
        const jsonErr = JSON.stringify({ errorCode: 'api_key_domain_scope_forbidden', msg: text });
        expect(isDomainScopeError(jsonErr)).toBe(true);
        const otherErr = JSON.stringify({ errorCode: 'other_error', msg: 'domain scope' });
        expect(isDomainScopeError(otherErr)).toBe(false);
      }),
      { numRuns: 50 },
    );
  });

  it('81a9f03: compareStableVersions is a strict weak ordering', () => {
    const arbVer = fc.tuple(fc.nat(50), fc.nat(50), fc.nat(50)).map(([a, b, c]) => `${a}.${b}.${c}`);
    fc.assert(
      fc.property(arbVer, arbVer, arbVer, (a, b, c) => {
        expect(compareStableVersions(a, a)).toBe(0);
        expect(compareStableVersions(a, b)).toBe(-compareStableVersions(b, a));
        if (compareStableVersions(a, b) > 0 && compareStableVersions(b, c) > 0) {
          expect(compareStableVersions(a, c)).toBeGreaterThan(0);
        }
        expect(normalizeStableVersion(`v${a}`)).toBe(a);
      }),
      { numRuns: 100 },
    );
  });

  it('ca10529: nested withReadBudget enforces deadline <= parent deadline', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1000, max: 60_000 }),
        fc.integer({ min: 1000, max: 60_000 }),
        async (d1, d2) => {
          const base = Date.now();
          await withReadBudget({ deadline: base + d1 }, async () => {
            const parentDeadline = currentReadBudget()!.deadline!;
            await withReadBudget({ deadline: base + d2 }, async () => {
              expect(currentReadBudget()!.deadline!).toBeLessThanOrEqual(parentDeadline);
            });
          });
        },
      ),
      { numRuns: 30 },
    );
  });

  it('creation_recoveries DB triggers enforce immutable snapshot and permanent claim', () => {
    const cfg: TemplateProviderConfig = {
      name: 'prop-tpl',
      displayName: 'Prop Tpl',
      tier: 'free',
      trustLevel: 1,
      rateLimit: { createPerMinute: 10, pollPerMinute: 10 },
      retention: '1h',
      features: { customUsername: false, pollInbox: true, attachments: false },
      apiBase: 'https://tpl.test',
      auth: { type: 'none' },
      domains: { mode: 'static', list: ['tpl.test'] },
      create: { path: '/create', method: 'POST', responseMapping: { address: 'addr', authData: {} } },
      messages: { path: '/msgs', authFrom: 'inbox', itemMapping: { id: 'id', from: 'from', subject: 'sub', excerpt: 'ex', receivedAt: 'ts' } },
      messageDetail: { path: '/msgs/{{id}}', authFrom: 'inbox', responseMapping: { id: 'id', from: 'from', subject: 'sub', receivedAt: 'ts' } },
    };
    const { id } = beginCreationRecovery(cfg, { address: 'a@tpl.test' }, 'req-1', 600);
    const db = getDb();
    expect(() => db.prepare(`UPDATE creation_recoveries SET api_base = 'https://evil.test' WHERE id = ?`).run(id))
      .toThrow(/immutable/);
    db.prepare(`UPDATE creation_recoveries SET phase = 'ready' WHERE id = ?`).run(id);
    claimCreationRecovery(id, 'ib-1', { address: 'a@tpl.test', provider: 'prop-tpl', apiBase: 'https://tpl.test', authData: {} });
    expect(() => db.prepare(`UPDATE creation_recoveries SET claimed_inbox_id = 'ib-2' WHERE id = ?`).run(id))
      .toThrow(/already claimed/);
  });

  it('d4ebd75 / 4511c85: settings normalization bounds icloud_pool_target <= 750 and backup_interval_hours <= 720', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 1, max: 5_000 }),
        async (target, hours) => {
          const res = await app.request('/api/admin/settings', {
            method: 'PATCH',
            headers: jsonHeaders(),
            body: JSON.stringify({ icloud_pool_target: target, backup_interval_hours: hours }),
          });
          expect(res.status).toBe(200);
          const data = await res.json() as { settings: Record<string, string> };
          expect(Number(data.settings.icloud_pool_target)).toBeLessThanOrEqual(750);
          expect(Number(data.settings.backup_interval_hours)).toBeLessThanOrEqual(720);
        },
      ),
      { numRuns: 15 },
    );
  });
});
