import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatch } from '../src/dispatcher.js';
import { getDb, getRow, getSetting, removeNullProviderConfigRows } from '../src/db.js';
import { registry } from '../src/providers/registry.js';
import { rateLimiter } from '../src/rate-limiter.js';
import { UpstreamHttpError } from '../src/errors.js';
import { hashApiKey } from '../src/crypto.js';
import {
  SEEDED_FLAG,
  computeDefaultOrder,
  evaluateDispatch,
  resolveDispatchOrder,
  seedDispatchRulesFromPriority,
} from '../src/dispatch-rules.js';
import { FakeProvider } from './helpers/fake-provider.js';
import { app, authHeaders, jsonHeaders } from './helpers/http.js';
import type { InboxData } from '../src/providers/base.js';

class FailingDomainsProvider extends FakeProvider {
  override async getDomains(): Promise<string[]> {
    this.getDomainsCount++;
    throw new UpstreamHttpError(`[${this.meta.name}] domains 503`, 503);
  }
}

class HangingDomainsProvider extends FakeProvider {
  override getDomains(): Promise<string[]> {
    this.getDomainsCount++;
    return new Promise(() => {});
  }
}

class TransientCreateProvider extends FakeProvider {
  override async createInbox(): Promise<InboxData> {
    this.createCount++;
    throw new UpstreamHttpError(`[${this.meta.name}] create 503`, 503);
  }
}

const OPEN = { createPerMinute: 0, pollPerMinute: 0 };

/** Disable every real provider so only the fakes registered here take part. */
function onlyFakes(...providers: FakeProvider[]): () => void {
  getDb().prepare(`UPDATE provider_config SET enabled = 0`).run();
  for (const p of providers) registry.register(p);
  return () => { for (const p of providers) registry.unregister(p.meta.name); };
}

function putRule(service: string, body: unknown, token = 'admin-secret') {
  return app.request(`/api/dispatch/rules/${encodeURIComponent(service)}`, {
    method: 'PUT',
    headers: jsonHeaders(token),
    body: JSON.stringify(body),
  });
}

async function preview(service?: string, token = 'admin-secret') {
  const qs = service ? `?for=${encodeURIComponent(service)}` : '';
  const res = await app.request(`/api/dispatch/preview${qs}`, { headers: authHeaders(token) });
  return { res, data: await res.json() as { service: string | null; rule: { source: string; others: string }; candidates: Array<{ provider: string; eligible: boolean; reason?: string; cooldownReason?: string | null; nextAvailableAt?: string | null }> } };
}

describe('dispatch eligibility reasons', () => {
  afterEach(() => { rateLimiter.reset(); });

  it('lets a service rule name a manual-only provider but the global rule does not', async () => {
    const cleanup = onlyFakes(new FakeProvider({ name: 'paid', trustLevel: 1, rateLimit: OPEN }));
    getDb().prepare(`UPDATE provider_config SET enabled = 1, auto_dispatch = 0 WHERE provider = 'paid'`).run();

    await putRule('*', { order: ['paid'] });
    expect(evaluateDispatch({ service: 'other.test', needPolling: true }).candidates[0]).toMatchObject({ provider: 'paid', eligible: false, reason: 'manual_only' });

    await putRule('named.test', { order: ['paid'] });
    expect(evaluateDispatch({ service: 'named.test', needPolling: true }).candidates[0]).toEqual({ provider: 'paid', eligible: true });
    cleanup();
  });
});

describe('dispatch walks the resolved order', () => {
  afterEach(() => { rateLimiter.reset(); vi.useRealTimers(); });

  it('tries the first eligible provider and never touches the ones behind it', async () => {
    const first = new FakeProvider({ name: 'first', trustLevel: 1, rateLimit: OPEN });
    const second = new FakeProvider({ name: 'second', trustLevel: 5, rateLimit: OPEN });
    const cleanup = onlyFakes(first, second);
    await putRule('*', { order: ['first', 'second'] });

    await expect(dispatch({ for: 'svc.test' })).resolves.toMatchObject({ provider: 'first' });
    expect(first.getDomainsCount).toBe(1);
    expect(second.getDomainsCount).toBe(0);
    expect(second.createCount).toBe(0);
    cleanup();
  });

  it('skips a rate-limited leader and a disabled one, in order', async () => {
    const limited = new FakeProvider({ name: 'limited', rateLimit: { createPerMinute: 1, pollPerMinute: 0 } });
    const off = new FakeProvider({ name: 'off', rateLimit: OPEN });
    const ok = new FakeProvider({ name: 'ok', rateLimit: OPEN });
    const cleanup = onlyFakes(limited, off, ok);
    getDb().prepare(`UPDATE provider_config SET enabled = 0 WHERE provider = 'off'`).run();
    rateLimiter.reserveCreate('limited');
    await putRule('*', { order: ['limited', 'off', 'ok'] });

    await expect(dispatch({})).resolves.toMatchObject({ provider: 'ok' });
    expect(limited.createCount).toBe(0);
    expect(off.createCount).toBe(0);
    cleanup();
  });

  it('falls through when the leader fails to create, cooling it down', async () => {
    const flaky = new TransientCreateProvider({ name: 'flaky', rateLimit: OPEN });
    const ok = new FakeProvider({ name: 'ok', rateLimit: OPEN });
    const cleanup = onlyFakes(flaky, ok);
    await putRule('*', { order: ['flaky', 'ok'] });

    await expect(dispatch({})).resolves.toMatchObject({ provider: 'ok' });
    expect(flaky.createCount).toBe(1);
    expect(rateLimiter.getCreateStatus('flaky').cooldownReason).toBe('transient-error');
    cleanup();
  });

  it('gives up on a domain fetch that never settles and cools the provider down', async () => {
    vi.useFakeTimers();
    const stuck = new HangingDomainsProvider({ name: 'stuck', rateLimit: OPEN });
    const ok = new FakeProvider({ name: 'ok', rateLimit: OPEN });
    const cleanup = onlyFakes(stuck, ok);
    await putRule('*', { order: ['stuck', 'ok'] });

    const pending = dispatch({});
    await vi.advanceTimersByTimeAsync(5_100);
    await expect(pending).resolves.toMatchObject({ provider: 'ok' });
    expect(stuck.createCount).toBe(0);
    const status = rateLimiter.getCreateStatus('stuck');
    expect(status.cooldownReason).toBe('transient-error');
    expect(status.available).toBe(false);
    cleanup();
  });

  it('exhausts an exclude rule without touching anything outside it', async () => {
    const listed = new TransientCreateProvider({ name: 'listed', rateLimit: OPEN });
    const outside = new FakeProvider({ name: 'outside', rateLimit: OPEN });
    const cleanup = onlyFakes(listed, outside);
    await putRule('strict.test', { order: ['listed'], others: 'exclude' });

    await expect(dispatch({ for: 'strict.test' })).rejects.toThrow(/All providers exhausted[\s\S]*listed/);
    expect(outside.createCount).toBe(0);
    expect(outside.getDomainsCount).toBe(0);
    cleanup();
  });

  it('ignores rules entirely when the caller names a provider', async () => {
    const named = new FakeProvider({ name: 'named', rateLimit: OPEN });
    const cleanup = onlyFakes(named);
    getDb().prepare(`UPDATE provider_config SET auto_dispatch = 0 WHERE provider = 'named'`).run();
    await putRule('x.test', { order: ['imap'], others: 'exclude' });

    await expect(dispatch({ for: 'x.test', provider: 'named' })).resolves.toMatchObject({ provider: 'named' });
    cleanup();
  });
});

describe('dispatch rules API', () => {
  it('requires admin for rule management', async () => {
    getDb().prepare(`INSERT INTO api_keys (key, name) VALUES (?, ?)`).run(hashApiKey('mk_user'), 'user');
    expect((await app.request('/api/dispatch/rules', { headers: authHeaders('mk_user') })).status).toBe(403);
    expect((await putRule('*', { order: ['imap'] }, 'mk_user')).status).toBe(403);
  });
});

describe('priority removal and upgrade path', () => {

  it('seeds a global rule from legacy priority using the old static score, once', () => {
    const db = getDb();
    db.prepare(`DELETE FROM settings WHERE key = ?`).run(SEEDED_FLAG);
    // IMAP trust 10 + priority 1 = 101 beats Outlook trust 4 + priority 2 = 42;
    // a lexicographic (priority, trust) sort would have flipped them.
    db.prepare(`UPDATE provider_config SET priority = 1 WHERE provider = 'imap'`).run();
    db.prepare(`UPDATE provider_config SET priority = 2 WHERE provider = 'outlook'`).run();

    expect(seedDispatchRulesFromPriority()).toBe(true);
    const rule = resolveDispatchOrder();
    expect(rule.source).toBe('global');
    expect(rule.order.indexOf('imap')).toBeLessThan(rule.order.indexOf('outlook'));
    expect(getSetting(SEEDED_FLAG)).toBe('1');

    db.prepare(`UPDATE provider_config SET priority = 500 WHERE provider = 'mailtm'`).run();
    expect(seedDispatchRulesFromPriority()).toBe(false);
    expect(resolveDispatchOrder().order[0]).not.toBe('mailtm');
  });
});
