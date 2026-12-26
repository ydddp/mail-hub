import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../src/db.js';
import { BaseProvider, type InboxData, type Message, type MessageDetail, type ProviderMeta } from '../src/providers/base.js';
import { registry } from '../src/providers/registry.js';
import { app, authHeaders } from './helpers/http.js';
import { MessageNotFoundError, UpstreamHttpError } from '../src/errors.js';
import { MESSAGE_RECIPIENTS } from '../src/providers/base.js';
import { rateLimiter } from '../src/rate-limiter.js';

class CodeTestProvider extends BaseProvider {
  meta: ProviderMeta = {
    name: 'code-test',
    displayName: 'Code Test Mail',
    type: 'api',
    tier: 'free',
    trustLevel: 5,
    rateLimit: { createPerMinute: 10, pollPerMinute: 10 },
    retention: 'test',
    features: {
      customUsername: true,
      pollInbox: true,
      realtime: false,
      attachments: false,
    },
  };

  constructor(
    private readonly messages: Message[],
    private readonly details: Record<string, MessageDetail>,
  ) {
    super();
  }

  async getDomains(): Promise<string[]> {
    return ['example.test'];
  }

  async createInbox(): Promise<InboxData> {
    return {
      address: 'user@example.test',
      authData: { token: 'test-token' },
      provider: this.meta.name,
      apiBase: 'https://example.test',
    };
  }

  async getMessages(): Promise<Message[]> {
    return this.messages;
  }

  async getMessage(_inbox: InboxData, messageId: string): Promise<MessageDetail> {
    const detail = this.details[messageId];
    if (!detail) throw new Error(`Unknown message ${messageId}`);
    return detail;
  }
}

function insertCodeInbox(id: string): void {
  getDb().prepare(
    `INSERT INTO inboxes (id, provider, address, auth_data, api_base, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?)`,
  ).run(id, 'code-test', 'user@example.test', JSON.stringify({ token: 'test-token' }), 'https://example.test', '2026-06-05T00:00:00.000Z');
}

describe('inbox code extraction', () => {

  it('returns the selected message id and receivedAt with extracted codes', async () => {
    const receivedAt = '2026-06-05T00:02:00.000Z';
    registry.register(new CodeTestProvider([
      {
        id: 'msg-1',
        from: 'sender@example.test',
        subject: 'Your code is 654321',
        excerpt: '654321',
        receivedAt,
      },
    ], {
      'msg-1': {
        id: 'msg-1',
        from: 'sender@example.test',
        subject: 'Your code is 654321',
        excerpt: '654321',
        receivedAt,
        text: 'Use verification code 654321 to continue.',
      },
    }));
    insertCodeInbox('code-metadata');

    const res = await app.request('/api/inbox/code-metadata/code', { headers: authHeaders() });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      messageId: 'msg-1',
      receivedAt,
      email: {
        from: 'sender@example.test',
        subject: 'Your code is 654321',
      },
      codes: [
        expect.objectContaining({
          type: 'numeric',
          value: '654321',
        }),
      ],
    });
  });

  it('selects the newest absolute instant across mixed offsets and returns UTC', async () => {
    const messages = [
      {id:'older', receivedAt:'2026-06-05T10:00:00+09:00'},
      {id:'newer', receivedAt:'2026-06-05T02:00:00Z'},
    ].map(m => ({...m, from:'sender@example.test',subject:'Code 654321',excerpt:'654321'}));
    registry.register(new CodeTestProvider(messages, Object.fromEntries(messages.map(m => [m.id,{...m,text:'Code 654321'}]))));
    insertCodeInbox('code-offsets');
    const res = await app.request('/api/inbox/code-offsets/code', {headers:authHeaders()});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({messageId:'newer',receivedAt:'2026-06-05T02:00:00.000Z'});
  });
});

// Matching is an opt-in Outlook contract; legacy latest keeps its summary fallback.
describe('Outlook matching code selection', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  function mail(id: string, text = 'Ordinary notification', second = 3): MessageDetail {
    return { id, from: 'sender@example.test', subject: text, text, excerpt: '', receivedAt: `2026-06-05T00:02:0${second}Z` };
  }

  function seed(messages: MessageDetail[], alias = false, limit = 30) {
    const provider = new CodeTestProvider(messages, Object.fromEntries(messages.map(message => [message.id, message])));
    provider.meta.name = 'outlook';
    provider.meta.rateLimit.pollPerMinute = limit;
    registry.register(provider);
    insertCodeInbox('matching');
    getDb().prepare(`UPDATE inboxes SET provider = 'outlook', address = ?, auth_data = ?, expires_at = '2099-01-01 00:00:00' WHERE id = 'matching'`)
      .run(alias ? 'user+current@outlook.com' : 'user@outlook.com', JSON.stringify({ email: 'user@outlook.com' }));
    getDb().prepare(`INSERT INTO outlook_accounts (email, password, client_id, refresh_token, assigned_inbox_id) VALUES ('user@outlook.com', 'pw', 'cid', 'rt', 'matching')`).run();
    return provider;
  }

  function request(query = 'selection=matching') {
    return app.request(`/api/inbox/matching/code?${query}`, { headers: authHeaders() });
  }

  // IDs are subtraction only: they cannot become a detail-read target or loosen since.
  it.each([
    { query: 'selection=matching&excludeMessageId=A', expected: 'B' },
    { query: 'selection=matching&excludeMessageId=A&excludeMessageId=A', expected: 'B' },
    { query: 'selection=latest&excludeMessageId=A', expected: 'B' },
    { query: 'selection=matching&excludeMessageId=other-owner-id', expected: 'A' },
    { query: 'selection=matching&excludeMessageId=A&since=2026-06-05T00:02:02Z', expected: 'B' },
    { query: 'selection=matching&excludeMessageId=A&since=2026-06-05T00:02:03Z', expected: null },
  ])('subtracts IDs without losing equal-time codes: $query', async ({ query, expected }) => {
    const provider = seed([mail('A', 'Code 123456'), mail('B', 'Code 654321')]);
    const details = vi.spyOn(provider, 'getMessage');
    const response = await request(query);
    expect(response.status).toBe(200);
    expect((await response.json()).messageId).toBe(expected);
    expect(details.mock.calls.map(call => call[1])).toEqual(expected ? [expected] : []);
  });

  it.each([
    { query: '', id: 'notice', checked: undefined, complete: undefined },
    { query: 'selection=latest', id: 'notice', checked: undefined, complete: undefined },
    { query: 'selection=matching', id: 'code', checked: 2, complete: true },
    { query: 'selection=matching&type=numeric', id: 'code', checked: 2, complete: true },
  ])('selects the documented candidate for $query', async ({ query, id, checked, complete }) => {
    const provider = seed([mail('code', 'Your code is 654321', 2), mail('notice')]);
    const details = vi.spyOn(provider, 'getMessage');
    const response = await request(query);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.messageId).toBe(id);
    expect(details).toHaveBeenCalledTimes(checked ?? 1);
    if (checked) expect(body.scan).toEqual({ checked, complete, reason: 'matched' });
    else expect(body).not.toHaveProperty('scan');
  });

  it.each(['list', 'detail'])('honors the deadline including the awaited %s', async stage => {
    vi.useFakeTimers();
    const code = mail('code', 'Code 654321');
    const provider = seed([code]);
    const details = vi.spyOn(provider, 'getMessage');
    vi.spyOn(provider, stage === 'list' ? 'getMessages' : 'getMessage').mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 2000));
      return stage === 'list' ? [code] : code;
    });
    const pending = request('selection=matching&timeout=1');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await (await pending).json()).toMatchObject({ codes: [], scan: { reason: 'timeout', complete: false } });
    if (stage === 'list') expect(details).not.toHaveBeenCalled();
  });

  it.each(['list', 'detail'].flatMap(stage => ['close', 'reassign', 'owner', 'address'].map(mutation => ({ stage, mutation }))))
    ('rechecks isolation after $stage await during $mutation', async ({ stage, mutation }) => {
    const code = mail('code', 'Code 654321');
    const provider = seed([code]);
    const mutate = () => {
      if (mutation === 'close') getDb().prepare(`UPDATE inboxes SET status = 'closed', closed_at = datetime('now') WHERE id = 'matching'`).run();
      if (mutation === 'reassign') getDb().prepare(`UPDATE outlook_accounts SET assigned_inbox_id = 'another-inbox'`).run();
      if (mutation === 'owner') getDb().prepare(`UPDATE inboxes SET owner_key = 'another-owner' WHERE id = 'matching'`).run();
      if (mutation === 'address') getDb().prepare(`UPDATE inboxes SET address = 'user+changed@outlook.com' WHERE id = 'matching'`).run();
    };
    if (stage === 'list') vi.spyOn(provider, 'getMessages').mockImplementation(async () => { mutate(); return [code]; });
    else vi.spyOn(provider, 'getMessage').mockImplementation(async () => { mutate(); return code; });
    const response = await request();
    expect([200, 404]).toContain(response.status);
    const body = await response.json();
    expect(body.codes ?? []).toEqual([]);
    expect(body.messageId ?? null).toBeNull();
  });

  it.each(['list', 'detail'])('keeps alias recipient evidence scoped on %s', async stage => {
    const code = mail('code', 'Code 654321');
    code[MESSAGE_RECIPIENTS] = ['user+previous@outlook.com'];
    const provider = seed(stage === 'list' ? [code] : [{ ...code, [MESSAGE_RECIPIENTS]: ['user+current@outlook.com'] }], true);
    if (stage === 'detail') vi.spyOn(provider, 'getMessage').mockResolvedValue(code);
    expect((await (await request()).json()).codes).toEqual([]);
  });

  it.each([true, false])('reports only confirmed recipient evidence (known=%s)', async known => {
    const code = mail('code', 'Code 654321');
    if (known) code[MESSAGE_RECIPIENTS] = ['user@outlook.com'];
    seed([code]);
    expect(await (await request()).json()).toMatchObject({ email: { recipientAddress: known ? 'user@outlook.com' : null } });
  });
});
