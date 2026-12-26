import { describe, expect, it } from 'vitest';
import { app, authHeaders } from './helpers/http.js';
import { cleanupExpired } from '../src/app.js';
import { hashApiKey } from '../src/crypto.js';
import { getDb, getSetting, setSetting } from '../src/db.js';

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

  it('limits literal searches to the owner and denies history to a valid regular key', async () => {
    const db = getDb();
    const key = hashApiKey('regular');
    db.prepare(`INSERT INTO api_keys (key,name) VALUES (?, 'test')`).run(key);
    const headers = authHeaders('regular');
    expect((await app.request('/api/inbox-history', { headers })).status).toBe(403);
    for (const [id, owner] of [['mine', key], ['other', null]]) {
      db.prepare(`INSERT INTO inboxes (id,provider,address,auth_data,owner_key) VALUES (?, 'fake', ?, '{}', ?)`).run(id, "a%_\\'@example.test", owner);
    }
    db.exec(`INSERT INTO inboxes (id,provider,address,auth_data,owner_key) SELECT 'extra',provider,'other@test.test','{}',owner_key FROM inboxes WHERE id='mine'`);
    for (const q of ['%', '_', '\\', "'"]) {
      const result = await app.request(`/api/inboxes?q=${encodeURIComponent(q)}`, { headers });
      expect(await result.json()).toMatchObject({ total: 1, inboxes: [{ id: 'mine' }] });
    }
  });

  it('requires confirmation against the current value to reduce archive retention and rejects partial updates', async () => {
    const patch = (body: unknown) => app.request('/api/admin/settings', { method: 'PATCH', headers: authHeaders(), body: JSON.stringify(body) });
    setSetting('retention_history_days', '-1');
    expect((await patch({ settings: { retention_inbox_days: '20', retention_history_days: '0' } })).status).toBe(409);
    expect(getSetting('retention_inbox_days')).toBe('');
    expect((await patch({ settings: { retention_history_days: '0' }, confirmHistoryFrom: '365' })).status).toBe(409);
    expect((await patch({ settings: { retention_history_days: '0' }, confirmHistoryFrom: '-1' })).status).toBe(200);
    expect(getSetting('retention_history_days')).toBe('0');
    for (const value of [null, [], '7d', '10001', '0', 1.5]) {
      expect((await patch({ retention_inbox_days: 10, retention_inbound_days: value })).status).toBe(400);
      expect(getSetting('retention_inbox_days')).toBe('');
    }
  });
});
