import { describe, it, expect } from 'vitest';
import { getDb, initDb } from '../src/db.js';

describe('iCloud schema', () => {

  it('adds unknown upstream markers to legacy assignments without changing ownership on repeated startup', () => {
    const db = getDb();
    const columns = db.pragma('table_info(icloud_addresses)') as { name: string }[];
    for (const name of ['upstream_active', 'upstream_checked_at', 'retire_op_id', 'retire_started_at', 'retire_lease_until']) {
      if (columns.some(column => column.name === name)) db.exec(`ALTER TABLE icloud_addresses DROP COLUMN ${name}`);
    }
    db.prepare(`INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state, assigned_inbox_id, assigned_at, use_count)
      VALUES ('legacy@icloud.com', 'legacy-account', 'legacy-id', 'assigned', 'legacy-inbox', '2026-10-01 00:00:00', 7)`).run();
    db.prepare(`INSERT INTO icloud_addresses (hme, account_id, anonymous_id, state)
      VALUES ('legacy-retiring@icloud.com', 'legacy-account', 'legacy-retiring', 'retiring')`).run();
    db.close();
    initDb().close();
    initDb();

    expect(getDb().prepare(`SELECT state, assigned_inbox_id, assigned_at, use_count, upstream_active, upstream_checked_at
      FROM icloud_addresses WHERE hme = 'legacy@icloud.com'`).get()).toEqual({
      state: 'assigned', assigned_inbox_id: 'legacy-inbox', assigned_at: '2026-10-01 00:00:00', use_count: 7,
      upstream_active: null, upstream_checked_at: null,
    });
    expect(getDb().prepare(`SELECT state, upstream_active, upstream_checked_at FROM icloud_addresses
      WHERE hme = 'legacy-retiring@icloud.com'`).get()).toEqual({ state: 'retiring', upstream_active: null, upstream_checked_at: null });
    expect(getDb().prepare(`SELECT retire_op_id, retire_started_at, retire_lease_until FROM icloud_addresses
      WHERE hme = 'legacy-retiring@icloud.com'`).get()).toEqual({ retire_op_id: null, retire_started_at: null, retire_lease_until: null });
  });
});
