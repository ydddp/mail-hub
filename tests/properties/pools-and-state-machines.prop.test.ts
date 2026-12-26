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
