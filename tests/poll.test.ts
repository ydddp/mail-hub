import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../src/db.js';
import { registry } from '../src/providers/registry.js';
import { app, authHeaders } from './helpers/http.js';
import { FakeProvider } from './helpers/fake-provider.js';
import type { InboxData, Message, MessageDetail } from '../src/providers/base.js';
import { cleanupExpired } from '../src/app.js';
import { UpstreamHttpError } from '../src/errors.js';
import { hashApiKey } from '../src/crypto.js';
import { rateLimiter } from '../src/rate-limiter.js';
import { TemplateProvider } from '../src/providers/template-provider.js';
import { BUILTIN_TEMPLATES } from '../src/providers/builtin-templates.js';

function insertFakeInbox(id: string): void {
  getDb().prepare(
    `INSERT INTO inboxes (id, provider, address, auth_data, api_base, status)
     VALUES (?, ?, ?, ?, ?, 'active')`,
  ).run(id, 'fake', 'user@example.test', JSON.stringify({ token: 't' }), 'https://fake.test');
}

describe('poll rate limits', () => {

  it('applies the same 429 behavior to /code wait polling', async () => {
    const provider = new FakeProvider({ rateLimit: { createPerMinute: 10, pollPerMinute: 1 } });
    registry.register(provider);
    insertFakeInbox('poll-code');

    expect((await app.request('/api/inbox/poll-code/code', { headers: authHeaders() })).status).toBe(200);
    const limited = await app.request('/api/inbox/poll-code/code?wait=true&timeout=10', { headers: authHeaders() });

    expect(limited.status).toBe(429);
    await expect(limited.json()).resolves.toMatchObject({
      provider: 'fake',
      retryAfter: expect.any(String),
    });
    expect(provider.messagesCount).toBe(1);
    registry.unregister('fake');
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

class WaitingProvider extends FakeProvider {
  readonly entered = deferred();
  readonly released = deferred();
  detailCalls = 0;

  constructor(private readonly blockCall?: number, private readonly rejectBlockedCall = false, private readonly blockedMessages: Message[] = [], private readonly blockedFailure = new Error('temporary provider error')) {
    super({ rateLimit: { createPerMinute: 60, pollPerMinute: 60 } });
  }

  override async getMessages(): Promise<Message[]> {
    this.messagesCount++;
    if (this.messagesCount === this.blockCall) {
      this.entered.resolve();
      await this.released.promise;
      if (this.rejectBlockedCall) throw this.blockedFailure;
      return this.blockedMessages;
    }
    return [];
  }

  override async getMessage(inbox: InboxData, id: string): Promise<MessageDetail> {
    this.detailCalls++;
    return super.getMessage(inbox, id);
  }
}

afterEach(() => { vi.useRealTimers(); });

type PollEnd = 'close' | 'expiry' | 'delete' | 'abort';

async function endPolling(id: string, end: PollEnd, controller: AbortController): Promise<void> {
  if (end === 'abort') {
    controller.abort();
  } else if (end === 'close') {
    expect((await app.request(`/api/inbox/${id}`, { method: 'DELETE', headers: authHeaders() })).status).toBe(200);
  } else {
    getDb().prepare(`UPDATE inboxes SET expires_at = datetime('now', ?) WHERE id = ?`)
      .run(end === 'delete' ? '-40 days' : '-1 second', id);
    if (end === 'delete') await cleanupExpired();
  }
}

describe('long polling lease end', () => {

  it('does not issue a read after sleeping past the deadline', async () => {
    vi.useFakeTimers();
    const provider = new WaitingProvider();
    registry.register(provider);
    insertFakeInbox('poll-deadline');
    const pending = app.request('/api/inbox/poll-deadline/code?wait=true&timeout=1', { headers: authHeaders() });
    await vi.waitFor(() => { expect(vi.getTimerCount()).toBeGreaterThan(0); });
    await vi.advanceTimersByTimeAsync(3000);
    expect((await pending).status).toBe(200);
    expect(provider.messagesCount).toBe(1);
    expect(provider.detailCalls).toBe(0);
  });

  // Owner/existence, lease and cancellation guards take precedence over a simultaneous 429.
  it.each([1, 2].flatMap(call => ['close', 'expiry', 'delete', 'abort', 'new owner'].map(end => ({ call, end }))))
    ('prioritizes $end over a throttled pending poll $call', async ({ call, end }) => {
    vi.useFakeTimers();
    const provider = new WaitingProvider(call, true, [], new UpstreamHttpError('Upstream limited', 429, '41'));
    registry.register(provider);
    insertFakeInbox('limited-guard');
    getDb().prepare(`INSERT INTO api_keys (key, name) VALUES (?, 'poll owner')`).run(hashApiKey('poll-owner'));
    getDb().prepare(`UPDATE inboxes SET owner_key = ? WHERE id = 'limited-guard'`).run(hashApiKey('poll-owner'));
    const controller = new AbortController();
    const pending = app.request('/api/inbox/limited-guard/code?wait=true&timeout=10', { headers: authHeaders('poll-owner'), signal: controller.signal });
    if (call === 2) {
      await vi.waitFor(() => { expect(vi.getTimerCount()).toBeGreaterThan(0); });
      await vi.advanceTimersByTimeAsync(3000);
    }
    await provider.entered.promise;
    if (end === 'new owner') getDb().prepare(`UPDATE inboxes SET owner_key = ? WHERE id = 'limited-guard'`).run(hashApiKey('next-owner'));
    else await endPolling('limited-guard', end as PollEnd, controller);
    provider.released.resolve();
    const response = await pending;
    expect(response.status).toBe(end === 'delete' || end === 'new owner' ? 404 : 200);
    if (response.status === 200) expect(await response.json()).toEqual({ codes: [], email: null, messageId: null, receivedAt: null });
    expect(response.headers.get('Retry-After')).toBeNull();
    expect(provider.messagesCount).toBe(call);
    expect(provider.detailCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<PollEnd>(['close', 'expiry'])('does not start a detail request when a waiting retry returns historical mail after %s', async (end) => {
    vi.useFakeTimers();
    const provider = new WaitingProvider(2, false, [{
      id: 'historical', from: 'sender@test', subject: 'Code 778899', excerpt: '',
      receivedAt: new Date(Date.now() - 60_000).toISOString(),
    }]);
    registry.register(provider);
    insertFakeInbox('retry-historical');
    getDb().prepare(`UPDATE inboxes SET created_at = '2020-01-01 00:00:00' WHERE id = 'retry-historical'`).run();
    const controller = new AbortController();
    const pending = app.request('/api/inbox/retry-historical/code?wait=true&timeout=10', { headers: authHeaders(), signal: controller.signal });
    await vi.waitFor(() => { expect(vi.getTimerCount()).toBeGreaterThan(0); });
    await vi.advanceTimersByTimeAsync(3000);
    await provider.entered.promise;
    await endPolling('retry-historical', end, controller);
    provider.released.resolve();
    await vi.advanceTimersByTimeAsync(15000);

    const response = await pending;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ codes: [], email: null, messageId: null, receivedAt: null });
    expect(provider.messagesCount).toBe(2);
    expect(provider.detailCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each<PollEnd>(['close', 'expiry', 'delete', 'abort'])('stops outbound polling after %s during sleep', async (end) => {
    vi.useFakeTimers();
    const provider = new WaitingProvider();
    registry.register(provider);
    insertFakeInbox('sleep-end');
    const controller = new AbortController();
    const pending = app.request('/api/inbox/sleep-end/code?wait=true&timeout=1', { headers: authHeaders(), signal: controller.signal });
    // A route deadline timer exists before the first list completes now.
    // Drain that list's microtasks before ending a lease *during sleep*.
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.messagesCount).toBe(1);
    await endPolling('sleep-end', end, controller);
    await vi.advanceTimersByTimeAsync(3000);

    const response = await pending;
    expect(response.status).toBe(end === 'delete' ? 404 : 200);
    expect(provider.messagesCount).toBe(1);
    expect(provider.detailCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { call: 1, failure: false, end: 'close' },
    { call: 1, failure: false, end: 'expiry' },
    { call: 1, failure: false, end: 'delete' },
    { call: 1, failure: false, end: 'abort' },
    { call: 1, failure: true, end: 'close' },
    { call: 1, failure: true, end: 'expiry' },
    { call: 1, failure: true, end: 'delete' },
    { call: 1, failure: true, end: 'abort' },
    { call: 2, failure: false, end: 'close' },
    { call: 2, failure: false, end: 'expiry' },
    { call: 2, failure: false, end: 'delete' },
    { call: 2, failure: false, end: 'abort' },
    { call: 2, failure: true, end: 'close' },
    { call: 2, failure: true, end: 'expiry' },
    { call: 2, failure: true, end: 'delete' },
    { call: 2, failure: true, end: 'abort' },
  ] as const)('stops after $end while provider call $call is pending (failure=$failure)', async ({ call, failure, end }) => {
    vi.useFakeTimers();
    const provider = new WaitingProvider(call, failure);
    registry.register(provider);
    insertFakeInbox('provider-end');
    const controller = new AbortController();
    const pending = app.request('/api/inbox/provider-end/code?wait=true&timeout=10', { headers: authHeaders(), signal: controller.signal });
    if (call === 2) {
      await vi.waitFor(() => { expect(vi.getTimerCount()).toBeGreaterThan(0); });
      await vi.advanceTimersByTimeAsync(3000);
    }
    await provider.entered.promise;
    await endPolling('provider-end', end, controller);
    provider.released.resolve();
    await vi.advanceTimersByTimeAsync(15000);

    const response = await pending;
    expect(response.status).toBe(end === 'delete' ? 404 : 200);
    expect(provider.messagesCount).toBe(call);
    expect(provider.detailCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
