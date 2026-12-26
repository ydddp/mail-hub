import { describe, expect, it, afterEach, vi } from 'vitest';
import { dispatch } from '../src/dispatcher.js';
import { getDb, getRow } from '../src/db.js';
import { registry } from '../src/providers/registry.js';
import { FakeProvider } from './helpers/fake-provider.js';
import { rateLimiter } from '../src/rate-limiter.js';
import { NoAssetCreatedError, TemplateCreationRecoveryError, UpstreamHttpError } from '../src/errors.js';
import type { InboxData, ProviderDomainMode } from '../src/providers/base.js';
import { ImapProvider } from '../src/providers/imap.js';
import * as usernames from '../src/username-generator.js';
import { TemplateProvider } from '../src/providers/template-provider.js';
import { BUILTIN_TEMPLATES } from '../src/providers/builtin-templates.js';
import { OutlookProvider } from '../src/providers/outlook.js';
import { IcloudProvider } from '../src/providers/icloud.js';
import { YydsProvider } from '../src/providers/yyds.js';

class SlowFakeProvider extends FakeProvider {
  constructor(opts: ConstructorParameters<typeof FakeProvider>[0] & { delayMs: number }) {
    super(opts);
    this.delayMs = opts.delayMs;
  }

  private readonly delayMs: number;

  override async createInbox(opts?: { domain?: string; username?: string }): Promise<InboxData> {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return super.createInbox(opts);
  }
}

class DomainlessFakeProvider extends FakeProvider {
  getDomainsCount = 0;

  override getDomainMode(): ProviderDomainMode {
    return 'from_create';
  }

  override async getDomains(): Promise<string[]> {
    this.getDomainsCount++;
    throw new Error('getDomains should not be called for from_create providers');
  }
}

class RateLimitedFakeProvider extends FakeProvider {
  constructor(opts: ConstructorParameters<typeof FakeProvider>[0] & { retryAfter?: string }) {
    super(opts);
    this.retryAfter = opts.retryAfter;
  }

  private readonly retryAfter?: string;

  override async createInbox(): Promise<InboxData> {
    this.createCount++;
    throw new UpstreamHttpError(`[${this.meta.name}] Create failed: 429`, 429, this.retryAfter);
  }
}

class TransientFailingFakeProvider extends FakeProvider {
  override async createInbox(): Promise<InboxData> {
    this.createCount++;
    throw new UpstreamHttpError(`[${this.meta.name}] Create failed: 503`, 503);
  }
}

class LocalFailingFakeProvider extends FakeProvider {
  override async createInbox(): Promise<InboxData> {
    this.createCount++;
    // This fake fails before allocating anything, so it can provide proof.
    throw new NoAssetCreatedError('pool exhausted');
  }
}

describe('dispatcher provider selection', () => {

  it('does not dispatch to disabled explicit providers', async () => {
    const provider = new FakeProvider();
    registry.register(provider);
    getDb().prepare(`UPDATE provider_config SET enabled = 0 WHERE provider = ?`).run('fake');

    await expect(dispatch({ provider: 'fake' })).rejects.toThrow(/disabled/);
    expect(provider.createCount).toBe(0);

    registry.unregister('fake');
  });

  it('does not fall back to a disabled provider when the leader is rate-limited', async () => {
    const mailtm = new FakeProvider({ name: 'mailtm', displayName: 'Mail.tm' });
    const mailgw = new FakeProvider({ name: 'mailgw', displayName: 'Mail.gw' });
    registry.register(mailtm);
    registry.register(mailgw);
    const db = getDb();
    db.prepare(`UPDATE provider_config SET enabled = 0`).run();
    db.prepare(`UPDATE provider_config SET enabled = 1 WHERE provider = 'mailtm'`).run();
    rateLimiter.reserveCreate('mailtm');

    await expect(dispatch({})).rejects.toThrow(/rate-limited|exhausted/i);
    expect(mailgw.createCount).toBe(0);

    registry.unregister('mailtm');
    registry.unregister('mailgw');
  });

  it('applies service block rules to explicit providers', async () => {
    const provider = new FakeProvider();
    registry.register(provider);
    getDb().prepare(
      `INSERT INTO blocks (service, domain, provider) VALUES (?, ?, ?)`,
    ).run('svc', 'example.test', 'fake');

    await expect(dispatch({ provider: 'fake', for: 'svc', domain: 'example.test' }))
      .rejects.toThrow(/blocked/);
    expect(provider.createCount).toBe(0);

    registry.unregister('fake');
  });

  it('applies lowercase block rules to mixed-case IMAP domains during automatic dispatch', async () => {
    const db = getDb();
    db.prepare(`UPDATE provider_config SET enabled = 0`).run();
    db.prepare(`UPDATE provider_config SET enabled = 1, auto_dispatch = 1 WHERE provider = 'imap'`).run();
    db.prepare(
      `INSERT INTO imap_accounts (id, host, port, user, password, domain)
       VALUES ('case-block', 'imap.case.test', 993, 'user', 'password', 'Case.Test')`,
    ).run();
    db.prepare(
      `INSERT INTO blocks (service, domain, provider) VALUES (?, ?, ?)`,
    ).run('case-target.test', 'case.test', 'imap');

    await expect(dispatch({ for: 'case-target.test' })).rejects.toThrow(/exhausted|blocked|unblocked/i);
    expect(db.prepare(`SELECT COUNT(*) AS count FROM inboxes`).get()).toEqual({ count: 0 });
  });

  it('falls back and cools down a provider that returns upstream 429', async () => {
    const primary = new RateLimitedFakeProvider({
      name: 'primary-429',
      displayName: 'Primary 429',
      trustLevel: 5,
      retryAfter: '120',
      rateLimit: { createPerMinute: 10, pollPerMinute: 2 },
    });
    const fallback = new FakeProvider({
      name: 'fallback-429',
      displayName: 'Fallback 429',
      trustLevel: 1,
      rateLimit: { createPerMinute: 10, pollPerMinute: 2 },
    });
    const db = getDb();
    db.prepare(`UPDATE provider_config SET enabled = 0`).run();
    registry.register(primary);
    registry.register(fallback);

    await expect(dispatch({})).resolves.toMatchObject({ provider: 'fallback-429' });
    const status = rateLimiter.getCreateStatus('primary-429');

    expect(primary.createCount).toBe(1);
    expect(fallback.createCount).toBe(1);
    expect(status.available).toBe(false);
    expect(status.cooldownReason).toBe('rate-limit');
    expect(status.nextAvailableAt).not.toBeNull();
    expect(Date.parse(status.nextAvailableAt!) - Date.now()).toBeGreaterThan(100_000);

    registry.unregister('primary-429');
    registry.unregister('fallback-429');
  });

  it('does not fall back when an explicit provider returns upstream 429', async () => {
    const primary = new RateLimitedFakeProvider({
      name: 'explicit-429',
      displayName: 'Explicit 429',
      rateLimit: { createPerMinute: 10, pollPerMinute: 2 },
    });
    const fallback = new FakeProvider({
      name: 'explicit-fallback',
      displayName: 'Explicit Fallback',
      rateLimit: { createPerMinute: 10, pollPerMinute: 2 },
    });
    registry.register(primary);
    registry.register(fallback);

    await expect(dispatch({ provider: 'explicit-429' })).rejects.toMatchObject({ status: 429 });
    expect(primary.createCount).toBe(1);
    expect(fallback.createCount).toBe(0);

    registry.unregister('explicit-429');
    registry.unregister('explicit-fallback');
  });

  it('falls back and briefly cools down a provider that returns upstream 5xx', async () => {
    const primary = new TransientFailingFakeProvider({
      name: 'primary-503',
      displayName: 'Primary 503',
      trustLevel: 5,
      rateLimit: { createPerMinute: 10, pollPerMinute: 2 },
    });
    const fallback = new FakeProvider({
      name: 'fallback-503',
      displayName: 'Fallback 503',
      trustLevel: 1,
      rateLimit: { createPerMinute: 10, pollPerMinute: 2 },
    });
    const db = getDb();
    db.prepare(`UPDATE provider_config SET enabled = 0`).run();
    registry.register(primary);
    registry.register(fallback);

    await expect(dispatch({})).resolves.toMatchObject({ provider: 'fallback-503' });
    const status = rateLimiter.getCreateStatus('primary-503');

    expect(primary.createCount).toBe(1);
    expect(fallback.createCount).toBe(1);
    expect(status.available).toBe(false);
    expect(status.cooldownReason).toBe('transient-error');
    expect(status.nextAvailableAt).not.toBeNull();
    expect(Date.parse(status.nextAvailableAt!) - Date.now()).toBeGreaterThan(20_000);
    expect(Date.parse(status.nextAvailableAt!) - Date.now()).toBeLessThanOrEqual(30_000);

    registry.unregister('primary-503');
    registry.unregister('fallback-503');
  });
});

describe('inbox expiry', () => {

  it('stores provider expiry, tightens it with a requested duration, and defaults to 24h', async () => {
    const withExpiry = new FakeProvider({
      name: 'exp-provider',
      displayName: 'With Expiry',
      rateLimit: { createPerMinute: 0, pollPerMinute: 2 },
    });
    const withoutExpiry = new FakeProvider({
      name: 'noexp-provider',
      displayName: 'No Expiry',
      expiresAt: null,
      rateLimit: { createPerMinute: 0, pollPerMinute: 2 },
    });
    registry.register(withExpiry);
    registry.register(withoutExpiry);
    const db = getDb();

    const upstream = await dispatch({ provider: 'exp-provider' });
    expect(upstream.expiresAt).toBe('2099-01-01T00:00:00.000Z');

    const tightened = await dispatch({ provider: 'exp-provider', duration: 600 });
    const tightenedMs = Date.parse(tightened.expiresAt);
    expect(tightenedMs).toBeGreaterThan(Date.now() + 500_000);
    expect(tightenedMs).toBeLessThan(Date.now() + 700_000);

    const defaulted = await dispatch({ provider: 'noexp-provider' });
    const defaultedMs = Date.parse(defaulted.expiresAt);
    expect(defaultedMs).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(defaultedMs).toBeLessThan(Date.now() + 25 * 3_600_000);

    const row = getRow<{ expires_at: string | null }>(db, `SELECT expires_at FROM inboxes WHERE id = ?`, defaulted.id);
    expect(row?.expires_at).toBe(defaulted.expiresAt);

    registry.unregister('exp-provider');
    registry.unregister('noexp-provider');
  });
});

describe('IMAP dispatch address claims', () => {
  afterEach(() => vi.restoreAllMocks());

  function setup(): ImapProvider {
    const provider = new ImapProvider();
    registry.register(provider);
    getDb().prepare(`INSERT INTO imap_accounts (id, host, port, user, password, domain) VALUES ('claim', 'imap.test', 993, 'u', 'p', ' Example.COM ')`).run();
    return provider;
  }

  it('lets only one concurrent specified claim win and refunds the conflict reservation', async () => {
    setup();
    const results = await Promise.allSettled([
      dispatch({ provider: 'imap', username: ' Alice ', for: 'claim.test' }),
      dispatch({ provider: 'imap', username: 'ALICE', for: 'claim.test' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    expect(getDb().prepare(`SELECT address FROM inboxes`).all()).toEqual([{ address: 'alice@example.com' }]);
    expect(rateLimiter.getCreateStatus('imap').currentCount).toBe(1);
    expect(getDb().prepare(`SELECT inbox_count FROM service_stats WHERE name = 'claim.test'`).get()).toEqual({ inbox_count: 1 });
  });

  it('keeps an automatic specified conflict instead of falling through to another provider or domain', async () => {
    setup();
    const fallback = new FakeProvider({ name: 'fallback-claim', trustLevel: 1, domains: ['other.test'] });
    registry.register(fallback);
    getDb().exec(`UPDATE provider_config SET enabled = 0 WHERE provider NOT IN ('imap', 'fallback-claim')`);
    getDb().prepare(`INSERT INTO inboxes (id, provider, address, auth_data) VALUES ('held', 'imap', 'alice@example.com', '{}')`).run();
    await expect(dispatch({ username: 'ALICE' })).rejects.toMatchObject({ status: 409 });
    expect(fallback.createCount).toBe(0);
    expect(getDb().prepare(`SELECT COUNT(*) AS count FROM inboxes`).get()).toEqual({ count: 1 });
    registry.unregister('fallback-claim');
  });
});
