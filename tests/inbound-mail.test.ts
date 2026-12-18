import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { getDb } from '../src/db.js';
import { app } from './helpers/http.js';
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
