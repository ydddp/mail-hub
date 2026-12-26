import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../src/db.js';
import { app, authHeaders } from './helpers/http.js';
import { rateLimiter } from '../src/rate-limiter.js';
import { OutlookProvider } from '../src/providers/outlook.js';
import { evictClient } from '../src/providers/imap-core.js';
import type { MailboxScanControl } from '../src/providers/base.js';

const imapState = vi.hoisted(() => ({ validity: '11', selected: 'INBOX', ranges: [] as number[][], searches: [] as unknown[], change: false, count: 24, failJunk: false, detailClose: false, bodyFailure: false, downloads: 0 }));
vi.mock('imapflow', () => ({ ImapFlow: class {
  get mailbox() { return { uidValidity: BigInt(imapState.validity) }; }
  async connect() {} once() {} async logout() {} close() {}
  async list() { return [{ path: 'INBOX' }, { path: 'Junk', specialUse: '\\Junk' }]; }
  async getMailboxLock(path: string) { if (path === 'Junk' && imapState.failJunk) throw new Error('Junk unavailable'); imapState.selected = path; return { release() {} }; }
  async search(criteria: unknown) { imapState.searches.push(criteria); return imapState.selected === 'INBOX' ? Array.from({ length: imapState.count }, (_, i) => i + 1) : []; }
  async *fetch(range: number[]) {
    imapState.ranges.push(range);
    for (const uid of range) yield { uid, internalDate: new Date('2026-06-05T00:02:00Z'), envelope: { to: [{ address: uid === 24 ? `prefix${recipient}` : recipient }], subject: 'notification' } };
    if (imapState.change) imapState.validity = '12';
  }
  async fetchOne() {
    if (imapState.detailClose) getDb().prepare(`UPDATE inboxes SET status='closed' WHERE id='scan'`).run();
    return { uid: 1, internalDate: new Date('2026-06-05T00:02:00Z'), envelope: { to: [{ address: recipient }] }, bodyStructure: { type: 'text/plain' } };
  }
  async download() { imapState.downloads++; if (imapState.bodyFailure) throw new Error('body unavailable'); return { meta: {}, content: (async function* () { yield Buffer.from('Code 654321'); })() }; }
} }));

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); evictClient(`outlook:${email}`); imapState.validity = '11'; imapState.change = false; imapState.ranges = []; imapState.searches = []; imapState.count = 24; imapState.failJunk = false; imapState.detailClose = false; imapState.bodyFailure = false; imapState.downloads = 0; });
const email = 'scan@outlook.com';
const recipient = 'scan+lease@outlook.com';
const graphInbox = 'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages';
const graphJunk = 'https://graph.microsoft.com/v1.0/me/mailFolders/junkemail/messages';
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
function seed(api = 'graph') {
  getDb().prepare(`INSERT INTO outlook_accounts (email,password,client_id,refresh_token,api_type,assigned_inbox_id) VALUES (?,'pw','scan-client','scan-refresh',?,'scan')`).run(email, api);
  getDb().prepare(`INSERT INTO inboxes (id,provider,address,auth_data,created_at,expires_at) VALUES ('scan','outlook',?,?,'2026-06-05 00:00:00','2099-01-01 00:00:00')`).run(recipient, JSON.stringify({ email }));
}
function mail(id: string, address = recipient, received = '2026-06-05T00:02:00Z') {
  return { id, subject: 'notification', receivedDateTime: received, toRecipients: [{ emailAddress: { address } }] };
}
function request(query = '') { return app.request(`/api/inbox/scan/code?selection=matching${query}`, { headers: authHeaders() }); }

describe('bounded Outlook matching scan', () => {
  it.each([{}, { value: null }, { value: {} }, { value: 'not a list' }])('does not report no-code for a malformed list payload %#', async payload => {
    seed();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('/oauth2/') ? json({ access_token: 'scan-token' }) : json(payload)));
    const response = await request();
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/malformed/i), scan: { complete: false, reason: 'error' } });
  });
  it('keeps IMAP UIDVALIDITY snapshots across wait rounds of the same request', async () => {
    seed('imap'); imapState.count = 0;
    vi.stubGlobal('fetch', vi.fn(async () => json({ access_token: 'scan-token' })));
    const control: MailboxScanControl = { budget: { pages: 0, metadata: 0 }, checkpoint() {}, run: operation => operation(), read: operation => operation() };
    const provider = new OutlookProvider();
    const box = { address: recipient, authData: { email }, provider: 'outlook', apiBase: '' };
    await provider.scanMessages(box, control);
    imapState.validity = '12';
    await expect(provider.scanMessages(box, control)).rejects.toThrow(/UIDVALIDITY.*reload/i);
  });

  it.each(['folder failure', 'body failure', 'lease closed during detail'])('keeps IMAP matching %s explicit and prevents later body reads', async mode => {
    seed('imap'); imapState.count = 1;
    imapState.failJunk = mode === 'folder failure'; imapState.bodyFailure = mode === 'body failure'; imapState.detailClose = mode === 'lease closed during detail';
    vi.stubGlobal('fetch', vi.fn(async () => json({ access_token: 'scan-token' })));
    const response = await request();
    expect(response.status).toBe(mode === 'lease closed during detail' ? 200 : 502);
    const data = await response.json();
    if (mode === 'lease closed during detail') { expect(data.codes).toEqual([]); expect(imapState.downloads).toBe(0); }
    else expect(data.error).toMatch(mode === 'folder failure' ? /Junk/ : /body unavailable/);
  });

  it('rechecks a closed lease before consuming an HTTP detail body', async () => {
    seed(); let detailJson = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/oauth2/')) return json({ access_token: 'scan-token' });
      if (String(url).includes('/me/messages/')) {
        getDb().prepare(`UPDATE inboxes SET status='closed' WHERE id='scan'`).run();
        const response = json({ ...mail('A'), body: { content: 'Code 654321', contentType: 'text' } });
        response.json = async () => { detailJson++; return {}; };
        return response;
      }
      return json({ value: String(url).includes('junkemail') ? [] : [mail('A')] });
    }));
    expect((await (await request()).json()).codes).toEqual([]);
    expect(detailJson).toBe(0);
  });
  it('pages only matching IMAP UIDs, checks exact recipients and binds detail IDs to UIDVALIDITY', async () => {
    seed('imap');
    vi.stubGlobal('fetch', vi.fn(async () => json({ access_token: 'scan-token' })));
    const control: MailboxScanControl = { budget: { pages: 0, metadata: 0 }, checkpoint() {}, run: operation => operation(), read: operation => operation() };
    const provider = new OutlookProvider();
    const box = { address: recipient, authData: { email }, provider: 'outlook', apiBase: '' };
    const result = await provider.scanMessages(box, control);
    expect(result.scan).toMatchObject({ pages: 3, metadata: 24, complete: true });
    expect(result.messages).toHaveLength(23);
    expect(imapState.ranges.map(range => range.length)).toEqual([20, 4]);
    expect(imapState.searches.every(criteria => JSON.stringify(criteria) === JSON.stringify({ or: [{ to: recipient }, { cc: recipient }] }))).toBe(true);
    imapState.validity = '12';
    await expect(provider.getMessage(box, result.messages[0].id)).rejects.toThrow(/UIDVALIDITY.*reload/i);
  });

  it('fails an IMAP continuation when the mailbox UIDVALIDITY changes', async () => {
    seed('imap'); imapState.change = true;
    vi.stubGlobal('fetch', vi.fn(async () => json({ access_token: 'scan-token' })));
    const response = await request();
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/UIDVALIDITY.*reload/i) });
    expect(imapState.ranges).toHaveLength(1);
  });
  it.each(['graph', 'outlook'].flatMap(api => [false, true].map(canonical => ({ api, canonical }))))('finds the 21st mailbox message through $api pages (canonical=$canonical)', async ({ api, canonical }) => {
    seed(api);
    const reads: string[] = [];
    const base = api === 'graph' ? graphInbox : 'https://outlook.office.com/api/v2.0/me/mailfolders/inbox/messages';
    const next = `${base}?$skiptoken=page2`;
    // Microsoft Graph returns a folder ID in OData key syntax, not /Inbox/.
    const upstreamNext = canonical ? next.replace(/\/mailfolders\/inbox/i, "/mailFolders('opaque-folder-id')") : next;
    vi.stubGlobal('fetch', vi.fn(async (url: string, opts: RequestInit) => {
      const target = String(url);
      if (target.includes('/oauth2/')) return json({ access_token: 'scan-token' });
      reads.push(target);
      if (target.includes('/me/messages/target')) return json({ ...mail('target'), body: { content: 'Your verification code: 654321', contentType: 'text' } });
      expect(opts.redirect).toBe('error');
      if (target === next) return json({ value: [mail('target')] });
      if (/\/inbox\/messages/i.test(target)) return json({ value: Array.from({ length: 20 }, (_, n) => mail(`other-${n}`, 'someone@outlook.com')), '@odata.nextLink': upstreamNext });
      return json({ value: [] });
    }));
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ messageId: 'target', scan: { checked: 1, pages: 3, metadata: 21, complete: true, truncated: false, scope: 'inbox_and_junk' } });
    expect(reads.filter(url => url.includes('/me/messages/'))).toHaveLength(1);
    expect(rateLimiter.getPollStatus('outlook').currentCount).toBe(4);
  });

  it.each([
    'https://evil.test/v1.0/me/mailFolders/Inbox/messages',
    'https://graph.microsoft.com.evil.test/v1.0/me/mailFolders/Inbox/messages',
    'https://user:pass@graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages',
    'http://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages',
    'https://graph.microsoft.com:444/v1.0/me/mailFolders/Inbox/messages',
    'https://graph.microsoft.com/v1.0/users/other/messages',
    'https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages/other',
  ])('rejects an untrusted continuation before any bearer fetch: %s', async next => {
    seed();
    const reads: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const target = String(url);
      if (target.includes('/oauth2/')) return json({ access_token: 'scan-token' });
      reads.push(target);
      return json({ value: [mail('target')], '@odata.nextLink': next });
    }));
    const response = await request();
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/continuation/i) });
    expect(reads).toHaveLength(1);
  });

  it('rejects malicious continuation even on the final budget page', async () => {
    seed(); let reads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/oauth2/')) return json({ access_token: 'scan-token' });
      reads++;
      const base = String(url).includes('junkemail') ? graphJunk : graphInbox;
      return json({ value: [], '@odata.nextLink': reads === 5 ? 'https://evil.test/' : `${base}?$skiptoken=${reads}` });
    }));
    expect((await request()).status).toBe(502); expect(reads).toBe(5);
  });

  it('does not equate Inbox exhaustion with Junk completion', async () => {
    seed(); let junkPages = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const target = String(url);
      if (target.includes('/oauth2/')) return json({ access_token: 'scan-token' });
      if (!target.includes('junkemail')) return json({ value: [] });
      return json({ value: [], '@odata.nextLink': `${graphJunk}?$skiptoken=${++junkPages}` });
    }));
    expect(await (await request()).json()).toMatchObject({ scan: { complete: false, truncated: true, pages: 5, folders: [{ folder: 'Inbox', complete: true }, { folder: 'Junk', complete: false }] } });
  });

  it('stops on a mid-page lease close before JSON consumption causes further reads', async () => {
    seed(); let reads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/oauth2/')) return json({ access_token: 'scan-token' });
      reads++;
      const response = json({ value: [mail('A')], '@odata.nextLink': `${graphInbox}?$skiptoken=2` });
      response.json = async () => {
        getDb().prepare(`UPDATE inboxes SET status='closed' WHERE id='scan'`).run();
        return { value: [mail('A')], '@odata.nextLink': `${graphInbox}?$skiptoken=2` };
      };
      return response;
    }));
    expect(await (await request()).json()).toMatchObject({ codes: [], scan: { complete: false, scope: 'inbox_and_junk', pages: 1, metadata: 0, partial: true, folders: [{ folder: 'Inbox', complete: false }, { folder: 'Junk', complete: false }] } });
    expect(reads).toBe(1);
  });
});
