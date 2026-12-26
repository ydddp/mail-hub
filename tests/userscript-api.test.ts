import { describe, expect, it } from 'vitest';
import {
  ApiError,
  RequestAbortedError,
  RequestTimeoutError,
  createApiClient,
  normalizeBaseUrl,
} from '../userscript/src/api.js';
import type { HttpRequest, HttpResponse, HttpSend } from '../userscript/src/gm.js';

const KEY = 'mk_livekey_do_not_leak';

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
  timeoutMs: number;
}

function recorder(reply: (req: HttpRequest) => HttpResponse | Promise<HttpResponse>) {
  const sent: Sent[] = [];
  const send: HttpSend = async (req) => {
    sent.push({
      method: req.method,
      url: req.url,
      headers: { ...(req.headers ?? {}) },
      body: req.body,
      timeoutMs: req.timeoutMs,
    });
    return await reply(req);
  };
  return { sent, send };
}

function json(status: number, body: unknown, extra: Partial<HttpResponse> = {}): HttpResponse {
  return { status, responseText: JSON.stringify(body), headers: {}, ...extra };
}

function client(send: HttpSend) {
  return createApiClient({ baseUrl: 'https://mail.example.com', apiKey: KEY, send });
}

describe('request boundary', () => {
  it('creates an inbox with the normalized service and no provider in auto mode', async () => {
    const { sent, send } = recorder(() => json(201, {
      id: 'inbox-1', address: 'alpha@mailtm.example', provider: 'mailtm',
      expiresAt: '2026-11-14T00:00:00.000Z', features: { pollInbox: true },
    }));

    const created = await client(send).createInbox({ service: 'Discord.com', provider: null });

    expect(created).toMatchObject({ id: 'inbox-1', provider: 'mailtm' });
    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('POST');
    expect(sent[0].url).toBe('https://mail.example.com/api/inbox');
    expect(JSON.parse(sent[0].body!)).toEqual({ for: 'discord.com', needPolling: true });
  });

  it('keeps the bearer token out of the URL and out of every query string', async () => {
    const { sent, send } = recorder(() => json(200, { providers: [] }));

    await client(send).listProviders();

    for (const request of sent) {
      expect(request.url).not.toContain(KEY);
      expect(request.url).not.toContain('mk_');
      expect(request.headers.Authorization).toBe(`Bearer ${KEY}`);
    }
  });

  it('only ever talks to the configured origin', async () => {
    const { sent, send } = recorder(() => json(200, { codes: [], email: null, messageId: null, receivedAt: null }));

    await client(send).waitForCode({ inboxId: 'inbox-1', timeoutSeconds: 20, exclude: [] });

    expect(new URL(sent[0].url).origin).toBe('https://mail.example.com');
  });

  it('encodes opaque inbox ids instead of letting them alter the path', async () => {
    const { sent, send } = recorder(() => json(200, { ok: true }));

    await client(send).closeInbox('a/b c?d');

    expect(sent[0].method).toBe('DELETE');
    expect(sent[0].url).toBe('https://mail.example.com/api/inbox/a%2Fb%20c%3Fd');
  });
});

describe('code polling', () => {
  it('asks for a single long poll with the exclusions it was given', async () => {
    const { sent, send } = recorder(() => json(200, {
      codes: [{ type: 'numeric', value: '482913', confidence: 0.9, context: 'code' }],
      email: { from: 'no-reply@discord.com', subject: 'Your code' },
      messageId: 'm-1', receivedAt: '2026-11-13T10:00:00.000Z',
    }));

    const result = await client(send).waitForCode({
      inboxId: 'inbox-1', timeoutSeconds: 20, exclude: ['m-0', 'm-00'],
    });

    expect(result.codes[0].value).toBe('482913');
    expect(sent).toHaveLength(1);
    const url = new URL(sent[0].url);
    expect(url.pathname).toBe('/api/inbox/inbox-1/code');
    expect(url.searchParams.get('wait')).toBe('true');
    expect(url.searchParams.get('timeout')).toBe('20');
    expect(url.searchParams.getAll('excludeMessageId')).toEqual(['m-0', 'm-00']);
  });
});

describe('failure classification', () => {

  it('discards a response that arrived from a foreign origin', async () => {
    const { send } = recorder(() => json(200, { ok: true }, { finalUrl: 'https://evil.example/collect' }));

    const error = await client(send).listProviders().catch((e: ApiError) => e);

    expect(error).toMatchObject({ kind: 'protocol' });
  });
});
