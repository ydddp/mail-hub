import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb, getRow } from '../src/db.js';
import { IcloudProvider } from '../src/providers/icloud.js';
import { OutlookProvider } from '../src/providers/outlook.js';
import { registry } from '../src/providers/registry.js';
import { FakeProvider } from './helpers/fake-provider.js';
import { app, jsonHeaders, jsonOf } from './helpers/http.js';

function seedOutlook(email = 'ol@outlook.com', refreshToken = 'rt-1') {
  getDb().prepare(
    `INSERT INTO outlook_accounts (email, password, client_id, refresh_token, token_status)
     VALUES (?, 'pw', 'cid-1', ?, 'valid')`,
  ).run(email, refreshToken);
}

function seedIcloud(hme = 'alias@icloud.com') {
  const db = getDb();
  db.prepare(
    `INSERT OR IGNORE INTO icloud_accounts (id, apple_id, cookies, hme_service_url, imap_user, imap_password)
     VALUES ('ic-1', 'apple@icloud.com', 'X-APPLE=1', 'https://svc.test', 'apple@icloud.com', 'pw')`,
  ).run();
  db.prepare(
    `INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state)
     VALUES (?, 'ic-1', ?, 'free')`,
  ).run(hme, `anon-${hme}`);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('POST /api/inbox/:id/report outcome: discard & read-time OAuth invalidation', () => {
  it('excludes Outlook account for the discarded service without triggering fail_log or auto-block', async () => {
    const db = getDb();
    seedOutlook('burn@outlook.com');
    db.prepare(`INSERT INTO block_rules (service, provider, threshold, window_hours, scope, domain_level, enabled) VALUES ('*', '*', 1, 24, 'per_service', 2, 1)`).run();

    const created = await app.request('/api/inbox', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ provider: 'outlook', for: 'site-a.com' }),
    });
    expect(created.status).toBe(201);
    const inbox = await jsonOf<{ id: string }>(created);

    const rep = await app.request(`/api/inbox/${inbox.id}/report`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ outcome: 'discard' }),
    });
    expect(rep.status).toBe(200);
    await expect(rep.json()).resolves.toEqual({ ok: true, action: 'discarded', excluded: true });

    await app.request(`/api/inbox/${inbox.id}`, { method: 'DELETE', headers: jsonHeaders() });

    // Same service must skip the discarded account.
    const secondA = await app.request('/api/inbox', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ provider: 'outlook', for: 'site-a.com' }),
    });
    expect(secondA.status).toBe(503);

    // Different service can still use the account.
    const secondB = await app.request('/api/inbox', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ provider: 'outlook', for: 'site-b.com' }),
    });
    expect(secondB.status).toBe(201);

    // No fail_log, no blocks, no provider_stats pollution; service_stats.discard_count incremented.
    expect(getRow<{ c: number }>(db, `SELECT COUNT(*) AS c FROM fail_log`)?.c).toBe(0);
    expect(getRow<{ c: number }>(db, `SELECT COUNT(*) AS c FROM blocks`)?.c).toBe(0);
    expect(getRow(db, `SELECT * FROM provider_stats WHERE provider = 'outlook'`)).toBeUndefined();

    const svcRes = await app.request('/api/services', { headers: jsonHeaders() });
    const svcData = await jsonOf<{ summary: { totalDiscards: number }; services: Array<{ name: string; discardCount: number; failCount: number; successCount: number }> }>(svcRes);
    expect(svcData.summary.totalDiscards).toBe(1);
    expect(svcData.services.find((s) => s.name === 'site-a.com')).toMatchObject({
      discardCount: 1,
      failCount: 0,
      successCount: 0,
    });

    const detailRes = await app.request('/api/services/site-a.com', { headers: jsonHeaders() });
    const detail = await jsonOf<{ stats: { discardCount: number } }>(detailRes);
    expect(detail.stats.discardCount).toBe(1);
  });

  it('records used_services on alias Outlook inbox discard using the underlying account email', async () => {
    seedOutlook('base@outlook.com');
    const created = await app.request('/api/inbox', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ provider: 'outlook', for: 'alias-site.com', alias: true }),
    });
    expect(created.status).toBe(201);
    const inbox = await jsonOf<{ id: string; address: string }>(created);
    expect(inbox.address).toContain('+');

    const rep = await app.request(`/api/inbox/${inbox.id}/report`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ outcome: 'discard' }),
    });
    expect(rep.status).toBe(200);
    await expect(rep.json()).resolves.toEqual({ ok: true, action: 'discarded', excluded: true });

    const row = getRow<{ used_services: string }>(getDb(), `SELECT used_services FROM outlook_accounts WHERE email = 'base@outlook.com'`);
    expect(JSON.parse(row!.used_services)).toEqual(['alias-site.com']);
  });

  it('tracks used_services for iCloud on success/discard (not fail) and filters getDomains/createInbox', async () => {
    seedIcloud('one@icloud.com');
    const provider = new IcloudProvider();

    const first = await app.request('/api/inbox', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ provider: 'icloud', for: 'ic-fail.com' }),
    });
    expect(first.status).toBe(201);
    const failInbox = await jsonOf<{ id: string }>(first);

    // fail must NOT exclude the alias.
    const failRep = await app.request(`/api/inbox/${failInbox.id}/report`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ outcome: 'fail' }),
    });
    expect(failRep.status).toBe(200);
    await app.request(`/api/inbox/${failInbox.id}`, { method: 'DELETE', headers: jsonHeaders() });
    expect(await provider.getDomains({ for: 'ic-fail.com' })).toEqual(['icloud.com']);

    // discard excludes for that service without retiring the alias.
    const second = await app.request('/api/inbox', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ provider: 'icloud', for: 'ic-discard.com' }),
    });
    const discardInbox = await jsonOf<{ id: string }>(second);
    const discardRep = await app.request(`/api/inbox/${discardInbox.id}/report`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ outcome: 'discard' }),
    });
    expect(discardRep.status).toBe(200);
    await expect(discardRep.json()).resolves.toEqual({ ok: true, action: 'discarded', excluded: true });
    await app.request(`/api/inbox/${discardInbox.id}`, { method: 'DELETE', headers: jsonHeaders() });

    expect(await provider.getDomains({ for: 'ic-discard.com' })).toEqual([]);
    await expect(provider.createInbox({ for: 'ic-discard.com', inboxId: 'blocked' })).rejects.toThrow(/No free iCloud address/i);

    // Still free for another service.
    const third = await provider.createInbox({ for: 'ic-other.com', inboxId: 'ok-other' });
    expect(third.address).toBe('one@icloud.com');
  });

  it('validates outcome/success conflicts, missing service on discard, and non-pool providers', async () => {
    registry.register(new FakeProvider());
    const db = getDb();
    db.prepare(`INSERT INTO inboxes (id, provider, address, auth_data, target_service, status) VALUES ('fake-1', 'fake', 'a@fake.test', '{}', 'svc.com', 'active')`).run();
    db.prepare(`INSERT INTO inboxes (id, provider, address, auth_data, target_service, status) VALUES ('no-svc', 'fake', 'b@fake.test', '{}', NULL, 'active')`).run();

    expect((await app.request('/api/inbox/fake-1/report', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ outcome: 'bogus' }) })).status).toBe(400);
    expect((await app.request('/api/inbox/fake-1/report', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ outcome: 'discard', success: true }) })).status).toBe(400);
    expect((await app.request('/api/inbox/fake-1/report', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ outcome: 'success', success: false }) })).status).toBe(400);
    expect((await app.request('/api/inbox/fake-1/report', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ success: 'yes' }) })).status).toBe(400);
    expect((await app.request('/api/inbox/no-svc/report', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ outcome: 'discard' }) })).status).toBe(400);

    const nonPool = await app.request('/api/inbox/fake-1/report', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ outcome: 'discard' }),
    });
    expect(nonPool.status).toBe(200);
    await expect(nonPool.json()).resolves.toEqual({ ok: true, action: 'discarded', excluded: false });
  });

  it('marks Outlook account invalid on read-time OAuth 400 and preserves valid on 503 or stale generation', async () => {
    const db = getDb();
    seedOutlook('dead@outlook.com', 'rt-dead');
    const created = await app.request('/api/inbox', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ provider: 'outlook', for: 'read-test.com' }),
    });
    const inbox = await jsonOf<{ id: string }>(created);

    // 503 must NOT mark invalid.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unavailable', { status: 503 })));
    const transientRes = await app.request(`/api/inbox/${inbox.id}/messages`, { headers: jsonHeaders() });
    expect(transientRes.status).toBe(502);
    expect(getRow<{ token_status: string }>(db, `SELECT token_status FROM outlook_accounts WHERE email = 'dead@outlook.com'`)?.token_status).toBe('valid');

    // 400 invalid_grant marks invalid and removes from allocatable pool after release.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })));
    const rejectedRes = await app.request(`/api/inbox/${inbox.id}/messages`, { headers: jsonHeaders() });
    expect(rejectedRes.status).toBe(502);
    const row = getRow<{ token_status: string; last_checked_at: string | null }>(
      db,
      `SELECT token_status, last_checked_at FROM outlook_accounts WHERE email = 'dead@outlook.com'`,
    );
    expect(row?.token_status).toBe('invalid');
    expect(row?.last_checked_at).toBeTruthy();

    await app.request(`/api/inbox/${inbox.id}`, { method: 'DELETE', headers: jsonHeaders() });
    expect(await new OutlookProvider().getDomains()).toEqual([]);

    // Stale read must not overwrite newly rotated valid credentials.
    seedOutlook('stale@outlook.com', 'rt-old');
    const createdStale = await app.request('/api/inbox', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ provider: 'outlook', for: 'stale-test.com' }),
    });
    const staleInbox = await jsonOf<{ id: string }>(createdStale);
    vi.stubGlobal('fetch', vi.fn(async () => {
      db.prepare(`UPDATE outlook_accounts SET refresh_token = 'rt-new', token_status = 'valid' WHERE email = 'stale@outlook.com'`).run();
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    }));
    await app.request(`/api/inbox/${staleInbox.id}/messages`, { headers: jsonHeaders() });
    expect(getRow<{ token_status: string }>(db, `SELECT token_status FROM outlook_accounts WHERE email = 'stale@outlook.com'`)?.token_status).toBe('valid');
  });
});
