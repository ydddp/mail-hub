import { describe, it, expect } from 'vitest';
import { getDb } from '../src/db.js';
import { IcloudProvider, inCooldown, setCooldown, clearCooldown, reconcileAccount, reapOrphanedAddresses } from '../src/providers/icloud.js';
import { MAILHUB_HME_LABEL } from '../src/providers/icloud-client.js';

function seed(id = 'acc-1'): void {
  getDb().prepare(`INSERT INTO icloud_accounts (id, apple_id) VALUES (?, 'me@icloud.com')`).run(id);
}

describe('refill cooldown', () => {

  it('holds an account off for the requested window', () => {
    seed();
    setCooldown('acc-1', 45 * 60 * 1000, 'Rate limited by Apple');
    expect(inCooldown('acc-1')).toBe(true);

    const row = getDb().prepare(
      `SELECT pool_cooldown_until, last_error FROM icloud_accounts WHERE id = 'acc-1'`,
    ).get() as { pool_cooldown_until: string; last_error: string };
    expect(row.pool_cooldown_until).toBeTruthy();
    // Apple's failure taxonomy is unknown, so the raw text is what we keep.
    expect(row.last_error).toBe('Rate limited by Apple');
  });
});

function fakeClient(entries: Array<{ hme: string; anonymousId: string; label: string }>) {
  return {
    listWithForwarding: async () => ({
      hmeEmails: entries.map((e) => ({ ...e, note: '', isActive: true })),
      selectedForwardTo: 'owner@example.com',
      forwardToEmails: [],
    }),
  } as never;
}

describe('pool reconciliation', () => {
  it('adopts a marked address that never made it into the database', async () => {
    seed('acc-r1');
    // reserve succeeding and the insert failing leaves an address that
    // permanently consumes one of the 750 slots while being invisible locally.
    const result = await reconcileAccount('acc-r1', fakeClient([
      { hme: 'lost@icloud.com', anonymousId: 'anon-lost', label: MAILHUB_HME_LABEL },
    ]));

    expect(result.adopted).toEqual(['lost@icloud.com']);
    const row = getDb().prepare(
      `SELECT state, upstream_active, upstream_checked_at FROM icloud_addresses WHERE hme = 'lost@icloud.com'`,
    ).get() as { state: string; upstream_active: number; upstream_checked_at: string };
    expect(row.state).toBe('free');
    expect(row.upstream_active).toBe(1);
    expect(row.upstream_checked_at).toBeTruthy();
  });

  it('refuses an unmarked address and reports it instead', async () => {
    seed('acc-r2');
    // /v2/hme/list returns every alias on the Apple ID, including ones the
    // owner made by hand for private use. Adopting one would hand their mail
    // — password resets included — to an unrelated tenant.
    const result = await reconcileAccount('acc-r2', fakeClient([
      { hme: 'personal@icloud.com', anonymousId: 'anon-personal', label: 'my bank' },
    ]));

    expect(result.adopted).toEqual([]);
    expect(result.unowned).toEqual(['personal@icloud.com']);
    const row = getDb().prepare(
      `SELECT COUNT(*) AS c FROM icloud_addresses WHERE hme = 'personal@icloud.com'`,
    ).get() as { c: number };
    expect(row.c).toBe(0);
  });

  it('does not duplicate an address already known locally', async () => {
    seed('acc-r3');
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state) VALUES ('known@icloud.com', 'acc-r3', 'anon-known', 'assigned')`,
    ).run();

    const result = await reconcileAccount('acc-r3', fakeClient([
      { hme: 'known@icloud.com', anonymousId: 'anon-known', label: MAILHUB_HME_LABEL },
    ]));

    expect(result.adopted).toEqual([]);
    // Re-adopting would reset a live assignment back to free and hand the
    // address to a second inbox.
    const row = getDb().prepare(
      `SELECT state FROM icloud_addresses WHERE hme = 'known@icloud.com'`,
    ).get() as { state: string };
    expect(row.state).toBe('assigned');
  });
});

describe('orphan reaping', () => {
  it.each([null, 1, 0])('releases an old orphan using upstream marker %s while sparing live/fresh ownership', active => {
    seed();
    const db = getDb();
    db.prepare(`INSERT INTO inboxes (id, provider, address, auth_data, api_base, expires_at)
      VALUES ('live', 'icloud', 'live@icloud.com', '{}', '', datetime('now', '+1 day'))`).run();
    const insert = db.prepare(`INSERT INTO icloud_addresses
      (hme, account_id, anonymous_id, state, assigned_inbox_id, assigned_at, upstream_active)
      VALUES (?, 'acc-1', ?, ?, ?, ?, ?)`);
    for (const [id, state, owner, time] of [
      ['old', 'assigned', 'gone', '2000-01-01'], ['legacy', 'assigned', 'gone', null],
      ['live', 'assigned', 'live', '2000-01-01'], ['fresh', 'assigned', 'pending', new Date().toISOString()],
      ['retired', 'retired', 'gone', null], ['retiring', 'retiring', 'gone', null],
    ]) insert.run(`${id}@icloud.com`, id, state, owner, time, active);
    expect(reapOrphanedAddresses()).toBe(2);
    const released = { state: active === 0 ? 'retired' : 'free', assigned_inbox_id: null, assigned_at: null };
    for (const id of ['old', 'legacy']) expect(db.prepare(`SELECT state, assigned_inbox_id, assigned_at
      FROM icloud_addresses WHERE anonymous_id = ?`).get(id)).toEqual(released);
    expect(db.prepare(`SELECT state, assigned_inbox_id FROM icloud_addresses WHERE anonymous_id = 'live'`).get())
      .toEqual({ state: 'assigned', assigned_inbox_id: 'live' });
    expect(db.prepare(`SELECT state FROM icloud_addresses WHERE anonymous_id = 'fresh'`).get()).toEqual({ state: 'assigned' });
  });
  it('returns an address whose inbox no longer exists', () => {
    seed('acc-o1');
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state, assigned_inbox_id)
       VALUES ('orphan@icloud.com', 'acc-o1', 'anon-o', 'assigned', 'gone-forever')`,
    ).run();

    // A crash between claiming an address and persisting the inbox would
    // otherwise strand it as assigned for good, draining the pool one
    // interrupted request at a time.
    expect(reapOrphanedAddresses()).toBe(1);
    const row = getDb().prepare(
      `SELECT state, assigned_inbox_id FROM icloud_addresses WHERE hme = 'orphan@icloud.com'`,
    ).get() as { state: string; assigned_inbox_id: string | null };
    expect(row.state).toBe('free');
    expect(row.assigned_inbox_id).toBeNull();
  });

  it('leaves an address whose inbox is alive', () => {
    seed('acc-o2');
    getDb().prepare(
      `INSERT INTO inboxes (id, provider, address, auth_data, api_base, expires_at)
       VALUES ('live-inbox', 'icloud', 'held@icloud.com', '{}', '', datetime('now', '+1 day'))`,
    ).run();
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state, assigned_inbox_id)
       VALUES ('held@icloud.com', 'acc-o2', 'anon-h', 'assigned', 'live-inbox')`,
    ).run();

    expect(reapOrphanedAddresses()).toBe(0);
  });

  it('spares an address claimed moments ago whose inbox row is still coming', () => {
    seed('acc-fresh');
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state, assigned_inbox_id, assigned_at)
       VALUES ('fresh@icloud.com', 'acc-fresh', 'anon-f', 'assigned', 'being-written', datetime('now'))`,
    ).run();

    // The dispatcher claims first and writes the inbox row moments later.
    // Reaping inside that window returns a just-claimed address to the pool
    // and two live inboxes end up reading one alias.
    expect(reapOrphanedAddresses()).toBe(0);
    const row = getDb().prepare(
      `SELECT state FROM icloud_addresses WHERE hme = 'fresh@icloud.com'`,
    ).get() as { state: string };
    expect(row.state).toBe('assigned');
  });

  it('still reaps an orphan once it is old enough to be real', () => {
    seed('acc-stale');
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state, assigned_inbox_id, assigned_at)
       VALUES ('stale@icloud.com', 'acc-stale', 'anon-s', 'assigned', 'gone-forever', datetime('now', '-20 minutes'))`,
    ).run();

    expect(reapOrphanedAddresses()).toBe(1);
  });

  it('never touches a retired address', () => {
    seed('acc-o3');
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state, assigned_inbox_id)
       VALUES ('burned@icloud.com', 'acc-o3', 'anon-b', 'retired', 'gone')`,
    ).run();

    // Retired means the address was burned and deactivated at Apple. Recycling
    // it would hand a tenant an alias that no longer receives.
    expect(reapOrphanedAddresses()).toBe(0);
  });
});

describe('reconciliation and deactivated aliases', () => {
  function snapshot(hmeEmails: unknown, flags = {}) {
    return { listWithForwarding: async () => ({ hmeEmails, ...flags }) } as never;
  }
  const known = { hme: 'known@icloud.com', anonymousId: 'known', label: MAILHUB_HME_LABEL, note: '', isActive: false };
  const adopted = { ...known, hme: 'adopted@icloud.com', anonymousId: 'adopted', isActive: true };

  it.each([
    { entries: undefined }, { entries: null }, { entries: [known, adopted, null] },
    { entries: [known, adopted, { ...adopted, anonymousId: 'late', hme: 'late@icloud.com', isActive: 'false' }] },
    { entries: [known, adopted], partial: true }, { entries: [known, adopted], nextPageToken: 'next' },
    { entries: [known, adopted, { ...known, isActive: true }] },
    { entries: [known, adopted, { ...adopted, anonymousId: 'conflict' }] },
  ])('rejects invalid whole snapshots before any writes: %j', async ({ entries, ...flags }) => {
    seed();
    const db = getDb();
    db.prepare(`INSERT INTO icloud_addresses (hme, account_id, anonymous_id, upstream_active, upstream_checked_at)
      VALUES ('known@icloud.com', 'acc-1', 'known', 0, 'previous')`).run();
    const before = db.prepare(`SELECT * FROM icloud_addresses`).all();
    await expect(reconcileAccount('acc-1', snapshot(entries, flags))).rejects.toThrow();
    expect(db.prepare(`SELECT * FROM icloud_addresses`).all()).toEqual(before);
  });

  it.each(['claim', 'release'])('uses the current state after a delayed list and concurrent %s', async action => {
    seed();
    const db = getDb();
    db.prepare(`INSERT INTO icloud_addresses (hme, account_id, anonymous_id) VALUES ('known@icloud.com', 'acc-1', 'known')`).run();
    const provider = new IcloudProvider();
    const inbox = action === 'release' ? await provider.createInbox({ inboxId: 'owner' }) : undefined;
    let resolve!: (value: { hmeEmails: unknown[] }) => void;
    const reconcile = reconcileAccount('acc-1', { listWithForwarding: () => new Promise(done => { resolve = done; }) } as never);
    if (inbox) await provider.releaseInbox(inbox, 'owner');
    else await provider.createInbox({ inboxId: 'new-owner' });
    resolve({ hmeEmails: [known] });
    await reconcile;
    expect(db.prepare(`SELECT state, assigned_inbox_id, upstream_active FROM icloud_addresses`).get())
      .toEqual({ state: inbox ? 'retired' : 'assigned', assigned_inbox_id: inbox ? null : 'new-owner', upstream_active: 0 });
  });

  it('takes a deactivated alias back as retired, not as a usable address', async () => {
    seed('acc-inactive');

    // A deactivated alias silently drops everything sent to it. Adopting one
    // into the free pool hands a tenant an address that can never receive, and
    // they sit waiting for a code that will not come.
    const result = await reconcileAccount('acc-inactive', {
      listWithForwarding: async () => ({
        hmeEmails: [{ hme: 'dead@icloud.com', anonymousId: 'anon-dead', label: MAILHUB_HME_LABEL, note: '', isActive: false }],
        selectedForwardTo: 'owner@example.com',
        forwardToEmails: [],
      }),
    } as never);

    expect(result.adopted).toEqual([]);
    const row = getDb().prepare(
      `SELECT state, upstream_active FROM icloud_addresses WHERE hme = 'dead@icloud.com'`,
    ).get() as { state: string; upstream_active: number };
    expect(row.state).toBe('retired');
    expect(row.upstream_active).toBe(0);
  });

  it('does not split one Apple slot into two local addresses', async () => {
    seed('acc-dup');
    getDb().prepare(
      `INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state, assigned_inbox_id, assigned_at, use_count)
       VALUES ('old-name@icloud.com', 'acc-dup', 'anon-same', 'assigned', 'rename-owner', '2026-01-01', 3)`,
    ).run();

    // anonymousId is Apple's identity for the alias; hme is only our primary
    // key. Matching on the primary key alone would insert this as a brand-new
    // free address, so one Apple slot would show up as two local ones.
    const result = await reconcileAccount('acc-dup', {
      listWithForwarding: async () => ({
        hmeEmails: [{ hme: 'new-name@icloud.com', anonymousId: 'anon-same', label: MAILHUB_HME_LABEL, note: '', isActive: false }],
        selectedForwardTo: 'owner@example.com',
        forwardToEmails: [],
      }),
    } as never);

    expect(result.adopted).toEqual([]);
    const count = getDb().prepare(
      `SELECT COUNT(*) AS c FROM icloud_addresses WHERE account_id = 'acc-dup'`,
    ).get() as { c: number };
    expect(count.c).toBe(1);
    expect(getDb().prepare(`SELECT hme, state, assigned_inbox_id, assigned_at, use_count, upstream_active
      FROM icloud_addresses WHERE anonymous_id = 'anon-same'`).get()).toEqual({
      hme: 'old-name@icloud.com', state: 'assigned', assigned_inbox_id: 'rename-owner', assigned_at: '2026-01-01', use_count: 3, upstream_active: 0,
    });
  });
});
