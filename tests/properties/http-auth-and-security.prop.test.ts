import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { getDb, getRow } from '../../src/db.js';
import { cleanupExpired, REQUEST_BODY_LIMIT_BYTES } from '../../src/app.js';
import { AssistantSession } from '../../userscript/src/session.js';
import { emptySessionState, type Phase, type SessionState, type SessionStore } from '../../userscript/src/storage.js';
import { app, authHeaders, jsonHeaders } from '../helpers/http.js';

describe('Property tests: HTTP auth, quotas, pagination & recovery (4bdade5, 9a5dbc8, c434852, b9960d5)', () => {
  it('4bdade5: atomic daily API key quota allows at most daily_limit requests and returns 429 for excess', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 6 }),
        async (limit, extra) => {
          getDb().prepare(`DELETE FROM api_keys`).run();
          const createRes = await app.request('/api/keys', {
            method: 'POST',
            headers: jsonHeaders(),
            body: JSON.stringify({ name: 'quota-prop' }),
          });
          const { key, keyHash } = await createRes.json() as { key: string; keyHash: string };
          await app.request(`/api/keys/${encodeURIComponent(keyHash)}`, {
            method: 'PATCH',
            headers: jsonHeaders(),
            body: JSON.stringify({ dailyLimit: limit }),
          });

          const responses = await Promise.all(
            Array.from({ length: limit + extra }, () =>
              app.request('/api/providers', { headers: { Authorization: `Bearer ${key}` } }),
            ),
          );
          const okCount = responses.filter((r) => r.status === 200).length;
          const limitedCount = responses.filter((r) => r.status === 429).length;
          expect(okCount).toBe(limit);
          expect(limitedCount).toBe(extra);
        },
      ),
      { numRuns: 10 },
    );
  });

  it('9a5dbc8: unauthenticated oversized requests get 401 before body read; authenticated >1MiB UTF-8 gets 413', async () => {
    // Unauthenticated oversized payload -> 401, never 413
    const huge = 'x'.repeat(REQUEST_BODY_LIMIT_BYTES + 1024);
    const unauth = await app.request('/api/blocks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: huge,
    });
    expect(unauth.status).toBe(401);

    // Multi-byte UTF-8 characters whose char length < limit/2 but byte length > limit -> 413
    const multiByteChar = '中'; // 3 UTF-8 bytes
    const count = Math.floor(REQUEST_BODY_LIMIT_BYTES / 3) + 100;
    const payload = JSON.stringify({ service: 's.com', domain: multiByteChar.repeat(count) });
    expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(REQUEST_BODY_LIMIT_BYTES);
    const authOver = await app.request('/api/blocks', {
      method: 'POST',
      headers: jsonHeaders(),
      body: payload,
    });
    expect(authOver.status).toBe(413);
  });

  it('c434852: GET /api/inboxes pagination never 500s on arbitrary page/pageSize strings and caps pageSize <= 100', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 16 }), fc.string({ maxLength: 16 }), async (page, pageSize) => {
        const q = new URLSearchParams({ page, pageSize });
        const res = await app.request(`/api/inboxes?${q}`, { headers: authHeaders() });
        expect(res.status).toBe(200);
        const body = await res.json() as { inboxes: unknown[]; page: number; pageSize: number };
        expect(body.page).toBeGreaterThanOrEqual(1);
        expect(body.pageSize).toBeGreaterThanOrEqual(1);
        expect(body.pageSize).toBeLessThanOrEqual(100);
      }),
      { numRuns: 30 },
    );
  });

  it('JSON object middleware rejects arbitrary JSON arrays & primitives with 400', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.array(fc.jsonValue(), { maxLength: 4 }), fc.integer(), fc.boolean(), fc.string()),
        async (val) => {
          const res = await app.request('/api/blocks', {
            method: 'POST',
            headers: jsonHeaders(),
            body: JSON.stringify(val),
          });
          expect(res.status).toBe(400);
        },
      ),
      { numRuns: 20 },
    );
  });

  it('validation guards on blocks, block-rules, keys, and yyds/outlook delete never return 500 on malformed inputs', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ maxLength: 12 }),
        fc.oneof(fc.integer({ min: -50, max: 0 }), fc.constant('nan'), fc.constant(null)),
        async (badId, badNum) => {
          const r1 = await app.request(`/api/block-rules/${encodeURIComponent(badId)}`, {
            method: 'PATCH',
            headers: jsonHeaders(),
            body: JSON.stringify({ threshold: badNum }),
          });
          expect(r1.status).toBeLessThan(500);

          const r2 = await app.request('/api/keys', {
            method: 'POST',
            headers: jsonHeaders(),
            body: JSON.stringify({ name: 12345 }),
          });
          expect(r2.status).toBe(400);

          const r3 = await app.request('/api/yyds/check', {
            method: 'POST',
            headers: jsonHeaders(),
            body: JSON.stringify({ keys: 'not-an-array' }),
          });
          expect(r3.status).toBe(400);
        },
      ),
      { numRuns: 20 },
    );
  });

  it('cleanupExpired preserves closed_at of an already-closed inbox and never double-closes', async () => {
    const db = getDb();
    const recentPast = new Date(Date.now() - 3600_000).toISOString().slice(0, 19).replace('T', ' ');
    db.prepare(
      `INSERT INTO inboxes (id, provider, address, auth_data, status, expires_at, closed_at)
       VALUES ('already-closed', 'mailtm', 'a@b.com', '{}', 'closed', datetime('now', '-1 hour'), ?)`,
    ).run(recentPast);
    await cleanupExpired();
    const row = getRow<{ closed_at: string }>(db, `SELECT closed_at FROM inboxes WHERE id = 'already-closed'`);
    expect(row?.closed_at).toBe(recentPast);
  });

  it('b9960d5: AssistantSession recovers orphaned in-flight phases after page reload', async () => {
    const expected: Record<'creating' | 'reporting' | 'closing', Phase> = {
      creating: 'create-unknown',
      reporting: 'report-unknown',
      closing: 'close-failed',
    };
    await fc.assert(
      fc.asyncProperty(fc.constantFrom<'creating' | 'reporting' | 'closing'>('creating', 'reporting', 'closing'), async (phase) => {
        const saved: SessionState = {
          ...emptySessionState({ ownerId: 'o1', tabId: 't1', now: 1000 }),
          phase,
          service: 'svc.com',
        };
        const store: SessionStore = {
          load: () => saved,
          save: () => {},
          clear: () => {},
          subscribe: () => () => {},
        };
        const session = await AssistantSession.restore({
          client: {} as never,
          store,
          ownerId: 'o1',
          tabId: 't1',
          now: () => 2000,
          initialState: saved,
        });
        expect(session).not.toBeNull();
        expect(session!.recoveredFrom).toBe(phase);
        expect(session!.state.phase).toBe(expected[phase]);
      }),
      { numRuns: 15 },
    );
  });
});
