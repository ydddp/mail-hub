import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { getDb } from '../src/db.js';
import { app, authHeaders, jsonHeaders } from './helpers/http.js';
import { hashApiKey } from '../src/crypto.js';
import { ImapProvider } from '../src/providers/imap.js';

function insertInbox(id: string, address = 'abc123@amber-invoice.com'): void {
  getDb().prepare(`
    INSERT INTO inboxes (id, provider, address, auth_data, api_base, status, created_at, expires_at)
    VALUES (?, 'imap', ?, '{}', '', 'active', '2026-06-05 00:00:00', '2099-01-01 00:00:00')
  `).run(id, address);
}

function inboundHeaders(secret = 'inbound-secret', to = 'abc123@amber-invoice.com', messageId = '<mail-1@example.test>'): Record<string, string> {
  return {
    'Content-Type': 'message/rfc822',
    'X-Mail-Hub-Secret': secret,
    'X-Inbound-To': to,
    'X-Inbound-From': 'sender@example.test',
    'X-Inbound-Message-Id': messageId,
  };
}

const rawMail = [
  'From: sender@example.test',
  'To: abc123@amber-invoice.com',
  'Subject: Your verification code',
  'Message-ID: <mail-1@example.test>',
  'Date: Fri, 05 Jun 2026 00:02:00 +0000',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Your verification code is 654321.',
].join('\r\n');

describe('Cloudflare inbound mail', () => {
  afterEach(() => {
    config.inboundMailLocalOnly = false;
    config.inboundMailLocalOnlyDomains = [];
    vi.restoreAllMocks();
  });

  it('requires the separate inbound secret and stores the raw MIME result once', async () => {
    const unauthorized = await app.request('/internal/inbound-mail', {
      method: 'POST',
      headers: inboundHeaders('wrong-secret'),
      body: rawMail,
    });
    expect(unauthorized.status).toBe(401);

    const first = await app.request('/internal/inbound-mail', {
      method: 'POST',
      headers: inboundHeaders(),
      body: rawMail,
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as { id: string; duplicate: boolean; recipient: string };
    expect(firstBody).toMatchObject({ duplicate: false, recipient: 'abc123@amber-invoice.com' });
    expect(firstBody.id).toMatch(/^inbound:/);

    const second = await app.request('/internal/inbound-mail', {
      method: 'POST',
      headers: inboundHeaders(),
      body: rawMail,
    });
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toEqual({
      ok: true,
      id: firstBody.id,
      duplicate: true,
      recipient: 'abc123@amber-invoice.com',
    });

    const stored = getDb().prepare('SELECT recipient, from_address, subject, text, html, received_at FROM inbound_messages').all();
    expect(stored).toEqual([expect.objectContaining({
      recipient: 'abc123@amber-invoice.com',
      from_address: 'sender@example.test',
      subject: 'Your verification code',
      text: expect.stringContaining('Your verification code is 654321.'),
      html: '',
      received_at: '2026-06-05T00:02:00.000Z',
    })]);
  });

  it('serves IMAP inbox messages and codes from local inbound storage without touching IMAP', async () => {
    insertInbox('local-inbound');
    config.inboundMailLocalOnly = true;
    const imapRead = vi.spyOn(ImapProvider.prototype, 'getMessages');
    const imapDetail = vi.spyOn(ImapProvider.prototype, 'getMessage');

    const ingest = await app.request('/internal/inbound-mail', {
      method: 'POST',
      headers: inboundHeaders(),
      body: rawMail,
    });
    expect(ingest.status).toBe(200);
    const { id } = await ingest.json() as { id: string };

    const list = await app.request('/api/inbox/local-inbound/messages', {
      headers: { Authorization: 'Bearer admin-secret' },
    });
    expect(list.status).toBe(200);
    await expect(list.json()).resolves.toMatchObject({
      messages: [expect.objectContaining({
        id,
        from: 'sender@example.test',
        subject: 'Your verification code',
        excerpt: expect.stringContaining('Your verification code is 654321.'),
      })],
    });

    const code = await app.request('/api/inbox/local-inbound/code', {
      headers: { Authorization: 'Bearer admin-secret' },
    });
    expect(code.status).toBe(200);
    await expect(code.json()).resolves.toMatchObject({
      messageId: id,
      email: { from: 'sender@example.test', subject: 'Your verification code' },
      codes: [expect.objectContaining({ value: '654321', type: 'numeric' })],
    });

    const detail = await app.request(`/api/inbox/local-inbound/messages/${encodeURIComponent(id)}`, {
      headers: { Authorization: 'Bearer admin-secret' },
    });
    expect(detail.status).toBe(200);
    await expect(detail.json()).resolves.toMatchObject({ id, text: expect.stringContaining('Your verification code is 654321.') });
    expect(imapRead).not.toHaveBeenCalled();
    expect(imapDetail).not.toHaveBeenCalled();
  });

  it('stores a plain preview for HTML-only MIME while retaining the original HTML', async () => {
    config.inboundMailLocalOnly = true;
    insertInbox('html', 'live@example.test');
    const html = '<style>hidden</style><p>Hello&nbsp;A &amp; B</p><script>ignore</script>';
    const res = await app.request('/internal/inbound-mail', {
      method: 'POST', headers: inboundHeaders('inbound-secret', 'live@example.test'),
      // Base64 avoids the MIME line decoder appending a newline to the HTML.
      body: `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(html).toString('base64')}`,
    });
    expect(res.status).toBe(200);
    const { id } = await res.json();
    const read = async (path: string) => (await app.request(`/api/inbox/html/messages${path}`, { headers: authHeaders() })).json();
    expect(await read('')).toMatchObject({ messages: [{ id, excerpt: 'Hello A & B' }] });
    expect(await read(`/${id}`)).toMatchObject({ id, html, excerpt: 'Hello A & B' });
  });

  it('can enable local-only reads for only the domains already switched to Worker delivery', async () => {
    insertInbox('domain-scoped', 'abc123@amber-invoice.com');
    config.inboundMailLocalOnlyDomains = ['amber-invoice.com'];
    const imapRead = vi.spyOn(ImapProvider.prototype, 'getMessages');

    const list = await app.request('/api/inbox/domain-scoped/messages', {
      headers: { Authorization: 'Bearer admin-secret' },
    });
    expect(list.status).toBe(200);
    await expect(list.json()).resolves.toMatchObject({ messages: [] });
    expect(imapRead).not.toHaveBeenCalled();
  });

  const importDomains = (domains: unknown, active = true, key = 'admin-secret') => app.request('/api/imap/worker-domains', {
    method: 'POST', headers: jsonHeaders(key), body: JSON.stringify({ domains, active }),
  });
  const update = (id: string, body: object) => app.request(`/api/imap/accounts/${id}`, {
    method: 'PUT', headers: jsonHeaders(), body: JSON.stringify(body),
  });

  it('imports without credentials, de-duplicates and pauses issuance without reopening IMAP', async () => {
    const domains = [' New.Example.org ', 'new.example.org'];
    expect((await importDomains(domains)).status).toBe(200);
    expect((await importDomains(domains)).status).toBe(200);
    const list = await app.request('/api/imap/accounts', { headers: authHeaders() });
    const data = await list.json();
    expect(data).toMatchObject({ inboundConfigured: true, accounts: [{ delivery: 'worker', domain: 'new.example.org', canRestoreImap: false }] });
    expect(JSON.stringify(data)).not.toContain('inbound-secret');
    const id = data.accounts[0].id;
    const provider = new ImapProvider();
    expect(await provider.getDomains()).toEqual(['new.example.org']);
    const create = await app.request('/api/inbox', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ provider: 'imap', domain: 'new.example.org', for: 'mail.example.com' }) });
    expect(create.status).toBe(201);
    const inbox = await create.json();
    expect(inbox.address).toMatch(/@new\.example\.org$/);
    expect((await update(id, { delivery: 'imap' })).status).toBe(409);
    expect((await update(id, { status: 'inactive' })).status).toBe(200);
    expect(await provider.getDomains()).toEqual([]);
    const spy = vi.spyOn(ImapProvider.prototype, 'getMessages');
    expect((await app.request(`/api/inbox/${inbox.id}/messages`, { headers: authHeaders() })).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect((await importDomains(['paused.test'], false)).status).toBe(200);
    expect((await update(id, { status: 'active' })).status).toBe(200);
    await expect(provider.createInbox({ domain: 'paused.test' })).rejects.toThrow(/not available/);
    expect(await provider.getDomains()).toEqual(['new.example.org']);
  });

  it('migrates an existing account and its leases, suppresses Gmail tests and allows explicit rollback', async () => {
    const db = getDb();
    db.prepare(`INSERT INTO imap_accounts(id,host,user,password,domain) VALUES ('legacy','imap.gmail.com','old-user','old-password',' Amber-Invoice.COM ')`).run();
    insertInbox('existing');
    expect((await importDomains(['amber-invoice.com', 'other.example'], false)).status).toBe(200);
    expect(await new ImapProvider().getDomains()).toEqual(['amber-invoice.com']);
    const spy = vi.spyOn(ImapProvider.prototype, 'getMessages').mockResolvedValue([]);
    const detail = vi.spyOn(ImapProvider.prototype, 'getMessage');
    const get = (path: string) => app.request(`/api/${path}`, { headers: authHeaders() });
    expect((await get('inbox/existing/code')).status).toBe(200);
    expect((await get('inbox/existing/messages/1')).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
    expect(detail).not.toHaveBeenCalled();
    expect((await app.request('/api/imap/accounts/legacy/test', { method: 'POST', headers: authHeaders() })).status).toBe(409);
    for (const path of ['imap/accounts', 'imap/accounts/legacy']) {
      const response = await (await get(path)).text();
      expect(response).not.toMatch(/imap.gmail.com|old-user|old-password/);
      expect(response).toContain('"delivery":"worker"');
    }
    expect((await update('legacy', { host: 'invalid' })).status).toBe(409);
    config.inboundMailLocalOnlyDomains = ['amber-invoice.com'];
    expect((await update('legacy', { delivery: 'imap' })).status).toBe(200);
    expect((await get('inbox/existing/messages')).status).toBe(200);
    expect(spy).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT host,password FROM imap_accounts WHERE id=?').get('legacy')).toEqual({ host: 'imap.gmail.com', password: 'old-password' });
  });

  it('matches legacy whitespace and reports only actual arrivals for the envelope domain', async () => {
    const db = getDb();
    db.prepare(`INSERT INTO imap_accounts(id,host,user,password,domain) VALUES ('old','h','u','p',?)`).run('\tAmber-Invoice.COM\n');
    expect(await (await importDomains(['amber-invoice.com', 'other.test'], false)).json()).toEqual({ added: 1, migrated: 1, unchanged: 0 });
    expect(await (await importDomains(['amber-invoice.com', 'other.test'])).json()).toEqual({ added: 0, migrated: 0, unchanged: 2 });
    const response = await app.request('/internal/inbound-mail', { method: 'POST', headers: inboundHeaders('inbound-secret', 'hidden@other.test'), body: rawMail });
    expect(response.status).toBe(200);
    const { accounts } = await (await app.request('/api/imap/accounts', { headers: authHeaders() })).json();
    expect(accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'old', last_received_at: null, status: 'active' }),
      expect.objectContaining({ domain: 'other.test', last_received_at: expect.stringMatching(/Z$/), status: 'inactive' }),
    ]));
  });

  it('normalizes legacy lease whitespace on both local read paths without relaxing envelope validation', async () => {
    insertInbox('spaced', ' AbC123@ Amber-Invoice.com ');
    await importDomains(['amber-invoice.com']);
    const res = await app.request('/internal/inbound-mail', { method: 'POST', headers: inboundHeaders(), body: rawMail });
    const { id } = await res.json();
    for (const part of ['messages', `messages/${id}`, 'code']) {
      const response = await app.request(`/api/inbox/spaced/${part}`, { headers: authHeaders() });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(id);
    }
  });

  it('uses server arrival, not sender Date, for Worker list, detail and code lease checks', async () => {
    insertInbox('next');
    await importDomains(['amber-invoice.com']);
    const res = await app.request('/internal/inbound-mail', { method: 'POST', headers: inboundHeaders(), body: rawMail });
    const { id } = await res.json();
    getDb().prepare(`UPDATE inbound_messages SET created_at='2026-06-04 23:59:59' WHERE id=?`).run(id);
    const read = (part: string) => app.request(`/api/inbox/next/${part}`, { headers: authHeaders() });
    expect((await (await read('messages')).json()).messages).toEqual([]);
    expect((await read(`messages/${id}`)).status).toBe(404);
    expect((await (await read('code')).json()).codes).toEqual([]);
    getDb().prepare(`UPDATE inbound_messages SET created_at='2026-06-05 00:01:00', received_at='2000-01-01T00:00:00Z' WHERE id=?`).run(id);
    expect(await (await read('code?wait=true&timeout=1')).json()).toMatchObject({ messageId: id, receivedAt: '2026-06-05T00:01:00.000Z' });
  });

  it('applies the lease before the 100-message cap, including fractional expiry', async () => {
    config.inboundMailLocalOnly = true;
    insertInbox('past', 'live@example.test');
    const db = getDb();
    db.exec(`
      UPDATE inboxes SET status='closed', closed_at='2026-06-05 00:01:00', expires_at='2026-06-05T00:00:02.500Z' WHERE id='past';
      INSERT INTO inbound_messages(id, recipient, received_at, created_at)
        VALUES ('inbound:before', 'live@example.test', '', '2026-06-05 00:00:00'),
               ('inbound:own', 'live@example.test', '', '2026-06-05 00:00:02');
      WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<101)
      INSERT INTO inbound_messages(id, recipient, received_at, created_at)
        SELECT 'inbound:later-' || i, 'live@example.test', '', '2026-06-05 00:00:03' FROM seq;
    `);
    const read = (part: string) => app.request(`/api/inbox/past/${part}`, { headers: authHeaders() });
    expect(await (await read('messages')).json()).toMatchObject({ messages: [{ id: 'inbound:own' }] });
    expect(await (await read('code')).json()).toMatchObject({ messageId: 'inbound:own' });
    expect((await read('messages/inbound:later-1')).status).toBe(404);
    db.exec(`UPDATE inboxes SET closed_at='2026-06-05 00:00:02' WHERE id='past'`);
    expect(await (await read('messages')).json()).toMatchObject({ messages: [] });
  });

  it('honors the stored lease for direct Worker provider reads as well as HTTP reads', async () => {
    config.inboundMailLocalOnly = true;
    insertInbox('live', 'live@example.test');
    getDb().exec(`INSERT INTO inbound_messages(id, recipient, received_at, created_at) VALUES
      ('inbound:other', 'live@example.test', '', '2026-06-04 23:59:59'),
      ('inbound:mine', 'live@example.test', '', '2026-06-05 00:00:01')`);
    const provider = new ImapProvider();
    const inbox = { provider: 'imap', address: 'live@example.test', authData: { inboxId: 'live' }, apiBase: '' };
    expect(await provider.getMessages(inbox)).toMatchObject([{ id: 'inbound:mine' }]);
    await expect(provider.getMessage(inbox, 'inbound:other')).rejects.toThrow('Message not found');
    expect(await provider.getMessage(inbox, 'inbound:mine')).toMatchObject({ id: 'inbound:mine' });
    const unbound = { ...inbox, authData: {} };
    await expect(provider.getMessages(unbound)).rejects.toThrow('Message not found');
    await expect(provider.getMessage(unbound, 'inbound:other')).rejects.toThrow('Message not found');
  });

  it('uses the last Worker arrival for latest within one second without changing list order', async () => {
    config.inboundMailLocalOnly = true;
    insertInbox('tied', 'live@example.test');
    getDb().exec(`INSERT INTO inbound_messages(id, recipient, received_at, created_at, subject) VALUES
      ('inbound:z', 'live@example.test', '', '2026-06-05 00:00:01', 'Code: 123456'),
      ('inbound:a', 'live@example.test', '', '2026-06-05 00:00:01', 'Code: 654321')`);
    const read = async (part: string) => (await app.request(`/api/inbox/tied/${part}`, { headers: authHeaders() })).json();
    expect(await read('messages')).toMatchObject({ messages: [{ id: 'inbound:z' }, { id: 'inbound:a' }] });
    expect(await read('code')).toMatchObject({ messageId: 'inbound:a', codes: [{ value: '654321' }] });
    expect(await read('code?excludeMessageId=inbound:a')).toMatchObject({ messageId: 'inbound:z' });
    expect(await read('code?since=2026-06-05T00:00:01Z')).toMatchObject({ messageId: null });
  });

  it('falls back to IMAP in auto mode when only a previous lease has local mail', async () => {
    insertInbox('auto', 'live@example.test');
    getDb().exec(`INSERT INTO inbound_messages(id, recipient, received_at, created_at)
      VALUES ('inbound:old', 'live@example.test', '', '2026-06-04 23:59:59')`);
    vi.spyOn(ImapProvider.prototype, 'getMessages').mockResolvedValue([
      { id: '42', subject: 'current', from: 'sender@example.test', excerpt: '', receivedAt: '2026-06-05T00:02:00Z' },
    ]);
    const res = await app.request('/api/inbox/auto/messages', { headers: authHeaders() });
    expect(await res.json()).toMatchObject({ messages: [{ id: '42' }] });
  });

  it('keeps domain imports admin-only, configured and atomic', async () => {
    getDb().prepare('INSERT INTO api_keys (key,name) VALUES (?,?)').run(hashApiKey('regular'), 'regular');
    expect((await importDomains(['example.org'], true, 'regular')).status).toBe(403);
    for (const bad of [[], 'example.org', ['ok.test', 'a@b.test'], ['*.example.org'], ['bad-.org'], [42]]) {
      expect((await importDomains(bad)).status).toBe(400);
    }
    const secret = config.inboundMailSecret;
    try {
      config.inboundMailSecret = '';
      expect((await importDomains(['ok.test'])).status).toBe(409);
    } finally { config.inboundMailSecret = secret; }
    expect(await new ImapProvider().getDomains()).toEqual([]);
  });

  it('rejects malformed envelope recipients before storing mail', async () => {
    const response = await app.request('/internal/inbound-mail', {
      method: 'POST',
      headers: inboundHeaders('inbound-secret', 'not-an-email'),
      body: rawMail,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid inbound envelope recipient' });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM inbound_messages').get()).toEqual({ count: 0 });
  });
});
