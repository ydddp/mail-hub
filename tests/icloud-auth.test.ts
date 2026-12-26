import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { assertTestPath, removeTestPath } from './helpers/test-storage.js';
import { getDb } from '../src/db.js';

const authState = vi.hoisted(() => ({
  status: 'MfaRequested' as string,
  mfaCalls: [] as string[],
  trustToken: '',
  authArgs: [] as unknown[],
  authCalls: 0,
  ctorOpts: undefined as Record<string, unknown> | undefined,
  cookieHeader: 'X-APPLE-WEBAUTH-TOKEN=srp; X-APPLE-WEBAUTH-USER=srp',
}));

// The package is `icloudjs` — the npm name `icloud.js` from the plan was
// unpublished in 2022. It ships a CommonJS build whose class hangs off
// `exports.default`, which is why the mock returns `{ default: … }`.
vi.mock('icloudjs', () => {
  class FakeService {
    accountInfo = { webservices: { premiummailsettings: { url: 'https://svc.test' } } };
    // Cookies come off the auth store's headers and the trust token off the
    // store itself; the library exposes no getCookies().
    authStore = {
      get trustToken() { return authState.trustToken; },
      getHeaders: () => ({ Cookie: authState.cookieHeader }),
    };
    status = authState.status;
    // Resolves once the cookie jar is populated. The real library fires that
    // work off unawaited, so every caller has to wait on this.
    awaitReady = Promise.resolve();
    constructor(opts: Record<string, unknown>) {
      authState.ctorOpts = opts;
    }
    async authenticate(username?: string, password?: string): Promise<void> {
      authState.authArgs = [username, password];
      authState.authCalls++;
      this.status = authState.status;
    }
    async provideMfaCode(code: string): Promise<void> {
      authState.mfaCalls.push(code);
      authState.trustToken = 'trust-abc';
      this.status = 'Trusted';
    }
  }
  return { default: FakeService };
});

const { beginSrpLogin, completeSrpLogin, trustTokenPath: rawTrustTokenPath, markAccountDeleted, deleteTrustToken, __resetDeleteTombstonesForTest } = await import('../src/providers/icloud-auth.js');
const trustTokenPath = (appleId: string) => assertTestPath(rawTrustTokenPath(appleId));
const { runRefillOnce } = await import('../src/providers/icloud-pool.js');
const { setSetting } = await import('../src/db.js');

beforeEach(() => {
  authState.status = 'MfaRequested';
  authState.mfaCalls = [];
  authState.trustToken = '';
  authState.authArgs = [];
  authState.authCalls = 0;
  authState.ctorOpts = undefined;
  __resetDeleteTombstonesForTest();
  authState.cookieHeader = 'X-APPLE-WEBAUTH-TOKEN=srp; X-APPLE-WEBAUTH-USER=srp';
  getDb().prepare(
    `INSERT INTO icloud_accounts (id, apple_id, auth_mode, password) VALUES ('acc-s', 'me@icloud.com', 'srp', 'pw')`,
  ).run();
});

describe('SRP login', () => {

  it('stores the trust token so the next login needs no code', async () => {
    const { sessionId } = await beginSrpLogin('acc-s');
    const done = await completeSrpLogin(sessionId, '123456', 'acc-s');

    expect(done.ok).toBe(true);
    expect(authState.mfaCalls).toEqual(['123456']);
    const row = getDb().prepare(
      `SELECT trust_token, cookies, status FROM icloud_accounts WHERE id = 'acc-s'`,
    ).get() as { trust_token: string; cookies: string; status: string };
    // The trust token is the whole point: without it every restart would ask
    // for a fresh 2FA code.
    expect(row.trust_token).toBe('trust-abc');
    expect(row.cookies).toContain('X-APPLE-WEBAUTH-TOKEN');
    expect(row.status).toBe('active');
  });

  it('refuses to complete a session under a different account', async () => {
    getDb().prepare(
      `INSERT INTO icloud_accounts (id, apple_id, auth_mode, password) VALUES ('acc-other', 'other@icloud.com', 'srp', 'pw')`,
    ).run();
    const { sessionId } = await beginSrpLogin('acc-s');

    // The session is bound to the account that began it; the URL must agree.
    const done = await completeSrpLogin(sessionId, '123456', 'acc-other');

    expect(done.ok).toBe(false);
    expect(done.error).toMatch(/different account/i);
    // The code was never spent against Apple.
    expect(authState.mfaCalls).toEqual([]);
  });

  it('refuses to replay an already-completed session', async () => {
    const { sessionId } = await beginSrpLogin('acc-s');
    expect((await completeSrpLogin(sessionId, '123456', 'acc-s')).ok).toBe(true);

    const replay = await completeSrpLogin(sessionId, '654321', 'acc-s');

    expect(replay.ok).toBe(false);
    expect(replay.error).toMatch(/already completed/i);
    // The replay must not overwrite the completed record either.
    const row = getDb().prepare(
      `SELECT status FROM icloud_auth_sessions WHERE id = ?`,
    ).get(sessionId) as { status: string };
    expect(row.status).toBe('completed');
  });

  it('keeps a delete tombstone past a full session lifetime for a late Apple response', async () => {
    vi.useFakeTimers();
    try {
      const { sessionId } = await beginSrpLogin('acc-s');
      deleteTrustToken('me@icloud.com');
      markAccountDeleted('me@icloud.com');

      vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      writeFileSync(trustTokenPath('me@icloud.com'), 'late-token', 'utf8');
      const done = await completeSrpLogin(sessionId, '123456', 'acc-s');

      expect(done.ok).toBe(true);
      expect(existsSync(trustTokenPath('me@icloud.com'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('always passes the Apple ID and password, so keytar is never reached', async () => {
    await beginSrpLogin('acc-s');

    // authenticate() falls back to require('keytar') the moment either is
    // missing, and that native module cannot load in a container.
    expect(authState.authArgs).toEqual(['me@icloud.com', 'pw']);
  });

  it('drops the expected keychain warning without hiding other icloudjs warnings', async () => {
    await beginSrpLogin('acc-s');
    const libraryLogger = authState.ctorOpts?.logger as ((level: number, ...args: unknown[]) => void) | undefined;
    expect(libraryLogger).toBeTypeOf('function');
    const output: string[] = [];
    const logSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });

    try {
      libraryLogger?.(2, 'Unable to save account credentials:', new Error('libsecret-1.so.0: cannot open shared object file'));
      libraryLogger?.(2, 'Authentication failed: upstream network unavailable');
      const toString = vi.fn(() => 'opaque-library-object-94');
      libraryLogger?.(3, 'opaque-library-token-93', { toString });
      expect(toString).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }

    const warnings = output
      .flatMap((chunk) => chunk.trim().split('\n'))
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.level === 'warn' && entry.module === 'icloud-auth' && entry.msg === 'icloudjs');
    // Library warnings remain visible by account and severity. Arbitrary
    // upstream text is no longer part of the logging contract.
    expect(warnings).toHaveLength(2);
    expect(warnings.map(entry => [entry.accountId, entry.libraryLevel])).toEqual([['acc-s', 2], ['acc-s', 3]]);
    expect(warnings.every(entry => !('detail' in entry))).toBe(true);
    expect(output.join('')).not.toContain('opaque-library');
  });
});

describe('what a sign-in may write to account health', () => {
  it('cures a degraded account, because a fresh session is exactly the cure', async () => {
    authState.status = 'Trusted';
    getDb().prepare(
      `UPDATE icloud_accounts SET status = 'degraded', last_error = 'cookie expired' WHERE id = 'acc-s'`,
    ).run();

    await beginSrpLogin('acc-s');

    const row = getDb().prepare(
      `SELECT status, last_error FROM icloud_accounts WHERE id = 'acc-s'`,
    ).get() as { status: string; last_error: string | null };
    expect(row.status).toBe('active');
    expect(row.last_error).toBeNull();
  });
});
