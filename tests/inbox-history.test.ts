import { describe, expect, it } from 'vitest';
import { app, authHeaders } from './helpers/http.js';
import { cleanupExpired } from '../src/app.js';
import { getDb, setSetting } from '../src/db.js';

describe('inbox history and server-side inbox search', () => {
  it('archives only safe metadata after the retention purge when explicitly enabled', async () => {
    const db = getDb();
    setSetting('retention_inbox_days', '7');
    setSetting('retention_history_days', '90');
    db.prepare(`INSERT INTO inboxes
      (id, provider, address, auth_data, api_base, target_service, created_at, closed_at, expires_at, status)
      VALUES ('history-old', 'fake', 'old@example.test', '{"token":"secret"}', 'https://upstream.test', 'target.test',
        datetime('now', '-120 days'), datetime('now', '-31 days'), datetime('now', '-31 days'), 'closed')`).run();

    await cleanupExpired();

    expect(db.prepare(`SELECT id FROM inboxes WHERE id = 'history-old'`).get()).toBeUndefined();
    expect(db.prepare(`SELECT inbox_id, provider, address, target_service, created_at, closed_at, expires_at
      FROM inbox_history WHERE inbox_id = 'history-old'`).get()).toEqual(expect.objectContaining({
      inbox_id: 'history-old', provider: 'fake', address: 'old@example.test', target_service: 'target.test',
    }));
    expect(db.prepare(`SELECT name FROM pragma_table_info('inbox_history') WHERE name IN ('auth_data', 'body', 'html')`).all()).toEqual([]);

    const response = await app.request('/api/inbox-history?q=old&page=1&pageSize=10', { headers: authHeaders() });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ total: 1, page: 1, inboxes: [{ inbox_id: 'history-old', address: 'old@example.test' }] });
  });

  it('does not create history when the opt-in retention setting is disabled', async () => {
    const db = getDb();
    setSetting('retention_inbox_days', '7');
    setSetting('retention_history_days', '0');
    db.prepare(`INSERT INTO inboxes
      (id, provider, address, auth_data, created_at, closed_at, expires_at, status)
      VALUES ('history-off', 'fake', 'off@example.test', '{"password":"secret"}', datetime('now', '-120 days'),
        datetime('now', '-31 days'), datetime('now', '-31 days'), 'closed')`).run();

    await cleanupExpired();

    expect(db.prepare(`SELECT inbox_id FROM inbox_history WHERE inbox_id = 'history-off'`).get()).toBeUndefined();
  });

  it('rejects malformed or unsupported retention values instead of partially parsing them', async () => {
    const response = await app.request('/api/admin/settings', {
      method: 'PATCH', headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { retention_history_days: '90days' } }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('retention_history_days') });
  });

  it('supports literal search and stable server pagination for inboxes', async () => {
    const db = getDb();
    for (const [id, address] of [['search-a', 'alpha@example.test'], ['search-b', 'beta@example.test']]) {
      db.prepare(`INSERT INTO inboxes (id, provider, address, auth_data, target_service, created_at, expires_at, status)
        VALUES (?, 'fake', ?, '{}', 'target.test', datetime('now'), datetime('now', '+1 day'), 'active')`).run(id, address);
    }
    const response = await app.request('/api/inboxes?q=alpha&page=1&pageSize=1', { headers: authHeaders() });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ total: 1, page: 1, pageSize: 1, inboxes: [{ id: 'search-a' }] });
  });
});
