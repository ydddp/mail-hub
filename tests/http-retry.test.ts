import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSetting } from '../src/db.js';
import { fetchWithTimeout } from '../src/utils.js';

const proxy = vi.hoisted(() => ({ fetch: vi.fn(), agent: vi.fn(), closed: vi.fn() }));
vi.mock('undici', () => ({
  fetch: proxy.fetch,
  ProxyAgent: class { constructor(url: string) { proxy.agent(url); } async close() { proxy.closed(this); } },
}));

// The public options contract is exercised before retryMode exists in source.
type RetryOptions = RequestInit & { timeout?: number; deadline?: number; retries?: number; retryMode?: 'safe' | 'never' };
const request = (opts: RetryOptions) => fetchWithTimeout('https://upstream.test/operation', opts);

describe.each(['direct', 'proxy'])('HTTP retry safety through %s', (transport) => {
  let upstream: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    proxy.fetch.mockReset();
    proxy.agent.mockClear();
    setSetting('proxy_url', transport === 'proxy' ? 'http://proxy.test:8080' : '');
    upstream = transport === 'proxy' ? proxy.fetch : vi.fn();
    vi.stubGlobal('fetch', transport === 'direct' ? upstream : vi.fn(() => { throw new Error('proxy bypass'); }));
  });
  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function settle(opts: RetryOptions) {
    const pending = request(opts).then(value => ({ value }), error => ({ error }));
    await vi.runAllTimersAsync();
    return pending;
  }

  it.each(['POST', 'post', 'PUT', 'PATCH', 'DELETE'])('does not duplicate a remote %s write after the response disconnects', async (method) => {
    let committedWrites = 0;
    const disconnected = new TypeError('response lost after remote commit');
    upstream.mockImplementation(async () => { committedWrites++; throw disconnected; });
    expect(await settle({ method, retries: 4 })).toEqual({ error: disconnected });
    expect(committedWrites).toBe(1);
  });

  it.each(['headers', 'backoff', 'body'])('bounds %s with the total deadline', async phase => {
    upstream.mockImplementation(async (_url, opts) => {
      if (phase === 'backoff') throw new TypeError('network unavailable');
      if (phase === 'body') return new Response(new ReadableStream({ start() {} }));
      return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true }));
    });
    const pending = request({ deadline: Date.now() + 100, timeout: 15000 }).then(response => response.text()).catch(error => error);
    await vi.advanceTimersByTimeAsync(101);
    expect(await pending).toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('lets never override a GET retry budget', async () => {
    const disconnected = new TypeError('GET has side effects');
    upstream.mockRejectedValue(disconnected);
    expect(await settle({ method: 'GET', retryMode: 'never', retries: 5 })).toEqual({ error: disconnected });
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
