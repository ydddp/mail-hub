import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../src/db.js';
import { app, authHeaders } from './helpers/http.js';
import { hashApiKey } from '../src/crypto.js';
import { rateLimiter } from '../src/rate-limiter.js';
import { fetchAccountMailboxPage, resetTokenCache } from '../src/providers/outlook.js';
import { evictClient } from '../src/providers/imap-core.js';

const imap = vi.hoisted(() => ({ validity: '71', selected: 'INBOX', fresh: false, searches: [] as any[], fail: false, reverseDates: false }));
vi.mock('imapflow', () => ({ ImapFlow: class {
  get mailbox() { return { uidValidity: BigInt(imap.validity), uidNext: imap.fresh ? 5 : 4 }; }
  async connect() {} once() {} async logout() {} close() {}
  async list() { return [{ path: 'INBOX' }, { path: 'Junk', specialUse: '\\Junk' }]; }
  async getMailboxLock(path: string) { imap.selected = path; return { release() {} }; }
  async search(criteria: any) {
    imap.searches.push(criteria);
    const upper = criteria.uid ? Number(String(criteria.uid).split(':')[1]) : 99;
    return (imap.selected === 'Junk' ? [1, 2] : imap.fresh ? [1, 2, 3, 4] : [1, 2, 3]).filter(uid => uid <= upper);
  }
  async *fetch(uids: number[]) {
    if (imap.fail) throw new Error('IMAP history page unavailable');
    for (const uid of uids) yield { uid, internalDate: new Date(`2026-06-05T00:02:${String(imap.reverseDates ? 20 - uid * 2 : imap.selected === 'INBOX' ? uid * 2 : uid * 2 - 1).padStart(2, '0')}Z`), envelope: { subject: `${imap.selected}-${uid}`, to: [{ address: account }] } };
  }
} }));

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); imap.validity = '71'; imap.fresh = false; imap.searches = []; imap.fail = false; imap.reverseDates = false; evictClient(`outlook:${account}`); });
const account = 'history-page@outlook.com';
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const mail = (id: string, second: number) => ({ id, subject: id, receivedDateTime: `2026-06-05T00:02:${String(second).padStart(2, '0')}Z`, toRecipients: [{ emailAddress: { address: account } }] });
function seed(api = 'graph', email = account) {
  getDb().prepare(`INSERT INTO outlook_accounts (email,password,client_id,refresh_token,api_type) VALUES (?,'pw','history-client',?,?)`).run(email, `${email}-${Math.random()}`, api);
}
function request(query = '', email = account, key = 'admin-secret') { return app.request(`/api/outlook/accounts/${encodeURIComponent(email)}/mailbox${query ? `?${query}` : ''}`, { headers: authHeaders(key) }); }

describe('administrator Outlook history continuation', () => {

  it('checks current credentials before returning a cached token page', async () => {
    seed();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('/oauth2/') ? json({ access_token: 'history-token' }) : json({ value: String(url).includes('junkemail') ? [] : [mail('A', 5), mail('B', 4)] })));
    const first = await (await request('limit=1')).json();
    expect((await request(`pageToken=${first.nextPageToken}`)).status).toBe(200);
    getDb().prepare(`UPDATE outlook_accounts SET refresh_token='replaced' WHERE email=?`).run(account);
    const replay = await request(`pageToken=${first.nextPageToken}`);
    expect(replay.status).toBe(502); expect((await replay.json()).error).toMatch(/credentials changed.*reload/i);
  });

  it.each(['expired', 'wrong administrator'])('rejects a %s token without reading upstream', async invalid => {
    seed(); let reads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/oauth2/')) return json({ access_token: 'history-token' });
      reads++; return json({ value: String(url).includes('junkemail') ? [] : [mail('A', 5), mail('B', 4)] });
    }));
    const first = await fetchAccountMailboxPage(account, 'admin-A', 1); const count = reads;
    if (invalid === 'expired') { vi.useFakeTimers(); vi.setSystemTime(Date.now() + 600001); }
    await expect(fetchAccountMailboxPage(account, invalid === 'expired' ? 'admin-A' : 'admin-B', 1, first.nextPageToken!)).rejects.toThrow(/reload/i);
    expect(reads).toBe(count);
  });

  it.each([
    'https://evil.test/v1.0/me/mailFolders/Inbox/messages',
    'http://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages',
    'https://user:pass@graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages',
    'https://graph.microsoft.com:444/v1.0/me/mailFolders/Inbox/messages',
    'https://graph.microsoft.com/v1.0/users/other/messages',
    'https://outlook.office.com/api/v2.0/me/mailfolders/inbox/messages',
  ])('rejects malicious or cross-API history nextLink %s before following it', async next => {
    seed(); let reads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/oauth2/')) return json({ access_token: 'history-token' });
      reads++; return json({ value: [mail('A', 5)], '@odata.nextLink': next });
    }));
    expect((await request()).status).toBe(502); expect(reads).toBe(1);
  });

  it('rejects unknown/account-mismatched tokens and ordinary user keys before upstream reads', async () => {
    seed(); seed('graph', 'other-history@outlook.com');
    getDb().prepare(`INSERT INTO api_keys (key,name) VALUES (?,'history user')`).run(hashApiKey('history-user'));
    let reads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/oauth2/')) return json({ access_token: 'history-token' });
      reads++; return json({ value: String(url).includes('junkemail') ? [] : [mail('A', 5), mail('B', 4)] });
    }));
    const first = await (await request('limit=1')).json(); const count = reads;
    expect((await request('pageToken=unknown')).status).toBe(400);
    expect((await request(`pageToken=${first.nextPageToken}`, 'other-history@outlook.com')).status).toBe(400);
    expect((await request(`pageToken=${first.nextPageToken}`, account, 'history-user')).status).toBe(403);
    expect(reads).toBe(count);
  });
});
