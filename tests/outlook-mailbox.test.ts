import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../src/db.js';
import { hashApiKey } from '../src/crypto.js';
import { app, authHeaders } from './helpers/http.js';

/**
 * An inbox is a LEASE over a pooled Outlook mailbox, and its message list is
 * clipped to that lease (inbox-history-isolation.test.ts locks that down — the
 * previous tenant's verification codes must never surface there).
 *
 * The clip left no way to see the rest of the mailbox at all: the account page
 * linked to the newest lease, so mail from an earlier lease, or arriving while
 * the account sat idle between leases, was unreachable from anywhere in the UI.
 * The mailbox route answers that other question — asked of the ACCOUNT, not of a
 * lease, and only for an admin — and files every message under the lease that
 * held the mailbox when it arrived.
 */

interface StubMessage {
  id: string;
  subject: string;
  receivedAt: string;
  folder?: 'inbox' | 'junk';
  to?: string[];
  cc?: string[];
}

const seenUrls: string[] = [];

function stubMailbox(messages: StubMessage[], transport: 'graph' | 'outlook' = 'graph'): void {
  seenUrls.length = 0;
  const toGraph = (m: StubMessage) => ({
    id: m.id,
    subject: m.subject,
    receivedDateTime: m.receivedAt,
    from: { emailAddress: { name: 'Sender', address: 'sender@x.test' } },
    bodyPreview: '',
    body: { content: `<p>${m.subject}</p>`, contentType: 'html' },
    toRecipients: m.to?.map(address => ({ emailAddress: { address } })),
    ccRecipients: m.cc?.map(address => ({ emailAddress: { address } })),
  });
  const encode = (m: StubMessage) => transport === 'graph' ? toGraph(m) : {
    Id: m.id, Subject: m.subject, ReceivedDateTime: m.receivedAt,
    ToRecipients: m.to?.map(Address => ({ EmailAddress: { Address } })),
    CcRecipients: m.cc?.map(Address => ({ EmailAddress: { Address } })),
  };

  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url);
    seenUrls.push(u);
    const json = (payload: unknown) => new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    if (u.includes('/oauth2/v2.0/token')) return json({ access_token: 'at-mailbox' });
    if ((u.includes('graph.microsoft.com') || u.includes('outlook.office.com/api/')) && /\/mailfolders\/inbox\//i.test(u)) {
      return json({ value: messages.filter((m) => m.folder !== 'junk').map(encode) });
    }
    if ((u.includes('graph.microsoft.com') || u.includes('outlook.office.com/api/')) && /\/mailfolders\/junkemail\//i.test(u)) {
      return json({ value: messages.filter((m) => m.folder === 'junk').map(encode) });
    }
    if (u.includes('/me/messages/')) {
      const id = u.split('/me/messages/')[1].split('?')[0];
      const found = messages.find((m) => m.id === id);
      if (!found) return new Response('{}', { status: 404 });
      return json(encode(found));
    }
    return new Response('{}', { status: 404 });
  }));
}

let accountSeq = 0;

function insertAccount(email: string): void {
  accountSeq += 1;
  getDb().prepare(
    `INSERT INTO outlook_accounts (email, password, client_id, refresh_token, token_status, api_type)
     VALUES (?, 'pw', ?, ?, 'valid', '')`,
  ).run(email, `cid-${accountSeq}`, `rt-mailbox-${accountSeq}`);
}

function insertLease(id: string, accountEmail: string, opts: {
  createdAt: string;
  status?: string;
  closedAt?: string | null;
  expiresAt?: string | null;
  address?: string;
  service?: string | null;
}): void {
  getDb().prepare(
    `INSERT INTO inboxes (id, provider, address, auth_data, api_base, target_service, created_at, expires_at, closed_at, status)
     VALUES (?, 'outlook', ?, ?, '', ?, ?, ?, ?, ?)`,
  ).run(
    id,
    opts.address ?? accountEmail,
    JSON.stringify({ email: accountEmail, password: 'pw', clientId: 'cid', refreshToken: 'rt' }),
    opts.service ?? null,
    opts.createdAt,
    opts.expiresAt ?? null,
    opts.closedAt ?? null,
    opts.status ?? 'closed',
  );
}

interface MailboxBody {
  email: string;
  limit: number;
  truncated: boolean;
  messages: { id: string; leaseId: string | null; leaseState: string; recipientAddress?: string; recipientMatch: string }[];
  leases: { id: string; address: string; createdAt: string; endedAt: string | null; status: string; targetService: string | null }[];
}

async function getMailbox(email: string, query = ''): Promise<MailboxBody> {
  const res = await app.request(`/api/outlook/accounts/${encodeURIComponent(email)}/mailbox${query}`, { headers: authHeaders() });
  expect(res.status).toBe(200);
  return await res.json() as MailboxBody;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Outlook account mailbox view', () => {

  it('applies active expires_at as a strict half-open mailbox classification boundary', async () => {
    const email = 'pool-active-expiry@outlook.com';
    insertAccount(email);
    insertLease('i-active-expiry', email, {
      createdAt: '2026-07-24 09:00:00',
      expiresAt: '2026-07-24 10:00:00',
      status: 'active',
    });
    stubMailbox([
      { id: 'm-before-expiry', subject: 'before expiry', receivedAt: '2026-07-24T09:59:59Z' },
      { id: 'm-at-expiry', subject: 'at expiry', receivedAt: '2026-07-24T10:00:00Z' },
      { id: 'm-after-expiry', subject: 'after expiry', receivedAt: '2026-07-24T10:00:01Z' },
    ]);

    const body = await getMailbox(email);
    expect(body.messages.map((message) => [message.id, message.leaseState])).toEqual([
      ['m-after-expiry', 'gap'],
      ['m-at-expiry', 'gap'],
      ['m-before-expiry', 'lease'],
    ]);
    expect(body.leases[0].endedAt).toBe('2026-07-24T10:00:00.000Z');
  });

  it('is admin-only: an API key cannot reach the mailbox behind its own inbox', async () => {
    const email = 'pool8@outlook.com';
    insertAccount(email);
    getDb().prepare(`INSERT INTO api_keys (key, name) VALUES (?, 'tenant')`).run(hashApiKey('tenant-key'));
    stubMailbox([{ id: 'm-any', subject: 'anything', receivedAt: '2026-07-27T14:03:00Z' }]);

    const list = await app.request(`/api/outlook/accounts/${email}/mailbox`, { headers: authHeaders('tenant-key') });
    const detail = await app.request(`/api/outlook/accounts/${email}/mailbox/m-any`, { headers: authHeaders('tenant-key') });

    expect(list.status).toBe(403);
    expect(detail.status).toBe(403);
  });

  it('404s for an account that is not in the pool, before spending a token', async () => {
    stubMailbox([]);
    const res = await app.request('/api/outlook/accounts/ghost@outlook.com/mailbox', { headers: authHeaders() });
    expect(res.status).toBe(404);
    expect(seenUrls).toHaveLength(0);
  });
});

/**
 * closed_at is what makes the lease windows above truthful, so it has to be
 * written on both paths that end a lease — the manual close and the hourly
 * expiry sweep. Only the manual path is exercised here; cleanup.test.ts owns
 * the sweep.
 */
describe('closed_at', () => {
  it('is stamped when an inbox is closed by hand', async () => {
    const email = 'pool10@outlook.com';
    insertAccount(email);
    insertLease('i-close', email, { createdAt: '2026-07-27 14:02:00', status: 'active' });

    const res = await app.request('/api/inbox/i-close', { method: 'DELETE', headers: authHeaders() });
    expect(res.status).toBe(200);

    const row = getDb().prepare(`SELECT status, closed_at FROM inboxes WHERE id = 'i-close'`).get() as { status: string; closed_at: string | null };
    expect(row.status).toBe('closed');
    expect(row.closed_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});
