import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, linkSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import Database from 'better-sqlite3';
import { config } from '../src/config.js';
import { assertTestPath, createTestDirectory } from './helpers/test-storage.js';
import { app, authHeaders } from './helpers/http.js';
import { backupDb, deleteBackup, getDb, listBackups, setSetting, verifyBackup } from '../src/db.js';
import { decryptApiKey, encryptApiKey, hashApiKey } from '../src/crypto.js';

const dir = () => assertTestPath(join(dirname(config.dbPath), 'backups'));
const file = (name: string) => assertTestPath(join(dir(), name));
const verify = (name: string) => app.request(`/api/admin/backups/${encodeURIComponent(name)}/verify`, {
  method: 'POST', headers: authHeaders(),
});

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('backup verification', () => {
  it('opens a real backup read-only and verifies integrity plus required tables', async () => {
    const backup = await backupDb();
    const direct = await verifyBackup(backup.filename);
    expect(direct).toMatchObject({ filename: backup.filename, integrityCheck: 'ok', ok: true });
    expect(direct.requiredTables).toEqual(expect.arrayContaining(['inboxes', 'settings', 'service_stats']));

    const response = await app.request(`/api/admin/backups/${encodeURIComponent(backup.filename)}/verify`, {
      method: 'POST', headers: authHeaders(),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ filename: backup.filename, integrityCheck: 'ok', ok: true });
  });

  it('leaves no WAL sidecars and supports the default relative DB_PATH style', async () => {
    const good = await backupDb();
    const before = readdirSync(dir());
    await verifyBackup(good.filename);
    expect(readdirSync(dir())).toEqual(before);
    const original = config.dbPath;
    try {
      config.dbPath = relative(process.cwd(), original);
      expect(listBackups()).toContainEqual(good);
      expect(await verifyBackup(good.filename)).toMatchObject({ ok: true });
      deleteBackup(good.filename);
    } finally { config.dbPath = original; }
  });

  it('coalesces concurrent requests, never overwrites a timestamp collision and keeps the latest', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const realBackup = getDb().backup.bind(getDb());
    const original = vi.spyOn(getDb(), 'backup');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    original.mockImplementationOnce(async path => { await gate; return realBackup(path); });
    const first = backupDb();
    await Promise.resolve();
    const second = backupDb();
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(original).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    setSetting('backup_max_count', '1');
    const future = new Date(Date.now() + 86_400_000);
    utimesSync(file(a.filename), future, future);
    const c = await backupDb();
    expect(c.filename).not.toBe(a.filename);
    expect(listBackups()).toEqual([c]);
  });

  it.each(['thrown', 'truncated'])('hides incomplete files and preserves the last snapshot on %s writes', async kind => {
    setSetting('backup_max_count', '1');
    const good = await backupDb();
    let during;
    vi.spyOn(getDb(), 'backup').mockImplementationOnce(async path => {
      writeFileSync(assertTestPath(path), 'partial');
      during = listBackups();
      if (kind === 'thrown') throw new Error('sensitive-path');
      return { totalPages: 1, remainingPages: 0 };
    });
    const res = await app.request('/api/admin/backup', { method: 'POST', headers: authHeaders() });
    expect(during).toEqual([good]);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('sensitive-path');
    expect(listBackups()).toEqual([good]);
    expect(readdirSync(dir())).toEqual([good.filename]);
  });

  it('rejects missing, linked, empty, corrupt and wrong-schema databases without leaking native details', async () => {
    mkdirSync(dir(), { recursive: true });
    const name = (i: number) => `mail-2000-01-01T00-00-00-00${i}Z.db`;
    writeFileSync(file(name(1)), '');
    writeFileSync(file(name(2)), 'corrupt');
    const other = new Database(file(name(3)));
    other.exec('CREATE TABLE inboxes(x); CREATE TABLE settings(x); CREATE TABLE service_stats(x); CREATE TABLE secret_table(x)');
    other.close();
    const good = await backupDb();
    linkSync(file(good.filename), file(name(4)));
    expect(listBackups().map(b => b.filename)).not.toContain(name(4));
    expect(() => deleteBackup(name(4))).toThrow();
    for (const filename of [name(0), name(1), name(2), name(3), name(4), '../mail-1.db']) {
      const res = await verify(filename);
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: 'Backup verification failed' });
    }
  });

  it('refuses a linked backup directory before writing any file', async () => {
    const original = config.dbPath;
    const destination = createTestDirectory('link-target-');
    try {
      config.dbPath = join(createTestDirectory('linked-dir-'), 'mail.db');
      symlinkSync(destination, dir(), 'junction');
      await expect(backupDb()).rejects.toThrow();
      expect(readdirSync(destination)).toEqual([]);
    } finally { config.dbPath = original; }
  });

  it('does not read a sibling WAL that hides a missing table in the main file', async () => {
    const name = 'mail-2000-01-01T00-00-00-009Z.db';
    mkdirSync(dir(), { recursive: true });
    const other = new Database(file(name));
    try {
      other.pragma('journal_mode = WAL');
      other.pragma('wal_autocheckpoint = 0');
      for (const { sql } of getDb().prepare(`SELECT sql FROM sqlite_master WHERE name IN ('inboxes','settings','api_keys','service_stats')`).all() as {sql:string}[]) other.exec(sql);
      expect((await verify(name)).status).toBe(422);
    } finally { other.close(); }
    expect((await verify(name)).status).toBe(200);
  });

  it('recovers an independent copy with committed WAL data and decryptable key material', async () => {
    const db = getDb();
    db.prepare(`INSERT INTO inboxes (id, provider, address, auth_data) VALUES ('restore', 'fake', 'one@test.local', '{}')`).run();
    db.prepare(`INSERT INTO api_keys (key, name, key_encrypted) VALUES (?, 'exercise', ?)`).run(
      hashApiKey('exercise'), encryptApiKey('exercise', config.apiSecret));
    setSetting('retention_history_days', '90');
    const backup = await backupDb();
    setSetting('retention_history_days', '365');
    const dest = assertTestPath(join(createTestDirectory('recovery-'), 'restored.db'));
    copyFileSync(file(backup.filename), dest);
    const restored = new Database(dest, { fileMustExist: true });
    try {
      expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(restored.prepare('SELECT address FROM inboxes WHERE id=?').pluck().get('restore')).toBe('one@test.local');
      expect(restored.prepare('SELECT value FROM settings WHERE key=?').pluck().get('retention_history_days')).toBe('90');
      const encrypted = restored.prepare('SELECT key_encrypted FROM api_keys WHERE key=?').pluck().get(hashApiKey('exercise')) as string;
      expect(decryptApiKey(encrypted, config.apiSecret)).toBe('exercise');
      expect(decryptApiKey(encrypted, 'different-secret')).toBeNull();
    } finally { restored.close(); }
  });

  it('does not expose backup verification to ordinary API keys', async () => {
    getDb().prepare('INSERT INTO api_keys (key, name) VALUES (?, ?)').run(hashApiKey('regular-key'), 'regular');
    const response = await app.request('/api/admin/backups/mail-invalid.db/verify', {
      method: 'POST', headers: authHeaders('regular-key'),
    });
    expect(response.status).toBe(403);
  });
});
