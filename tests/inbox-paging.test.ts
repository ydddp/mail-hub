import { describe, expect, it } from 'vitest';
import { getDb } from '../src/db.js';
import { hashApiKey } from '../src/crypto.js';
import { app, authHeaders, jsonOf } from './helpers/http.js';

type ListResponse = {
  inboxes: { id: string }[];
  page: number;
  pageSize: number;
  total: number;
};

function seedInboxes(count: number, status = 'active') {
  const db = getDb();
  const ins = db.prepare(
    `INSERT INTO inboxes (id, provider, address, auth_data, target_service, status, created_at)
     VALUES (?, 'mailtm', ?, '{}', 'paging.test', ?, datetime('now', ?))`,
  );
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      ins.run(`page-${String(i).padStart(3, '0')}`, `p${i}@example.test`, status, `-${i} minutes`);
    }
  })();
}

async function list(query = ''): Promise<ListResponse> {
  const res = await app.request(`/api/inboxes${query}`, { headers: authHeaders() });
  expect(res.status).toBe(200);
  return jsonOf<ListResponse>(res);
}

describe('GET /api/inboxes pagination contract', () => {
  it('reports the unfiltered total even when the page is truncated', async () => {
    seedInboxes(137);

    const first = await list();
    // The frontend walks pages using `total`; if this ever reported the page
    // length instead, the dashboard would silently show a partial list again.
    expect(first.inboxes).toHaveLength(50);
    expect(first.total).toBe(137);
    expect(first.pageSize).toBe(50);
    expect(first.page).toBe(1);
  });

  it('honors pageSize up to the 100 cap and walks pages without gaps or repeats', async () => {
    seedInboxes(137);

    const p1 = await list('?page=1&pageSize=100');
    expect(p1.inboxes).toHaveLength(100);
    expect(p1.pageSize).toBe(100);

    const p2 = await list('?page=2&pageSize=100');
    expect(p2.inboxes).toHaveLength(37);

    const ids = new Set([...p1.inboxes, ...p2.inboxes].map((i) => i.id));
    expect(ids.size).toBe(137);
  });

  it.each(['', '&status=active'])('pages same-second inboxes newest insertion first: %s', async filter => {
    seedInboxes(4);
    getDb().exec(`UPDATE inboxes SET created_at='2026-01-01 00:00:00'`);
    const first = await list(`?page=1&pageSize=2${filter}`);
    const second = await list(`?page=2&pageSize=2${filter}`);
    expect(first.inboxes.map(row => row.id)).toEqual(['page-003', 'page-002']);
    expect(second.inboxes.map(row => row.id)).toEqual(['page-001', 'page-000']);
  });

  it.each(['', 'WHERE status = ?'])('serves dashboard pages without temporary sorting: %s', where => {
    const plan = getDb().prepare(`EXPLAIN QUERY PLAN SELECT id, provider, address, target_service, created_at, expires_at, status
      FROM inboxes ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...(where ? ['active'] : []), 100, 0) as { detail: string }[];
    expect(plan.map(row => row.detail).join(' ')).not.toContain('TEMP B-TREE');
  });

  it('applies owner, provider, service and status filters to both total and results', async () => {
    seedInboxes(6);
    const db = getDb();
    const key = hashApiKey('paging-owner');
    db.prepare(`INSERT INTO api_keys (key, name) VALUES (?, 'paging')`).run(key);
    db.prepare(`UPDATE inboxes SET owner_key=? WHERE id != 'page-000'`).run(key);
    db.exec(`UPDATE inboxes SET status='closed' WHERE id='page-001';
      UPDATE inboxes SET provider='other' WHERE id='page-002';
      UPDATE inboxes SET target_service='other.test' WHERE id='page-003'`);
    const res = await app.request('/api/inboxes?status=active&provider=mailtm&for=paging.test&pageSize=1', {
      headers: authHeaders('paging-owner'),
    });
    expect(await res.json()).toMatchObject({ total: 2, inboxes: [{ id: 'page-004' }] });
  });

  it('caps pageSize at 100 so a walk always terminates', async () => {
    seedInboxes(137);

    const res = await list('?page=1&pageSize=1000');
    expect(res.pageSize).toBe(100);
    expect(res.inboxes).toHaveLength(100);
  });

  it('keeps total consistent with the active filter', async () => {
    seedInboxes(30, 'active');
    getDb().prepare(`UPDATE inboxes SET status = 'closed' WHERE id LIKE 'page-00%'`).run();

    const active = await list('?status=active');
    const closed = await list('?status=closed');
    expect(active.total + closed.total).toBe(30);
    expect(closed.total).toBe(10);
  });
});
