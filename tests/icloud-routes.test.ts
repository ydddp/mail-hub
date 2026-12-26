import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { assertTestPath } from './helpers/test-storage.js';
import { dirname } from 'path';
import { app, authHeaders, jsonHeaders } from './helpers/http.js';
import { getDb, initDb } from '../src/db.js';
import { hashApiKey } from '../src/crypto.js';
import { trustTokenPath } from '../src/providers/icloud-auth.js';

const srpMockState = vi.hoisted(() => ({ rejectPassword: false }));

vi.mock('icloudjs', () => {
  class FakeService {
    authStore = { trustToken: '', getHeaders: () => ({ Cookie: '' }) };
    status = 'MfaRequested';
    awaitReady = Promise.resolve();
    async authenticate(): Promise<void> {
      if (srpMockState.rejectPassword) throw new Error('Apple rejected the password');
    }
  }
  return { default: FakeService };
});

afterEach(() => {
  srpMockState.rejectPassword = false;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function recoveryFixture(serviceUrl = 'https://svc.test', state = 'retiring'): void {
  getDb().prepare(`INSERT INTO icloud_accounts (id, apple_id, cookies, hme_service_url)
    VALUES ('recovery-account', 'recovery@icloud.com', 'c', ?)`).run(serviceUrl);
  getDb().prepare(`INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state)
    VALUES ('recovery@icloud.com', 'recovery-account', 'recovery-alias', ?)`).run(state);
}

function retireRecovery(): Promise<Response> {
  return app.request('/api/icloud/addresses/recovery@icloud.com/retire', { method: 'POST', headers: jsonHeaders() });
}

function recoverySnapshot(active: boolean): Response {
  return new Response(JSON.stringify({ success: true, result: {
    hmeEmails: [{ hme: 'renamed@icloud.com', anonymousId: 'recovery-alias', isActive: active }],
  } }));
}

describe('iCloud admin routes', () => {

  it('refuses a non-admin caller', async () => {
    // A request with no token at all is answered 401 by the global /api/*
    // middleware and never reaches this router, so the caller has to be a real
    // regular API key for the admin boundary itself to be under test.
    getDb().prepare(`INSERT INTO api_keys (key, name) VALUES (?, ?)`).run(hashApiKey('mk_user'), 'user');

    const res = await app.request('/api/icloud/accounts', { headers: authHeaders('mk_user') });
    expect(res.status).toBe(403);
  });

  it('creates an account without echoing its secrets back', async () => {
    const res = await app.request('/api/icloud/accounts', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        appleId: 'me@icloud.com',
        cookies: 'X-APPLE-WEBAUTH-TOKEN=secret; X-APPLE-WEBAUTH-USER=whoami',
        imapUser: 'me@icloud.com',
        imapPassword: 'abcd-efgh-ijkl-mnop',
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { account: Record<string, unknown> };
    expect(body.account.apple_id).toBe('me@icloud.com');
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(JSON.stringify(body)).not.toContain('abcd-efgh');
  });

  it('never returns cookies or the app-specific password when listing accounts', async () => {
    // The list route carries its own column list, so the create route's
    // omission proves nothing about it.
    getDb().prepare(
      `INSERT INTO icloud_accounts (id, apple_id, cookies, imap_password)
       VALUES ('acc-list', 'me@icloud.com', 'X-APPLE-WEBAUTH-TOKEN=cookie-secret', 'wxyz-app-password')`,
    ).run();

    const res = await app.request('/api/icloud/accounts', { headers: authHeaders() });

    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).toContain('acc-list');
    expect(raw).not.toContain('cookie-secret');
    expect(raw).not.toContain('wxyz-app-password');
  });

  it('claims the address before Apple is called, so dispatch cannot grab it mid-retire', async () => {
    getDb().prepare(
      `INSERT INTO icloud_accounts (id, apple_id, cookies, hme_service_url)
       VALUES ('acc-order', 'me@icloud.com', 'c', 'https://svc.test')`,
    ).run();
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id) VALUES ('mid@icloud.com', 'acc-order', 'anon-mid')`,
    ).run();

    const statesSeenByApple: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => {
      const row = getDb().prepare(
        `SELECT state FROM icloud_addresses WHERE hme = 'mid@icloud.com'`,
      ).get() as { state: string };
      statesSeenByApple.push(row.state);
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ success: true, result: {} }) };
    }));

    const res = await app.request('/api/icloud/addresses/mid@icloud.com/retire', {
      method: 'POST', headers: jsonHeaders(),
    });

    expect(res.status).toBe(200);
    // The row must already be off the market while Apple deactivates it. When
    // it was still 'free' here, a dispatch could claim it in that window and
    // end up holding an alias Apple had just killed.
    expect(statesSeenByApple).toEqual(['retiring']);
  });

  it('puts the address back as it was only when Apple explicitly rejects deactivation', async () => {
    getDb().prepare(
      `INSERT INTO icloud_accounts (id, apple_id, cookies, hme_service_url)
       VALUES ('acc-fail', 'me@icloud.com', 'c', 'https://svc.test')`,
    ).run();
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id) VALUES ('stay@icloud.com', 'acc-fail', 'anon-stay')`,
    ).run();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, status: 200, headers: { get: () => null },
      text: async () => JSON.stringify({ success: false, error: { errorMessage: 'deactivation is not allowed for this alias' } }),
    })));

    const res = await app.request('/api/icloud/addresses/stay@icloud.com/retire', {
      method: 'POST', headers: jsonHeaders(),
    });

    expect(res.status).toBe(502);
    // A completed response that explicitly rejected the op proves the alias
    // still forwards, so it must not be stranded in 'retiring' — that would
    // quietly shrink the pool by one for ever.
    const row = getDb().prepare(
      `SELECT state FROM icloud_addresses WHERE hme = 'stay@icloud.com'`,
    ).get() as { state: string };
    expect(row.state).toBe('free');
  });

  it('keeps an address retiring when the deactivation result is ambiguous', async () => {
    getDb().prepare(
      `INSERT INTO icloud_accounts (id, apple_id, cookies, hme_service_url)
       VALUES ('acc-timeout', 'me@icloud.com', 'c', 'https://svc.test')`,
    ).run();
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id) VALUES ('uncertain@icloud.com', 'acc-timeout', 'anon-uncertain')`,
    ).run();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network timeout'); }));
    const output: string[] = [];
    const logSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });

    let res: Response;
    try {
      res = await app.request('/api/icloud/addresses/uncertain@icloud.com/retire', {
        method: 'POST', headers: jsonHeaders(),
      });
    } finally {
      logSpy.mockRestore();
    }

    // A timeout can land after Apple already deactivated, so returning the
    // alias to the pool would hand a dead address to the next tenant. Stay
    // fail-closed in 'retiring'.
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'network timeout' });
    expect(getDb().prepare(`SELECT state FROM icloud_addresses WHERE hme = 'uncertain@icloud.com'`).get()).toEqual({ state: 'retiring' });
    const warnings = output
      .flatMap((chunk) => chunk.trim().split('\n'))
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.level === 'warn' && entry.module === 'icloud-route');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ address: 'uncertain@icloud.com' });
    expect(warnings[0]?.operatorAction).toMatch(/inspect.*retry/i);
    expect(warnings[0]?.error).toEqual({ class: 'Error', category: 'error' });
    expect(output.join('')).not.toContain('network timeout');
  });

  it('persists one bounded operation before sending and excludes a concurrent administrator', async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    recoveryFixture('https://svc.test', 'free');
    const entered = deferred<void>();
    const pendingPost = deferred<Response>();
    const fetchSpy = vi.fn(async () => { entered.resolve(); return pendingPost.promise; });
    vi.stubGlobal('fetch', fetchSpy);
    const first = retireRecovery();
    await entered.promise;
    const operation = getDb().prepare(`SELECT state, retire_op_id, retire_started_at, retire_lease_until FROM icloud_addresses`).get() as Record<string, unknown>;
    expect(operation).toMatchObject({ state: 'retiring', retire_started_at: now, retire_lease_until: now + 120_000 });
    expect(operation.retire_op_id).toEqual(expect.any(String));
    expect((await retireRecovery()).status).toBe(409);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    pendingPost.resolve(new Response(JSON.stringify({ success: true, result: {} })));
    expect((await first).status).toBe(200);
  });

  it.each(['success', 'rejection', 'body'] as const)('rejects a late old POST %s without overwriting or logging a newer operation', async (outcome) => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    recoveryFixture('https://svc.test', 'free');
    const entered = deferred<void>();
    const oldResponse = deferred<Response>();
    const oldBody = deferred<string>();
    vi.stubGlobal('fetch', vi.fn(async () => {
      entered.resolve();
      if (outcome === 'body') return { ok: true, status: 200, headers: new Headers(), text: () => oldBody.promise };
      return oldResponse.promise;
    }));
    const first = retireRecovery();
    await entered.promise;
    clock.mockReturnValue(now + 120_001);
    // New process/request acquires and waits on a still-running LIST.
    const newerEntered = deferred<void>();
    const newList = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn(async () => { newerEntered.resolve(); return newList.promise; }));
    const newer = retireRecovery();
    await newerEntered.promise;
    const before = getDb().prepare(`SELECT * FROM icloud_addresses`).get();
    const envelope = JSON.stringify({ success: outcome !== 'rejection', result: {}, error: { errorMessage: 'old rejected' } });
    if (outcome === 'body') oldBody.resolve(envelope);
    else oldResponse.resolve(new Response(envelope));
    expect((await first).status).toBe(409);
    expect(getDb().prepare(`SELECT * FROM icloud_addresses`).get()).toEqual(before);
    expect(getDb().prepare(`SELECT COUNT(*) AS c FROM activity_log WHERE text LIKE 'Retired iCloud address%'`).get()).toEqual({ c: 0 });
    newList.resolve(recoverySnapshot(false));
    expect((await newer).status).toBe(200);
  });

  it('erases the on-disk trust token when the account is deleted', async () => {
    getDb().prepare(
      `INSERT INTO icloud_accounts (id, apple_id, auth_mode, trust_token)
       VALUES ('acc-del', 'del@icloud.com', 'srp', 'tok-xyz')`,
    ).run();
    // The token file is what the SRP flow writes; it is a 2FA-bypass credential
    // and must not survive the row it belongs to.
    const path = assertTestPath(trustTokenPath('del@icloud.com'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'tok-xyz', 'utf8');
    expect(existsSync(path)).toBe(true);

    const res = await app.request('/api/icloud/accounts/acc-del', {
      method: 'DELETE', headers: authHeaders('admin-secret'),
    });

    expect(res.status).toBe(200);
    expect(existsSync(path)).toBe(false);
  });

  it('keeps account deletion retryable when the trust token cannot be erased', async () => {
    getDb().prepare(
      `INSERT INTO icloud_accounts (id, apple_id, auth_mode, trust_token)
       VALUES ('acc-stuck-token', 'stuck@icloud.com', 'srp', 'tok-stuck')`,
    ).run();
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id)
       VALUES ('keep-stuck@icloud.com', 'acc-stuck-token', 'anon-stuck')`,
    ).run();
    const path = assertTestPath(trustTokenPath('stuck@icloud.com'));
    mkdirSync(path, { recursive: true });
    writeFileSync(`${path}/credential`, 'tok-stuck', 'utf8');

    const res = await app.request('/api/icloud/accounts/acc-stuck-token', {
      method: 'DELETE', headers: authHeaders('admin-secret'),
    });

    expect(res.status).toBe(500);
    expect((await res.json() as { error: string }).error).toContain('trust token');
    expect(existsSync(`${path}/credential`)).toBe(true);
    const account = getDb().prepare(
      `SELECT id FROM icloud_accounts WHERE id = 'acc-stuck-token'`,
    ).get();
    const address = getDb().prepare(
      `SELECT hme FROM icloud_addresses WHERE account_id = 'acc-stuck-token'`,
    ).get();
    expect(account).toBeDefined();
    expect(address).toBeDefined();
  });

  it('refuses to retire an address a live inbox still holds', async () => {
    getDb().prepare(
      `INSERT INTO icloud_accounts (id, apple_id, cookies, hme_service_url)
       VALUES ('acc-rt2', 'me@icloud.com', 'c', 'https://svc.test')`,
    ).run();
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state, assigned_inbox_id)
       VALUES ('busy@icloud.com', 'acc-rt2', 'anon-busy', 'assigned', 'ib-live')`,
    ).run();

    const res = await app.request('/api/icloud/addresses/busy@icloud.com/retire', {
      method: 'POST', headers: jsonHeaders(),
    });

    expect(res.status).toBe(409);
  });
});
