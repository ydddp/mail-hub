import { describe, it, expect, vi, afterEach } from 'vitest';
import { IcloudClient, IcloudApiError, MAILHUB_HME_LABEL } from '../src/providers/icloud-client.js';

afterEach(() => { vi.unstubAllGlobals(); });

/**
 * The client reads the body as text before parsing, so it can report an HTML
 * sign-in page as an expired session instead of a parser error. A stub that
 * only offers json() no longer matches a real Response.
 */
function stubJson(handler: (url: string, init?: RequestInit) => unknown): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(handler(String(url), init)),
  })));
}

/** Whatever the endpoint, answer with this status and body. */
function stubStatus(status: number, body: string): void {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => body,
  })));
}

describe('IcloudClient', () => {
  const alias = { hme: 'a@icloud.com', anonymousId: 'anon-a', isActive: true, label: MAILHUB_HME_LABEL, note: '' };

  it.each([
    ['missing positive success', { result: { hmeEmails: [] } }],
    ['null success', { success: null, result: { hmeEmails: [] } }],
    ['missing aliases', { success: true, result: {} }],
    ['null aliases', { success: true, result: { hmeEmails: null } }],
    ['non-array aliases', { success: true, result: { hmeEmails: {} } }],
    ...[null, {}, { ...alias, anonymousId: '' }, { ...alias, hme: ' ' }, { ...alias, isActive: undefined },
      { ...alias, isActive: null }, { ...alias, isActive: 'false' }].map(item =>
      ['invalid final alias', { success: true, result: { hmeEmails: [alias, item] } }]),
    ...[{ partial: true }, { hasMore: true }, { complete: false }, { continuationToken: 'next' },
      { pagination: { nextPageToken: 'next' } }].map(flags =>
      ['incomplete aliases', { success: true, result: { hmeEmails: [alias], ...flags } }]),
    ['partial envelope', { success: true, partial: true, result: { hmeEmails: [alias] } }],
    ['conflicting identity', { success: true, result: { hmeEmails: [alias, { ...alias, isActive: false }] } }],
    ['conflicting address', { success: true, result: { hmeEmails: [alias, { ...alias, anonymousId: 'other' }] } }],
  ])('refuses %s as a complete activity snapshot', async (_label, envelope) => {
    stubJson(() => envelope);
    const client = new IcloudClient({ cookies: 'c', region: 'global', serviceUrl: 'https://svc.test' });
    await expect(client.listWithForwarding()).rejects.toThrow(IcloudApiError);
  });

  it.each([[], [alias, alias]].map(entries => ({ entries })))('accepts a positively successful complete list and optional forwarding defaults: $entries', async ({ entries }) => {
    stubJson(() => ({ success: true, result: { hmeEmails: entries } }));
    const client = new IcloudClient({ cookies: 'c', region: 'global', serviceUrl: 'https://svc.test' });
    expect(await client.listWithForwarding()).toEqual({
      hmeEmails: entries.length ? [alias] : [], selectedForwardTo: '', forwardToEmails: [],
    });
  });

  it.each(['generate', 'reserve', 'deactivate'] as const)('does not repeat %s after Apple writes and disconnects', async (operation) => {
    const disconnected = new TypeError('response lost after Apple committed the write');
    let committedWrites = 0;
    vi.stubGlobal('fetch', vi.fn(async () => { committedWrites++; throw disconnected; }));
    vi.useFakeTimers();
    try {
      const client = new IcloudClient({ cookies: 'c', region: 'global', serviceUrl: 'https://svc.test' });
      const pending = (operation === 'generate' ? client.generate()
        : operation === 'reserve' ? client.reserve('a@icloud.com', 'label', 'note')
        : client.deactivate('anon-1')).catch(error => error);
      await vi.runAllTimersAsync();
      expect(await pending).toBe(disconnected);
      expect(committedWrites).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks deactivation authority after service discovery and immediately before the POST', async () => {
    const order: string[] = [];
    stubJson(url => {
      order.push(url.includes('/validate') ? 'validate' : 'deactivate');
      return { webservices: { premiummailsettings: { url: 'https://svc.test' } } };
    });
    const lost = new Error('operation no longer owns the lease');
    const client = new IcloudClient({ cookies: 'c', region: 'global' });
    await expect(client.deactivate('alias', () => { order.push('guard'); throw lost; })).rejects.toBe(lost);
    expect(order).toEqual(['validate', 'guard']);
  });

  it('stamps the Mail Hub marker onto every reserved address', async () => {
    let body: Record<string, unknown> = {};
    stubJson((_url, init) => {
      body = JSON.parse(String(init?.body));
      return { success: true, result: { hme: { hme: 'a@icloud.com', anonymousId: 'anon-9', label: '', note: '', isActive: true } } };
    });

    const client = new IcloudClient({ cookies: 'c', region: 'global', serviceUrl: 'https://svc.test' });
    const reserved = await client.reserve('a@icloud.com', MAILHUB_HME_LABEL, 'note');

    // Reconciliation adopts only marked addresses; an unmarked one may be the
    // account owner's personal alias and must never enter the tenant pool.
    expect(body.label).toBe(MAILHUB_HME_LABEL);
    expect(reserved.anonymousId).toBe('anon-9');
  });
});
