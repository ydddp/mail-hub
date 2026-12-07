import { utcFields } from '../time.js';
import { createHash } from 'crypto';
import { Hono } from 'hono';
import { allRows, getDb, getRow, getSetting, logActivity } from '../db.js';
import { requireAdmin, type AdminEnv } from './admin.js';
import { importDelimited } from '../import-utils.js';
import { fetchWithTimeout, isNonBlankStringArray, todayDateString } from '../utils.js';
import { createLogger } from '../logger.js';
import { startBatchJob, runSynchronousBatch } from '../batch-jobs.js';
import { isDomainScopeError } from '../providers/yyds.js';

export const yydsRoutes = new Hono<AdminEnv>();
const log = createLogger('yyds-route');

yydsRoutes.use('/yyds/*', requireAdmin);

yydsRoutes.post('/yyds/import', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const raw: string = body.accounts || '';
  if (!raw.trim()) return c.json({ error: 'Missing required field: accounts' }, 400);

  const result = importDelimited(raw, 'yyds_accounts', ['api_key', 'name'], (parts) => {
    const apiKey = parts[0].trim();
    const name = (parts[1] || '').trim();
    if (!apiKey) return { skip: true, reason: `Empty line: ${parts[0]?.slice(0, 40)}` };
    return { values: [apiKey, name] };
  });
  if (result.imported > 0) logActivity('blue', `Imported ${result.imported} YYDS Mail keys`);
  return c.json({ ...result, errors: result.errors.slice(0, 20) });
});

yydsRoutes.get('/yyds/accounts', (c) => {
  const db = getDb();
  const accounts = db.prepare(
    `SELECT api_key, name, status, supports_wildcard, inbox_count, CASE WHEN daily_reset_at LIKE ? THEN daily_calls ELSE 0 END AS daily_calls, last_used_at, created_at
     FROM yyds_accounts ORDER BY created_at DESC`
  ).all(`${todayDateString()}%`);

  return c.json({ accounts: accounts.map((row) => utcFields(row, 'created_at', 'last_used_at')) });
});

yydsRoutes.delete('/yyds/accounts', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!isNonBlankStringArray(body.keys) || body.keys.length === 0) {
    return c.json({ error: 'keys must be a non-empty array of strings' }, 400);
  }
  const keys = body.keys;

  const db = getDb();
  const stmt = db.prepare(`DELETE FROM yyds_accounts WHERE api_key = ?`);
  let deleted = 0;
  db.transaction(() => {
    for (const key of keys) {
      deleted += stmt.run(key).changes;
    }
  })();
  if (deleted > 0) logActivity('amber', `Deleted ${deleted} YYDS Mail keys`);
  return c.json({ deleted, requested: keys.length });
});

yydsRoutes.post('/yyds/check', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const db = getDb();
  const concurrency = Math.max(1, parseInt(getSetting('batch_concurrency', '5'), 10) || 5);

  const requestedKeys: unknown = body.keys === undefined ? [] : body.keys;
  if (!isNonBlankStringArray(requestedKeys)) {
    return c.json({ error: 'keys must be an array of non-blank strings' }, 400);
  }
  let sql = `SELECT api_key FROM yyds_accounts`;
  if (requestedKeys.length) {
    const placeholders = requestedKeys.map(() => '?').join(',');
    sql += ` WHERE api_key IN (${placeholders})`;
  }

  const rows = allRows<{ api_key: string }>(db, sql, ...requestedKeys);

  const processKey = async (row: (typeof rows)[number]) => {
    try {
      const res = await fetchWithTimeout('https://maliapi.215.im/v1/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': row.api_key },
        body: JSON.stringify({ localPart: '_probe', domain: '_check.invalid' }),
      });
      if (res.status === 429 || res.status >= 500) {
        return { key: row.api_key, valid: null };
      }
      // The probe names a domain no key owns, so a scope-limited key answers
      // 403 for the domain, not for the key — and that answer only comes after
      // the key authenticated. Reading it as "invalid" retires every
      // own-domain key the first time an operator runs a batch check.
      const valid = res.status === 403
        ? isDomainScopeError(await res.text().catch(() => ''))
        : res.status !== 401;
      db.prepare(`UPDATE yyds_accounts SET status = ? WHERE api_key = ?`).run(valid ? 'active' : 'invalid', row.api_key);
      return { key: row.api_key, valid };
    } catch (error) {
      // Network failure says nothing about the key — leave stored status untouched.
      log.warn('YYDS key check request failed', {
        provider: 'yyds', operation: 'check',
        fingerprint: createHash('sha256').update(row.api_key).digest('hex').slice(0, 12),
        error,
      });
      return { key: row.api_key, valid: null };
    }
  };
  if (body.background === true) {
    c.header('Cache-Control', 'no-store');
    return c.json({ job: startBatchJob('yyds-check', requestedKeys, rows, concurrency, processKey) }, 202);
  }
  const { results } = await runSynchronousBatch('yyds-check', requestedKeys, rows, concurrency, processKey);

  const validCount = results.filter((r) => r.valid === true).length;
  const invalidCount = results.filter((r) => r.valid === false).length;
  const unknownCount = results.filter((r) => r.valid === null).length;
  logActivity('blue', `Batch checked YYDS keys: ${validCount} valid / ${invalidCount} invalid${unknownCount ? ` / ${unknownCount} unknown` : ''}`);

  return c.json({
    checked: results.length,
    valid: validCount,
    invalid: invalidCount,
    unknown: unknownCount,
    results,
  });
});

yydsRoutes.get('/yyds/stats', (c) => {
  const db = getDb();
  const row = getRow<{
    total: number; active: number | null; invalid: number | null; disabled: number | null; total_inboxes: number | null;
  }>(db, `
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active,
      SUM(CASE WHEN status = 'invalid' THEN 1 ELSE 0 END) as invalid,
      SUM(CASE WHEN status = 'disabled' THEN 1 ELSE 0 END) as disabled,
      SUM(inbox_count) as total_inboxes
    FROM yyds_accounts
  `) ?? { total: 0, active: 0, invalid: 0, disabled: 0, total_inboxes: 0 };
  const daily = getRow<{ daily_used: number | null }>(
    db,
    `SELECT SUM(CASE WHEN daily_reset_at LIKE ? THEN daily_calls ELSE 0 END) AS daily_used FROM yyds_accounts WHERE status = 'active'`,
    `${todayDateString()}%`,
  ) ?? { daily_used: 0 };
  const active = row.active || 0;
  return c.json({
    total: row.total || 0,
    active,
    invalid: row.invalid || 0,
    disabled: row.disabled || 0,
    totalInboxes: row.total_inboxes || 0,
    dailyUsed: daily.daily_used || 0,
    dailyQuota: active * 20000,
  });
});

yydsRoutes.patch('/yyds/accounts/status', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!isNonBlankStringArray(body.keys) || body.keys.length === 0) {
    return c.json({ error: 'keys must be a non-empty array of strings' }, 400);
  }
  const keys = new Set(body.keys);
  const enabled: boolean = body.enabled ?? true;

  const db = getDb();
  const stmt = db.prepare(`UPDATE yyds_accounts SET status = ? WHERE api_key = ?`);
  const status = enabled ? 'active' : 'disabled';
  const updated = db.transaction(() => {
    let count = 0;
    for (const key of keys) {
      count += stmt.run(status, key).changes;
    }
    return count;
  })();
  logActivity('blue', `${enabled ? 'Enabled' : 'Disabled'} ${updated} YYDS keys`);
  return c.json({ updated, enabled });
});

yydsRoutes.patch('/yyds/accounts/wildcard', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!isNonBlankStringArray(body.keys) || body.keys.length === 0) {
    return c.json({ error: 'keys must be a non-empty array of strings' }, 400);
  }
  const keys = new Set(body.keys);
  const wildcard: boolean = body.wildcard ?? false;

  const db = getDb();
  const stmt = db.prepare(`UPDATE yyds_accounts SET supports_wildcard = ? WHERE api_key = ?`);
  const flag = wildcard ? 1 : 0;
  const updated = db.transaction(() => {
    let count = 0;
    for (const key of keys) {
      count += stmt.run(flag, key).changes;
    }
    return count;
  })();
  return c.json({ updated, wildcard });
});
