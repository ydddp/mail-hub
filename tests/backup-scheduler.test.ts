import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { BackupInfo } from '../src/db.js';
import { createTestDatabasePath } from './helpers/test-storage.js';

describe('backup scheduler', () => {
  let database: typeof import('../src/db.js');
  let scheduler: typeof import('../src/backup-scheduler.js');

  async function waitForBackup(): Promise<void> {
    await vi.waitFor(() => {
      expect(database.listBackups()).toHaveLength(1);
    });
  }

  beforeEach(async () => {
    // A new database directory also gives each case fresh backup storage;
    // never erase a previous case's failure evidence to prepare the next one.
    // Backoff belongs to the scheduler instance and survives stop/start.
    // Isolate each case without changing that production lifecycle contract.
    vi.resetModules();
    const { config } = await import('../src/config.js');
    config.dbPath = createTestDatabasePath();
    database = await import('../src/db.js');
    database.initDb();
    scheduler = await import('../src/backup-scheduler.js');
  });

  afterEach(() => {
    scheduler.stopBackupScheduler();
    vi.restoreAllMocks();
    database.getDb().close();
  });

  it.each(['success', 'ENOSPC', 'EACCES'])('runs the first real backup chain and retains safe %s diagnostics', async outcome => {
    database.setSetting('backup_enabled', '1');
    database.setSetting('backup_interval_hours', '1');
    const output: string[] = [];
    if (outcome !== 'success') {
      const secret = 'opaque-native-backup-secret';
      vi.spyOn(database.getDb(), 'backup').mockRejectedValue(Object.assign(new Error(`${secret} https://user:${secret}@backup.test/private`), {
        code: outcome, body: secret,
      }));
      vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { output.push(String(chunk)); return true; });
    }
    scheduler.startBackupScheduler();
    if (outcome === 'success') await waitForBackup();
    else {
      await vi.waitFor(() => expect(output.some(line => line.includes('automatic backup failed'))).toBe(true));
      expect(output.map(line => JSON.parse(line)).find(entry => entry.msg === 'automatic backup failed; retry scheduled'))
        .toMatchObject({ error: { class: 'Error', category: 'error', code: outcome }, delayMs: 60_000 });
      expect(output.join('')).not.toContain('opaque-native-backup-secret');
      expect(output.join('')).not.toContain('backup.test');
    }
  });
});

describe('backup scheduler recovery and lifecycle', () => {
  let scheduler: typeof import('../src/backup-scheduler.js');
  let database: typeof import('../src/db.js');
  let settings: Record<string, string>;
  let backups: BackupInfo[];
  let backup: MockInstance<typeof import('../src/db.js')['backupDb']>;
  let readSetting: MockInstance<typeof import('../src/db.js')['getSetting']>;
  let readBackups: MockInstance<typeof import('../src/db.js')['listBackups']>;
  let timer: MockInstance<typeof setTimeout>;

  function completeBackup(createdAt = new Date().toISOString()): BackupInfo {
    const result = { filename: `mail-${createdAt.replace(/[:.]/g, '-')}.db`, size: 4096, createdAt };
    backups = [result, ...backups];
    return result;
  }

  function expectDelay(delayMs: number): void {
    expect(vi.getTimerCount()).toBe(1);
    expect(timer.mock.calls.at(-1)?.[1]).toBe(delayMs);
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-07T00:00:00.000Z'));
    // Each scheduler instance owns fresh lifecycle/backoff state. Database
    // boundaries are mocked only here; the real-backup cases above stay real.
    vi.resetModules();
    database = await import('../src/db.js');
    scheduler = await import('../src/backup-scheduler.js');
    settings = { backup_enabled: '1', backup_interval_hours: '1' };
    backups = [];
    readSetting = vi.spyOn(database, 'getSetting').mockImplementation((key, fallback = '') => settings[key] ?? fallback);
    readBackups = vi.spyOn(database, 'listBackups').mockImplementation(() => backups);
    backup = vi.spyOn(database, 'backupDb').mockImplementation(async () => completeBackup());
    timer = vi.spyOn(globalThis, 'setTimeout');
  });

  afterEach(() => {
    scheduler.stopBackupScheduler();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['no backup', 'overdue backup'])('waits a minute after a failed backup with %s', async (state) => {
    if (state === 'overdue backup') completeBackup('2026-11-06T00:00:00.000Z');
    const previousBackups = [...backups];
    const secret = 'opaque-backup-failure-secret';
    const failure = Object.assign(new Error(`${secret} https://user:${secret}@backup.test/${secret}`), {
      code: 'ENOSPC', body: secret, status: 503,
    });
    backup.mockRejectedValue(failure);
    const output: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { output.push(String(chunk)); return true; });

    scheduler.startBackupScheduler();
    await vi.advanceTimersByTimeAsync(0);

    expect(backup).toHaveBeenCalledTimes(1);
    expectDelay(60_000);
    expect(backups).toEqual(previousBackups);
    const entry = output.map(line => JSON.parse(line)).find(entry => entry.msg === 'automatic backup failed; retry scheduled');
    expect(entry).toMatchObject({ error: { class: 'Error', category: 'upstream_http', code: 'ENOSPC', status: 503 } });
    expect(output.join('')).not.toContain(secret);
    expect(output.join('')).not.toContain('backup.test');
    stderr.mockRestore();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(backup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(backup).toHaveBeenCalledTimes(2);
    expectDelay(120_000);
  });

  it('caps consecutive failure delays at fifteen minutes and resets only after a successful backup', async () => {
    backup.mockRejectedValue(new Error('disk full'));
    scheduler.startBackupScheduler();
    await vi.advanceTimersByTimeAsync(0);

    let attempts = 1;
    for (const delay of [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]) {
      expectDelay(delay);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(backup).toHaveBeenCalledTimes(attempts);
      await vi.advanceTimersByTimeAsync(1);
      expect(backup).toHaveBeenCalledTimes(++attempts);
    }

    backup.mockImplementation(async () => completeBackup());
    await vi.advanceTimersByTimeAsync(900_000);
    expect(backup).toHaveBeenCalledTimes(++attempts);
    expectDelay(3_600_000);

    backup.mockRejectedValue(new Error('disk full again'));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(backup).toHaveBeenCalledTimes(++attempts);
    expectDelay(60_000);
  });

  it('never retries immediately when a completed snapshot disappears from the listing', async () => {
    readBackups.mockReturnValue([]);
    scheduler.startBackupScheduler();
    await vi.advanceTimersByTimeAsync(0);
    expect(backup).toHaveBeenCalledTimes(1);
    expectDelay(60_000);
  });

  it('keeps successful scheduling anchored to the latest successful backup time', async () => {
    backup.mockImplementation(async () => completeBackup('2026-11-06T23:50:00.000Z'));
    scheduler.startBackupScheduler();
    await vi.advanceTimersByTimeAsync(0);

    expectDelay(50 * 60_000);
    await vi.advanceTimersByTimeAsync(50 * 60_000 - 1);
    expect(backup).toHaveBeenCalledTimes(1);
  });

  const schedulingErrors = ['enabled setting', 'interval setting', 'directory listing', 'backup stat'] as const;
});
