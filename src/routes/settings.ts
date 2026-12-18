import { toUtcIso } from '../time.js';
import { Hono } from 'hono';
import { existsSync, statSync } from 'fs';
import { allRows, DEFAULT_SETTINGS, backupDb, deleteBackup, getDb, getSetting, listBackups, setSetting, VerificationBusy, verifyBackup } from '../db.js';
import { config } from '../config.js';
import { errorMessage } from '../errors.js';
import { requireAdmin, type AdminEnv } from './admin.js';
import { checkForUpdates } from '../update-check.js';
import { APP_VERSION } from '../version.js';
import { rescheduleBackup } from '../backup-scheduler.js';
import { rescheduleIcloudPool } from '../providers/icloud-pool.js';

const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof typeof DEFAULT_SETTINGS)[];

function normalizeSettingValue(key: keyof typeof DEFAULT_SETTINGS, value: unknown): string {
  if (key === 'backup_enabled' || key === 'icloud_pool_enabled') {
    if (value === '0' || value === 0 || value === false) return '0';
    if (value === '1' || value === 1 || value === true) return '1';
    throw new Error(`Invalid value for setting '${key}'`);
  }
  if (key === 'proxy_url' && typeof value === 'string') return value.trim();
  if (key === 'proxy_url') throw new Error('Invalid proxy_url');
  const raw = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^-?\d+$/.test(raw)) throw new Error(`Invalid value for setting '${key}'`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`Invalid value for setting '${key}'`);
  if (key === 'retention_history_days') {
    if (![0, 90, 365, -1].includes(n)) throw new Error(`Invalid value for setting '${key}'`);
    return String(n);
  }
  if (n < 1 || (key.startsWith('retention_') && n > 10000)) throw new Error(`Invalid value for setting '${key}'`);
  // A pool target above what an Apple ID can ever hold is not a setting, it is
  // a way to spend the account. 750 is the lifetime cap on one ID.
  const ceiling = key === 'backup_interval_hours' ? 24 * 30
    : key === 'icloud_pool_target' ? 750
    : 10000;
  return String(Math.min(n, ceiling));
}

export const settingsRoutes = new Hono<AdminEnv>();

settingsRoutes.use('/admin/*', requireAdmin);

settingsRoutes.get('/admin/settings', (c) => {
  const db = getDb();
  const rows = allRows<{
    key: string;
    value: string;
    updated_at: string;
  }>(db, `SELECT key, value, updated_at FROM settings`);
  const settings: Record<string, string> = { ...DEFAULT_SETTINGS };
  const updatedAt: Record<string, string | null> = {};
  for (const row of rows) {
    settings[row.key] = row.value;
    updatedAt[row.key] = toUtcIso(row.updated_at);
  }
  return c.json({ settings, defaults: DEFAULT_SETTINGS, updatedAt, env: { proxyUrl: config.proxyUrl } });
});

settingsRoutes.patch('/admin/settings', async (c) => {
  const body = await c.req.json().catch(() => null);
  const updates = body && Object.hasOwn(body, 'settings') ? body.settings : body;
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return c.json({ error: 'Invalid settings' }, 400);
  const saved: Record<string, string> = {};
  try {
    for (const key of SETTING_KEYS) {
      if (updates[key] !== undefined) saved[key] = normalizeSettingValue(key, updates[key]);
    }
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Invalid setting' }, 400);
  }
  const applied = getDb().transaction(() => {
    if (saved.retention_history_days !== undefined) {
      const old = getSetting('retention_history_days', DEFAULT_SETTINGS.retention_history_days);
      const days = (value: string) => value === '-1' ? Infinity : Number(value);
      if (days(saved.retention_history_days) < days(old) && body.confirmHistoryFrom !== old) return false;
    }
    for (const [key, value] of Object.entries(saved)) setSetting(key, value);
    return true;
  }).immediate();
  if (!applied) return c.json({ error: 'Confirm the current history retention before reducing it' }, 409);
  if ('backup_enabled' in saved || 'backup_interval_hours' in saved) {
    rescheduleBackup('settings updated');
  }
  if ('icloud_pool_interval_minutes' in saved) {
    rescheduleIcloudPool('settings updated');
  }
  return c.json({ ok: true, settings: saved });
});

settingsRoutes.post('/admin/backup', async (c) => {
  try {
    const backup = await backupDb();
    return c.json({ ok: true, backup });
  } catch {
    return c.json({ error: 'Backup failed' }, 500);
  }
});

settingsRoutes.get('/admin/backups', (c) => {
  return c.json({ backups: listBackups() });
});

settingsRoutes.delete('/admin/backups/:filename', (c) => {
  deleteBackup(c.req.param('filename'));
  return c.json({ ok: true });
});

settingsRoutes.post('/admin/backups/:filename/verify', async (c) => {
  try {
    return c.json(await verifyBackup(c.req.param('filename')));
  } catch (error) {
    if (error instanceof VerificationBusy) return c.json({ error: 'Backup verification already running' }, 409);
    return c.json({ error: 'Backup verification failed' }, 422);
  }
});

settingsRoutes.get('/admin/system-info', (c) => {
  const dbExists = existsSync(config.dbPath);
  return c.json({
    version: APP_VERSION,
    uptime: Math.floor(process.uptime()),
    dbPath: config.dbPath,
    dbSize: dbExists ? statSync(config.dbPath).size : 0,
    backupEnabled: getSetting('backup_enabled', DEFAULT_SETTINGS.backup_enabled),
    backupIntervalHours: getSetting('backup_interval_hours', DEFAULT_SETTINGS.backup_interval_hours),
  });
});

settingsRoutes.get('/admin/update-check', async (c) => {
  try {
    return c.json(await checkForUpdates());
  } catch (error) {
    return c.json({ error: errorMessage(error) }, 502);
  }
});
